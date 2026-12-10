"""Core SMS dispatch, Sender ID resolution, and DLR processing service."""

from __future__ import annotations

import asyncio
import json
import sqlite3
from pathlib import Path
from typing import Any

from fastapi import HTTPException

from app.db import get_conn, refresh_campaign_counts, utc_now
from app.gateways import build_gateway, parse_dlr_payload
from app.sms_utils import analyze_sms, normalize_phone, render_message_template, validate_sender_id


def resolve_sender_and_provider(
    conn: sqlite3.Connection,
    sender_id: str,
    provider_key: str | None = None,
    allow_unapproved_in_sandbox: bool = False,
) -> tuple[str, dict[str, Any]]:
    """Validate Sender ID approval and resolve the active SMS gateway provider."""
    cleaned_sender = sender_id.strip()
    sender_row = conn.execute(
        "SELECT * FROM sender_ids WHERE LOWER(sender_id) = LOWER(?)",
        (cleaned_sender,),
    ).fetchone()

    resolved_provider_key = provider_key
    if sender_row is None:
        if not allow_unapproved_in_sandbox:
            raise HTTPException(
                status_code=400,
                detail=f"Sender ID '{cleaned_sender}' is not registered. Register and approve it first.",
            )
        normalized_sender, _ = validate_sender_id(cleaned_sender)
        resolved_provider_key = resolved_provider_key or "sandbox"
    else:
        normalized_sender = sender_row["sender_id"]
        resolved_provider_key = resolved_provider_key or sender_row["provider_key"]
        if sender_row["status"] != "approved":
            if not (allow_unapproved_in_sandbox and resolved_provider_key == "sandbox"):
                raise HTTPException(
                    status_code=400,
                    detail=f"Sender ID '{normalized_sender}' is currently '{sender_row['status']}'. It must be approved before sending.",
                )

    if not resolved_provider_key:
        default_provider = conn.execute(
            "SELECT * FROM providers WHERE is_active = 1 AND is_default = 1 LIMIT 1"
        ).fetchone()
        if not default_provider:
            default_provider = conn.execute(
                "SELECT * FROM providers WHERE is_active = 1 LIMIT 1"
            ).fetchone()
        if not default_provider:
            raise HTTPException(status_code=400, detail="No active SMS gateway provider configured.")
        provider_dict = dict(default_provider)
    else:
        prov_row = conn.execute(
            "SELECT * FROM providers WHERE key = ?",
            (resolved_provider_key,),
        ).fetchone()
        if not prov_row:
            raise HTTPException(status_code=404, detail=f"Provider '{resolved_provider_key}' not found.")
        if not prov_row["is_active"]:
            raise HTTPException(status_code=400, detail=f"Provider '{resolved_provider_key}' is disabled.")
        provider_dict = dict(prov_row)

    if allow_unapproved_in_sandbox and sender_row is None and provider_dict["kind"] != "sandbox":
        raise HTTPException(
            status_code=400,
            detail="Unregistered Sender IDs can only be used with a Sandbox provider.",
        )

    return normalized_sender, provider_dict


def prepare_recipients(
    conn: sqlite3.Connection,
    raw_recipients: list[str],
    default_country_code: str = "+255",
) -> list[dict[str, str]]:
    """Normalize and deduplicate recipient phone numbers, attaching contact metadata if found."""
    seen: set[str] = set()
    prepared: list[dict[str, str]] = []
    for raw in raw_recipients:
        if not raw or not raw.strip():
            continue
        try:
            phone = normalize_phone(raw, default_country_code=default_country_code)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if phone in seen:
            continue
        seen.add(phone)
        contact = conn.execute(
            "SELECT name, phone, group_name, opted_out FROM contacts WHERE phone = ?",
            (phone,),
        ).fetchone()
        prepared.append(
            {
                "phone": phone,
                "name": contact["name"] if contact else "",
                "group_name": contact["group_name"] if contact else "",
                "opted_out": "1" if (contact and contact["opted_out"]) else "0",
            }
        )
    if not prepared:
        raise HTTPException(status_code=400, detail="No valid recipients provided.")
    return prepared


async def dispatch_message_batch(
    message_ids: list[int],
    provider_dict: dict[str, Any],
    campaign_id: int | None = None,
    db_path: Path | None = None,
) -> list[dict[str, Any]]:
    """Send queued messages through the selected gateway adapter with bounded concurrency."""
    gateway = build_gateway(provider_dict)
    cfg = json.loads(provider_dict.get("config_json") or "{}")
    cost_per_segment = float(cfg.get("cost_per_segment", 0.015))
    semaphore = asyncio.Semaphore(10)

    with get_conn(db_path) as conn:
        placeholders = ",".join("?" for _ in message_ids)
        rows = conn.execute(
            f"SELECT * FROM messages WHERE id IN ({placeholders}) ORDER BY id ASC",
            message_ids,
        ).fetchall()
        msg_records = [dict(r) for r in rows]

    async def _send_one(rec: dict[str, Any]) -> dict[str, Any]:
        # Opted-out records are already marked failed at queue time, skip network send
        if rec["status"] == "failed":
            return rec

        async with semaphore:
            result = await gateway.send_sms(
                sender_id=rec["sender_id"],
                recipient=rec["recipient"],
                message=rec["body"],
                reference=f"msg_{rec['id']}",
            )

        now = utc_now()
        cost = round(rec["segments"] * cost_per_segment, 4) if result.success else 0.0
        with get_conn(db_path) as conn:
            conn.execute(
                """
                UPDATE messages
                SET status = ?, provider_message_id = ?, error_message = ?, cost = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    result.status,
                    result.provider_message_id,
                    result.error_message,
                    cost,
                    now,
                    rec["id"],
                ),
            )
            updated = dict(conn.execute("SELECT * FROM messages WHERE id = ?", (rec["id"],)).fetchone())
        return updated

    results = await asyncio.gather(*(_send_one(r) for r in msg_records))

    if campaign_id is not None:
        with get_conn(db_path) as conn:
            refresh_campaign_counts(conn, campaign_id)

    return results


def queue_messages_in_db(
    conn: sqlite3.Connection,
    sender_id: str,
    provider_key: str,
    recipients: list[dict[str, str]],
    message_template: str,
    campaign_id: int | None = None,
) -> tuple[list[int], int]:
    """Insert queued message rows (marking opted-out recipients as failed) and return (ids, total_segments)."""
    now = utc_now()
    message_ids: list[int] = []
    total_segments = 0

    for rec in recipients:
        rendered_body = render_message_template(
            message_template,
            {
                "name": rec.get("name") or "Customer",
                "phone": rec["phone"],
                "group": rec.get("group_name") or "",
            },
        )
        metrics = analyze_sms(rendered_body)
        total_segments += metrics.segments
        is_opted_out = rec.get("opted_out") == "1"

        cur = conn.execute(
            """
            INSERT INTO messages (
                campaign_id, sender_id, recipient, body, segments, encoding,
                provider_key, status, error_message, cost, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0.0, ?, ?)
            """,
            (
                campaign_id,
                sender_id,
                rec["phone"],
                rendered_body,
                metrics.segments,
                metrics.encoding,
                provider_key,
                "failed" if is_opted_out else "queued",
                "Recipient opted out of SMS messages" if is_opted_out else None,
                now,
                now,
            ),
        )
        message_ids.append(int(cur.lastrowid))

    return message_ids, total_segments


def apply_dlr_webhook(
    provider_key: str,
    payload: Any,
    db_path: Path | None = None,
) -> dict[str, Any]:
    """Persist webhook log and update matching message & campaign delivery statuses."""
    updates = parse_dlr_payload(payload)
    now = utc_now()
    matched = 0
    touched_campaigns: set[int] = set()

    with get_conn(db_path) as conn:
        for upd in updates:
            msg_row = conn.execute(
                "SELECT id, campaign_id FROM messages WHERE provider_message_id = ?",
                (upd.provider_message_id,),
            ).fetchone()
            if msg_row:
                conn.execute(
                    """
                    UPDATE messages
                    SET status = ?, error_message = COALESCE(?, error_message), updated_at = ?
                    WHERE id = ?
                    """,
                    (upd.status, upd.error_message, now, msg_row["id"]),
                )
                matched += 1
                if msg_row["campaign_id"] is not None:
                    touched_campaigns.add(int(msg_row["campaign_id"]))

        for cid in touched_campaigns:
            refresh_campaign_counts(conn, cid)

        conn.execute(
            """
            INSERT INTO webhook_logs (provider_key, event_type, payload_json, processed, created_at)
            VALUES (?, 'dlr', ?, ?, ?)
            """,
            (provider_key, json.dumps(payload), 1 if matched > 0 else 0, now),
        )

    return {"received": len(updates), "matched": matched}
