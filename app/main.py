"""FastAPI application for the Bulk SMS & Sender ID Integration Platform."""

from __future__ import annotations

import csv
import io
import json
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import BackgroundTasks, Depends, FastAPI, File, Header, HTTPException, Query, Request, UploadFile
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates

from app.db import generate_api_key, get_conn, hash_api_key, init_db, refresh_campaign_counts, utc_now
from app.gateways import GATEWAY_PRESETS, build_gateway
from app.schemas import (
    ApiKeyCreate,
    CampaignCreate,
    ContactCreate,
    ContactImportText,
    ContactUpdate,
    ProviderUpsert,
    SenderIdCreate,
    SenderIdStatusUpdate,
    SimulateDlrRequest,
    SmsPreviewRequest,
    SmsSendRequest,
)
from app.service import (
    apply_dlr_webhook,
    dispatch_message_batch,
    prepare_recipients,
    queue_messages_in_db,
    resolve_sender_and_provider,
)
from app.sms_utils import analyze_sms, normalize_phone, render_message_template, validate_sender_id

BASE_DIR = Path(__file__).resolve().parent
TEMPLATES = Jinja2Templates(directory=str(BASE_DIR / "templates"))


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_db()
    yield


app = FastAPI(
    title="PulseSMS — Bulk SMS & Sender ID Platform",
    description=(
        "Bulk SMS campaign, Sender ID registration/approval, contact management, "
        "and pluggable SMS gateway integration platform."
    ),
    version="1.0.0",
    lifespan=lifespan,
)

app.mount("/static", StaticFiles(directory=str(BASE_DIR / "static")), name="static")


def verify_external_api_key(x_api_key: str | None = Header(default=None, alias="X-API-Key")) -> dict[str, Any]:
    """Authenticate external application requests using X-API-Key."""
    if not x_api_key:
        raise HTTPException(status_code=401, detail="Missing X-API-Key header.")
    key_hash = hash_api_key(x_api_key.strip())
    with get_conn() as conn:
        row = conn.execute(
            "SELECT * FROM api_keys WHERE key_hash = ? AND is_active = 1",
            (key_hash,),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=401, detail="Invalid or revoked API key.")
        conn.execute("UPDATE api_keys SET last_used_at = ? WHERE id = ?", (utc_now(), row["id"]))
        return dict(row)


# ---------------------------------------------------------------------------
# Web Dashboard
# ---------------------------------------------------------------------------


@app.get("/", response_class=HTMLResponse, include_in_schema=False)
async def dashboard(request: Request):
    return TEMPLATES.TemplateResponse(request, "index.html", {})


# ---------------------------------------------------------------------------
# Health & Overview Stats
# ---------------------------------------------------------------------------


@app.get("/api/health", tags=["System"])
async def health():
    return {"status": "ok", "timestamp": utc_now()}


@app.get("/api/stats", tags=["System"])
async def get_stats():
    with get_conn() as conn:
        msg_stats = conn.execute(
            """
            SELECT
                COUNT(*) AS total_messages,
                SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent_count,
                SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) AS delivered_count,
                SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_count,
                SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued_count,
                COALESCE(SUM(segments), 0) AS total_segments,
                COALESCE(SUM(cost), 0.0) AS total_cost
            FROM messages
            """
        ).fetchone()
        sender_stats = conn.execute(
            """
            SELECT
                COUNT(*) AS total_sender_ids,
                SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved_sender_ids
            FROM sender_ids
            """
        ).fetchone()
        contact_stats = conn.execute(
            """
            SELECT
                COUNT(*) AS total_contacts,
                SUM(CASE WHEN opted_out = 0 THEN 1 ELSE 0 END) AS active_contacts
            FROM contacts
            """
        ).fetchone()
        campaign_count = conn.execute("SELECT COUNT(*) FROM campaigns").fetchone()[0]

    total = msg_stats["total_messages"] or 0
    delivered = msg_stats["delivered_count"] or 0
    sent = msg_stats["sent_count"] or 0
    accepted = delivered + sent
    delivery_rate = round((delivered / accepted) * 100, 1) if accepted > 0 else 0.0

    return {
        "total_messages": total,
        "sent_count": sent,
        "delivered_count": delivered,
        "failed_count": msg_stats["failed_count"] or 0,
        "queued_count": msg_stats["queued_count"] or 0,
        "total_segments": msg_stats["total_segments"] or 0,
        "total_cost": round(float(msg_stats["total_cost"] or 0.0), 4),
        "delivery_rate_pct": delivery_rate,
        "total_sender_ids": sender_stats["total_sender_ids"] or 0,
        "approved_sender_ids": sender_stats["approved_sender_ids"] or 0,
        "total_contacts": contact_stats["total_contacts"] or 0,
        "active_contacts": contact_stats["active_contacts"] or 0,
        "total_campaigns": campaign_count,
    }


# ---------------------------------------------------------------------------
# Sender IDs
# ---------------------------------------------------------------------------


@app.get("/api/sender-ids", tags=["Sender IDs"])
async def list_sender_ids():
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT * FROM sender_ids ORDER BY is_default DESC, created_at DESC"
        ).fetchall()
    return [dict(r) for r in rows]


@app.post("/api/sender-ids", status_code=201, tags=["Sender IDs"])
async def create_sender_id(payload: SenderIdCreate):
    try:
        normalized, inferred_type = validate_sender_id(payload.sender_id, payload.type)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    now = utc_now()
    status = "approved" if payload.auto_approve else "pending"
    with get_conn() as conn:
        provider = conn.execute(
            "SELECT key FROM providers WHERE key = ?",
            (payload.provider_key,),
        ).fetchone()
        if not provider:
            raise HTTPException(status_code=404, detail=f"Provider '{payload.provider_key}' not found.")

        existing = conn.execute(
            "SELECT id FROM sender_ids WHERE LOWER(sender_id) = LOWER(?)",
            (normalized,),
        ).fetchone()
        if existing:
            raise HTTPException(status_code=409, detail=f"Sender ID '{normalized}' already exists.")

        cur = conn.execute(
            """
            INSERT INTO sender_ids (sender_id, type, provider_key, status, purpose, sample_message, is_default, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
            """,
            (
                normalized,
                inferred_type,
                payload.provider_key,
                status,
                payload.purpose.strip(),
                payload.sample_message.strip(),
                now,
                now,
            ),
        )
        row = conn.execute("SELECT * FROM sender_ids WHERE id = ?", (cur.lastrowid,)).fetchone()
    return dict(row)


@app.patch("/api/sender-ids/{sender_pk}/status", tags=["Sender IDs"])
async def update_sender_id_status(sender_pk: int, payload: SenderIdStatusUpdate):
    new_status = payload.status.lower().strip()
    if new_status not in {"pending", "approved", "rejected"}:
        raise HTTPException(status_code=400, detail="Status must be pending, approved, or rejected.")

    with get_conn() as conn:
        row = conn.execute("SELECT * FROM sender_ids WHERE id = ?", (sender_pk,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Sender ID not found.")

        if payload.is_default:
            if new_status != "approved":
                raise HTTPException(status_code=400, detail="Only approved Sender IDs can be set as default.")
            conn.execute("UPDATE sender_ids SET is_default = 0")

        is_default = 1 if payload.is_default else (0 if new_status != "approved" else row["is_default"])
        conn.execute(
            "UPDATE sender_ids SET status = ?, is_default = ?, updated_at = ? WHERE id = ?",
            (new_status, is_default, utc_now(), sender_pk),
        )
        updated = conn.execute("SELECT * FROM sender_ids WHERE id = ?", (sender_pk,)).fetchone()
    return dict(updated)


@app.delete("/api/sender-ids/{sender_pk}", tags=["Sender IDs"])
async def delete_sender_id(sender_pk: int):
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM sender_ids WHERE id = ?", (sender_pk,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Sender ID not found.")
    return {"deleted": True, "id": sender_pk}


# ---------------------------------------------------------------------------
# Contacts & Groups
# ---------------------------------------------------------------------------


@app.get("/api/contacts", tags=["Contacts"])
async def list_contacts(group: str | None = None, search: str | None = None):
    query = "SELECT * FROM contacts WHERE 1=1"
    params: list[Any] = []
    if group and group != "ALL":
        query += " AND group_name = ?"
        params.append(group)
    if search:
        query += " AND (name LIKE ? OR phone LIKE ? OR tags LIKE ?)"
        like = f"%{search.strip()}%"
        params.extend([like, like, like])
    query += " ORDER BY id DESC"

    with get_conn() as conn:
        rows = conn.execute(query, params).fetchall()
        groups = [
            r["group_name"]
            for r in conn.execute("SELECT DISTINCT group_name FROM contacts ORDER BY group_name").fetchall()
        ]
    return {"contacts": [dict(r) for r in rows], "groups": groups}


@app.post("/api/contacts", status_code=201, tags=["Contacts"])
async def create_contact(payload: ContactCreate):
    try:
        phone = normalize_phone(payload.phone)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    now = utc_now()
    with get_conn() as conn:
        existing = conn.execute("SELECT id FROM contacts WHERE phone = ?", (phone,)).fetchone()
        if existing:
            raise HTTPException(status_code=409, detail=f"Contact with phone '{phone}' already exists.")
        cur = conn.execute(
            """
            INSERT INTO contacts (name, phone, group_name, tags, opted_out, created_at)
            VALUES (?, ?, ?, ?, 0, ?)
            """,
            (
                payload.name.strip(),
                phone,
                payload.group_name.strip() or "General",
                payload.tags.strip(),
                now,
            ),
        )
        row = conn.execute("SELECT * FROM contacts WHERE id = ?", (cur.lastrowid,)).fetchone()
    return dict(row)


@app.patch("/api/contacts/{contact_id}", tags=["Contacts"])
async def update_contact(contact_id: int, payload: ContactUpdate):
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM contacts WHERE id = ?", (contact_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Contact not found.")

        name = payload.name.strip() if payload.name is not None else row["name"]
        group_name = payload.group_name.strip() if payload.group_name is not None else row["group_name"]
        tags = payload.tags.strip() if payload.tags is not None else row["tags"]
        opted_out = int(payload.opted_out) if payload.opted_out is not None else row["opted_out"]

        conn.execute(
            "UPDATE contacts SET name = ?, group_name = ?, tags = ?, opted_out = ? WHERE id = ?",
            (name, group_name, tags, opted_out, contact_id),
        )
        updated = conn.execute("SELECT * FROM contacts WHERE id = ?", (contact_id,)).fetchone()
    return dict(updated)


@app.delete("/api/contacts/{contact_id}", tags=["Contacts"])
async def delete_contact(contact_id: int):
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM contacts WHERE id = ?", (contact_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Contact not found.")
    return {"deleted": True, "id": contact_id}


def _import_csv_lines(
    text: str,
    default_group: str = "Imported",
    default_country_code: str = "+255",
) -> dict[str, Any]:
    reader = csv.reader(io.StringIO(text.strip()))
    added = 0
    skipped = 0
    errors: list[str] = []
    now = utc_now()

    with get_conn() as conn:
        for idx, row in enumerate(reader, start=1):
            cols = [c.strip() for c in row if c is not None]
            if not cols or all(not c for c in cols):
                continue

            # Detect optional header row
            joined_lower = ",".join(cols).lower()
            if idx == 1 and ("phone" in joined_lower or "mobile" in joined_lower):
                continue

            if len(cols) == 1:
                name, raw_phone, group_name, tags = "", cols[0], default_group, ""
            else:
                # Support either (name, phone, group?, tags?) or (phone, name, group?)
                if cols[0].lstrip("+").isdigit() and not cols[1].lstrip("+").isdigit():
                    raw_phone = cols[0]
                    name = cols[1]
                else:
                    name = cols[0]
                    raw_phone = cols[1]
                group_name = cols[2] if len(cols) > 2 and cols[2] else default_group
                tags = cols[3] if len(cols) > 3 else ""

            try:
                phone = normalize_phone(raw_phone, default_country_code=default_country_code)
            except ValueError as exc:
                errors.append(f"Row {idx}: {exc}")
                continue

            existing = conn.execute("SELECT id FROM contacts WHERE phone = ?", (phone,)).fetchone()
            if existing:
                skipped += 1
                continue

            conn.execute(
                """
                INSERT INTO contacts (name, phone, group_name, tags, opted_out, created_at)
                VALUES (?, ?, ?, ?, 0, ?)
                """,
                (name, phone, group_name, tags, now),
            )
            added += 1

    return {"added": added, "skipped_duplicates": skipped, "errors": errors[:20]}


@app.post("/api/contacts/import", tags=["Contacts"])
async def import_contacts_text(payload: ContactImportText):
    return _import_csv_lines(
        payload.csv_text,
        default_group=payload.default_group,
        default_country_code=payload.default_country_code,
    )


@app.post("/api/contacts/import-file", tags=["Contacts"])
async def import_contacts_file(
    file: UploadFile = File(...),
    default_group: str = "Imported",
    default_country_code: str = "+255",
):
    raw_bytes = await file.read()
    text = raw_bytes.decode("utf-8-sig", errors="replace")
    return _import_csv_lines(text, default_group=default_group, default_country_code=default_country_code)


# ---------------------------------------------------------------------------
# SMS Sending, Preview & Bulk Campaigns
# ---------------------------------------------------------------------------


@app.post("/api/sms/preview", tags=["SMS & Campaigns"])
async def preview_sms(payload: SmsPreviewRequest):
    rendered = render_message_template(
        payload.message,
        {"name": payload.sample_name, "phone": payload.sample_phone, "group": "VIP"},
    )
    metrics = analyze_sms(rendered)
    return {
        "rendered_message": rendered,
        "encoding": metrics.encoding,
        "characters": metrics.characters,
        "septets_or_units": metrics.septets_or_units,
        "segments": metrics.segments,
        "per_segment_limit": metrics.per_segment_limit,
        "remaining_in_segment": metrics.remaining_in_segment,
    }


async def _execute_sms_send(payload: SmsSendRequest) -> dict[str, Any]:
    with get_conn() as conn:
        sender_id, provider_dict = resolve_sender_and_provider(
            conn,
            sender_id=payload.sender_id,
            provider_key=payload.provider_key,
            allow_unapproved_in_sandbox=payload.allow_unapproved_in_sandbox,
        )
        recipients = prepare_recipients(
            conn,
            payload.recipients,
            default_country_code=payload.default_country_code,
        )
        message_ids, total_segments = queue_messages_in_db(
            conn,
            sender_id=sender_id,
            provider_key=provider_dict["key"],
            recipients=recipients,
            message_template=payload.message,
            campaign_id=None,
        )

    dispatched = await dispatch_message_batch(message_ids, provider_dict, campaign_id=None)
    sent_ok = sum(1 for m in dispatched if m["status"] in {"sent", "delivered"})
    failed = sum(1 for m in dispatched if m["status"] == "failed")
    return {
        "sender_id": sender_id,
        "provider_key": provider_dict["key"],
        "total_recipients": len(dispatched),
        "total_segments": total_segments,
        "sent_count": sent_ok,
        "failed_count": failed,
        "messages": dispatched,
    }


@app.post("/api/sms/send", tags=["SMS & Campaigns"])
async def send_sms(payload: SmsSendRequest):
    return await _execute_sms_send(payload)


@app.get("/api/campaigns", tags=["SMS & Campaigns"])
async def list_campaigns():
    with get_conn() as conn:
        rows = conn.execute("SELECT * FROM campaigns ORDER BY id DESC LIMIT 100").fetchall()
    return [dict(r) for r in rows]


@app.get("/api/campaigns/{campaign_id}", tags=["SMS & Campaigns"])
async def get_campaign(campaign_id: int):
    with get_conn() as conn:
        camp = conn.execute("SELECT * FROM campaigns WHERE id = ?", (campaign_id,)).fetchone()
        if not camp:
            raise HTTPException(status_code=404, detail="Campaign not found.")
        msgs = conn.execute(
            "SELECT * FROM messages WHERE campaign_id = ? ORDER BY id ASC",
            (campaign_id,),
        ).fetchall()
    return {"campaign": dict(camp), "messages": [dict(m) for m in msgs]}


@app.post("/api/campaigns", status_code=201, tags=["SMS & Campaigns"])
async def create_and_launch_campaign(payload: CampaignCreate, background_tasks: BackgroundTasks):
    return await _create_campaign(payload, background_tasks=background_tasks, wait_for_completion=False)


async def _create_campaign(
    payload: CampaignCreate,
    background_tasks: BackgroundTasks | None = None,
    wait_for_completion: bool = False,
) -> dict[str, Any]:
    with get_conn() as conn:
        sender_id, provider_dict = resolve_sender_and_provider(
            conn,
            sender_id=payload.sender_id,
            provider_key=payload.provider_key,
            allow_unapproved_in_sandbox=False,
        )

        recipients_map: dict[str, dict[str, str]] = {}
        if payload.group_name:
            if payload.group_name == "ALL":
                rows = conn.execute("SELECT name, phone, group_name, opted_out FROM contacts").fetchall()
            else:
                rows = conn.execute(
                    "SELECT name, phone, group_name, opted_out FROM contacts WHERE group_name = ?",
                    (payload.group_name,),
                ).fetchall()
            for r in rows:
                recipients_map[r["phone"]] = {
                    "phone": r["phone"],
                    "name": r["name"],
                    "group_name": r["group_name"],
                    "opted_out": "1" if r["opted_out"] else "0",
                }

        if payload.recipients:
            adhoc = prepare_recipients(
                conn,
                payload.recipients,
                default_country_code=payload.default_country_code,
            )
            for item in adhoc:
                recipients_map.setdefault(item["phone"], item)

        recipients = list(recipients_map.values())
        if not recipients:
            raise HTTPException(
                status_code=400,
                detail="Campaign must target at least one contact group member or recipient phone number.",
            )

        now = utc_now()
        cur = conn.execute(
            """
            INSERT INTO campaigns (
                name, sender_id, message_template, group_name, provider_key,
                status, total_recipients, created_at
            ) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)
            """,
            (
                payload.name.strip(),
                sender_id,
                payload.message_template,
                payload.group_name or "Custom List",
                provider_dict["key"],
                len(recipients),
                now,
            ),
        )
        campaign_id = int(cur.lastrowid)

        message_ids, total_segments = queue_messages_in_db(
            conn,
            sender_id=sender_id,
            provider_key=provider_dict["key"],
            recipients=recipients,
            message_template=payload.message_template,
            campaign_id=campaign_id,
        )
        conn.execute(
            "UPDATE campaigns SET estimated_segments = ?, status = 'sending' WHERE id = ?",
            (total_segments, campaign_id),
        )
        refresh_campaign_counts(conn, campaign_id)
        campaign_row = dict(conn.execute("SELECT * FROM campaigns WHERE id = ?", (campaign_id,)).fetchone())

    if wait_for_completion or background_tasks is None:
        await dispatch_message_batch(message_ids, provider_dict, campaign_id=campaign_id)
        with get_conn() as conn:
            campaign_row = dict(conn.execute("SELECT * FROM campaigns WHERE id = ?", (campaign_id,)).fetchone())
    else:
        background_tasks.add_task(dispatch_message_batch, message_ids, provider_dict, campaign_id)

    return campaign_row


# ---------------------------------------------------------------------------
# Messages & Delivery Reports (DLR)
# ---------------------------------------------------------------------------


@app.get("/api/messages", tags=["Messages & DLR"])
async def list_messages(
    status: str | None = None,
    sender_id: str | None = None,
    campaign_id: int | None = None,
    limit: int = Query(default=100, ge=1, le=500),
):
    query = "SELECT * FROM messages WHERE 1=1"
    params: list[Any] = []
    if status and status != "ALL":
        query += " AND status = ?"
        params.append(status)
    if sender_id:
        query += " AND sender_id = ?"
        params.append(sender_id)
    if campaign_id is not None:
        query += " AND campaign_id = ?"
        params.append(campaign_id)
    query += " ORDER BY id DESC LIMIT ?"
    params.append(limit)

    with get_conn() as conn:
        rows = conn.execute(query, params).fetchall()
    return [dict(r) for r in rows]


@app.post("/api/messages/{message_id}/simulate-dlr", tags=["Messages & DLR"])
async def simulate_message_dlr(message_id: int, payload: SimulateDlrRequest):
    if payload.status not in {"delivered", "failed"}:
        raise HTTPException(status_code=400, detail="Simulated DLR status must be 'delivered' or 'failed'.")

    with get_conn() as conn:
        msg = conn.execute("SELECT * FROM messages WHERE id = ?", (message_id,)).fetchone()
        if not msg:
            raise HTTPException(status_code=404, detail="Message not found.")
        if not msg["provider_message_id"]:
            raise HTTPException(status_code=400, detail="Message has no provider_message_id yet.")
        provider_msg_id = msg["provider_message_id"]
        provider_key = msg["provider_key"]

    result = apply_dlr_webhook(
        provider_key,
        {
            "provider_message_id": provider_msg_id,
            "status": payload.status,
            "error_message": payload.error_message,
            "simulated": True,
        },
    )
    return {"updated": result["matched"] > 0, **result}


@app.post("/api/webhooks/dlr/{provider_key}", tags=["Messages & DLR"])
async def receive_dlr_webhook(provider_key: str, request: Request):
    """Receive Delivery Receipt (DLR) callbacks from external SMS gateways (JSON or form-encoded)."""
    content_type = request.headers.get("content-type", "").lower()
    if "application/x-www-form-urlencoded" in content_type or "multipart/form-data" in content_type:
        form_data = await request.form()
        payload: Any = dict(form_data)
    else:
        try:
            payload = await request.json()
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Invalid JSON or form payload.") from exc

    return apply_dlr_webhook(provider_key, payload)


@app.get("/api/webhooks/logs", tags=["Messages & DLR"])
async def list_webhook_logs(limit: int = Query(default=50, ge=1, le=200)):
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT * FROM webhook_logs ORDER BY id DESC LIMIT ?",
            (limit,),
        ).fetchall()
    return [dict(r) for r in rows]


# ---------------------------------------------------------------------------
# Gateways / Providers
# ---------------------------------------------------------------------------


@app.get("/api/providers/presets", tags=["Gateways"])
async def get_provider_presets():
    return GATEWAY_PRESETS


@app.get("/api/providers", tags=["Gateways"])
async def list_providers():
    with get_conn() as conn:
        rows = conn.execute("SELECT * FROM providers ORDER BY is_default DESC, key ASC").fetchall()
    items = []
    for r in rows:
        item = dict(r)
        item["config"] = json.loads(item.pop("config_json") or "{}")
        items.append(item)
    return items


@app.put("/api/providers/{key}", tags=["Gateways"])
async def upsert_provider(key: str, payload: ProviderUpsert):
    if payload.kind not in {"sandbox", "generic_http"}:
        raise HTTPException(status_code=400, detail="Provider kind must be 'sandbox' or 'generic_http'.")

    clean_key = key.strip().lower().replace(" ", "_")
    now = utc_now()
    cfg_str = json.dumps(payload.config)

    with get_conn() as conn:
        if payload.is_default:
            conn.execute("UPDATE providers SET is_default = 0")

        existing = conn.execute("SELECT key FROM providers WHERE key = ?", (clean_key,)).fetchone()
        if existing:
            conn.execute(
                """
                UPDATE providers
                SET name = ?, kind = ?, config_json = ?, is_active = ?, is_default = ?, updated_at = ?
                WHERE key = ?
                """,
                (
                    payload.name.strip(),
                    payload.kind,
                    cfg_str,
                    1 if payload.is_active else 0,
                    1 if payload.is_default else 0,
                    now,
                    clean_key,
                ),
            )
        else:
            conn.execute(
                """
                INSERT INTO providers (key, name, kind, config_json, is_active, is_default, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    clean_key,
                    payload.name.strip(),
                    payload.kind,
                    cfg_str,
                    1 if payload.is_active else 0,
                    1 if payload.is_default else 0,
                    now,
                    now,
                ),
            )
        row = dict(conn.execute("SELECT * FROM providers WHERE key = ?", (clean_key,)).fetchone())
    row["config"] = json.loads(row.pop("config_json") or "{}")
    return row


@app.post("/api/providers/{key}/test", tags=["Gateways"])
async def test_provider(key: str):
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM providers WHERE key = ?", (key,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail=f"Provider '{key}' not found.")
        gateway = build_gateway(dict(row))
    return await gateway.check_health()


# ---------------------------------------------------------------------------
# Developer API Keys & External Integration Endpoints (/api/v1/*)
# ---------------------------------------------------------------------------


@app.get("/api/keys", tags=["Developer API Keys"])
async def list_api_keys():
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT id, name, key_prefix, is_active, created_at, last_used_at FROM api_keys ORDER BY id DESC"
        ).fetchall()
    return [dict(r) for r in rows]


@app.post("/api/keys", status_code=201, tags=["Developer API Keys"])
async def create_api_key(payload: ApiKeyCreate):
    return generate_api_key(payload.name)


@app.delete("/api/keys/{key_id}", tags=["Developer API Keys"])
async def revoke_api_key(key_id: int):
    with get_conn() as conn:
        cur = conn.execute("UPDATE api_keys SET is_active = 0 WHERE id = ?", (key_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="API key not found.")
    return {"revoked": True, "id": key_id}


@app.post("/api/v1/send", tags=["External Integration API"])
async def external_send_sms(
    payload: SmsSendRequest,
    _api_key: dict[str, Any] = Depends(verify_external_api_key),
):
    """External integration endpoint authenticated via X-API-Key."""
    return await _execute_sms_send(payload)


@app.post("/api/v1/bulk", status_code=201, tags=["External Integration API"])
async def external_bulk_campaign(
    payload: CampaignCreate,
    background_tasks: BackgroundTasks,
    _api_key: dict[str, Any] = Depends(verify_external_api_key),
):
    """External bulk campaign endpoint authenticated via X-API-Key."""
    return await _create_campaign(payload, background_tasks=background_tasks, wait_for_completion=False)


@app.get("/api/v1/messages/{message_id}", tags=["External Integration API"])
async def external_get_message_status(
    message_id: int,
    _api_key: dict[str, Any] = Depends(verify_external_api_key),
):
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM messages WHERE id = ?", (message_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Message not found.")
    return dict(row)
