"""SQLite database connection, schema initialization, and data access helpers."""

from __future__ import annotations

import json
import os
import secrets
import hashlib
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

DEFAULT_DB_PATH = Path(__file__).resolve().parent.parent / "data" / "sms_platform.db"


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def get_db_path() -> Path:
    env_path = os.environ.get("SMS_PLATFORM_DB")
    return Path(env_path) if env_path else DEFAULT_DB_PATH


@contextmanager
def get_conn(db_path: Path | None = None) -> Iterator[sqlite3.Connection]:
    path = db_path or get_db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA journal_mode = WAL;")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS providers (
    key TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('sandbox', 'generic_http')),
    config_json TEXT NOT NULL DEFAULT '{}',
    is_active INTEGER NOT NULL DEFAULT 1,
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sender_ids (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender_id TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL CHECK(type IN ('alphanumeric', 'numeric', 'shortcode')),
    provider_key TEXT NOT NULL DEFAULT 'sandbox',
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'rejected')),
    purpose TEXT NOT NULL DEFAULT '',
    sample_message TEXT NOT NULL DEFAULT '',
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (provider_key) REFERENCES providers(key) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS contacts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL UNIQUE,
    group_name TEXT NOT NULL DEFAULT 'General',
    tags TEXT NOT NULL DEFAULT '',
    opted_out INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS campaigns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    sender_id TEXT NOT NULL,
    message_template TEXT NOT NULL,
    group_name TEXT NOT NULL DEFAULT '',
    provider_key TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('draft', 'queued', 'sending', 'completed', 'partial', 'failed')),
    total_recipients INTEGER NOT NULL DEFAULT 0,
    sent_count INTEGER NOT NULL DEFAULT 0,
    delivered_count INTEGER NOT NULL DEFAULT 0,
    failed_count INTEGER NOT NULL DEFAULT 0,
    estimated_segments INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    completed_at TEXT
);

CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    campaign_id INTEGER,
    sender_id TEXT NOT NULL,
    recipient TEXT NOT NULL,
    body TEXT NOT NULL,
    segments INTEGER NOT NULL DEFAULT 1,
    encoding TEXT NOT NULL DEFAULT 'GSM-7',
    provider_key TEXT NOT NULL,
    provider_message_id TEXT,
    status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued', 'sent', 'delivered', 'failed')),
    error_message TEXT,
    cost REAL NOT NULL DEFAULT 0.0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (campaign_id) REFERENCES campaigns(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    key_prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS webhook_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider_key TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    processed INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_status ON messages(status);
CREATE INDEX IF NOT EXISTS idx_messages_campaign ON messages(campaign_id);
CREATE INDEX IF NOT EXISTS idx_messages_provider_msg_id ON messages(provider_message_id);
CREATE INDEX IF NOT EXISTS idx_contacts_group ON contacts(group_name);
"""


def hash_api_key(raw_key: str) -> str:
    return hashlib.sha256(raw_key.encode("utf-8")).hexdigest()


def init_db(db_path: Path | None = None) -> None:
    """Create schema and seed default providers, a sandbox Sender ID, and sample data if empty."""
    now = utc_now()
    with get_conn(db_path) as conn:
        conn.executescript(SCHEMA_SQL)

        # Seed default providers if none exist
        existing_providers = conn.execute("SELECT COUNT(*) FROM providers").fetchone()[0]
        if existing_providers == 0:
            sandbox_cfg = {
                "auto_deliver": False,
                "fail_suffix": "0000",
                "cost_per_segment": 0.015,
            }
            generic_cfg = {
                "endpoint_url": "https://api.example-sms-gateway.com/v1/messages",
                "http_method": "POST",
                "auth_type": "bearer",
                "auth_username": "",
                "auth_secret": "",
                "api_key_header": "X-API-Key",
                "headers": {"Content-Type": "application/json"},
                "content_type": "json",
                "payload_template": {
                    "from": "{{sender_id}}",
                    "to": "{{to}}",
                    "text": "{{message}}",
                    "reference": "{{reference}}",
                },
                "response_id_path": "message_id",
                "success_status_codes": [200, 201, 202],
                "timeout_seconds": 15,
                "cost_per_segment": 0.02,
            }
            conn.execute(
                """
                INSERT INTO providers (key, name, kind, config_json, is_active, is_default, created_at, updated_at)
                VALUES (?, ?, ?, ?, 1, 1, ?, ?)
                """,
                ("sandbox", "Sandbox Simulator", "sandbox", json.dumps(sandbox_cfg), now, now),
            )
            conn.execute(
                """
                INSERT INTO providers (key, name, kind, config_json, is_active, is_default, created_at, updated_at)
                VALUES (?, ?, ?, ?, 1, 0, ?, ?)
                """,
                ("generic_http", "Generic HTTP Gateway", "generic_http", json.dumps(generic_cfg), now, now),
            )

        # Seed a default approved Sender ID for immediate testing if empty
        existing_senders = conn.execute("SELECT COUNT(*) FROM sender_ids").fetchone()[0]
        if existing_senders == 0:
            conn.execute(
                """
                INSERT INTO sender_ids (sender_id, type, provider_key, status, purpose, sample_message, is_default, created_at, updated_at)
                VALUES (?, ?, ?, 'approved', ?, ?, 1, ?, ?)
                """,
                (
                    "MYBRAND",
                    "alphanumeric",
                    "sandbox",
                    "Transactional alerts and bulk customer notifications",
                    "Hello {{name}}, your order #1042 has been dispatched.",
                    now,
                    now,
                ),
            )

        # Seed sample contacts if empty
        existing_contacts = conn.execute("SELECT COUNT(*) FROM contacts").fetchone()[0]
        if existing_contacts == 0:
            sample_contacts = [
                ("Amina Hassan", "+255712000101", "VIP Customers", "vip,retail"),
                ("John Mwangi", "+254712000202", "VIP Customers", "vip"),
                ("Neema Kileo", "+255755000303", "Newsletter", "promo"),
            ]
            for name, phone, group_name, tags in sample_contacts:
                conn.execute(
                    """
                    INSERT INTO contacts (name, phone, group_name, tags, opted_out, created_at)
                    VALUES (?, ?, ?, ?, 0, ?)
                    """,
                    (name, phone, group_name, tags, now),
                )


def generate_api_key(name: str, db_path: Path | None = None) -> dict[str, Any]:
    raw_key = f"bsms_live_{secrets.token_urlsafe(24)}"
    prefix = raw_key[:16]
    key_hash = hash_api_key(raw_key)
    now = utc_now()
    with get_conn(db_path) as conn:
        cur = conn.execute(
            """
            INSERT INTO api_keys (name, key_prefix, key_hash, is_active, created_at)
            VALUES (?, ?, ?, 1, ?)
            """,
            (name.strip(), prefix, key_hash, now),
        )
        key_id = cur.lastrowid
    return {
        "id": key_id,
        "name": name.strip(),
        "key_prefix": prefix,
        "api_key": raw_key,
        "created_at": now,
    }


def refresh_campaign_counts(conn: sqlite3.Connection, campaign_id: int) -> None:
    """Recompute campaign counters and status from its messages."""
    row = conn.execute(
        """
        SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN status IN ('sent', 'delivered') THEN 1 ELSE 0 END) AS sent_ok,
            SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) AS delivered,
            SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
            SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued
        FROM messages
        WHERE campaign_id = ?
        """,
        (campaign_id,),
    ).fetchone()

    total = row["total"] or 0
    sent_ok = row["sent_ok"] or 0
    delivered = row["delivered"] or 0
    failed = row["failed"] or 0
    queued = row["queued"] or 0

    if queued > 0:
        status = "sending"
        completed_at = None
    elif total == 0 or failed == total:
        status = "failed"
        completed_at = utc_now()
    elif failed > 0:
        status = "partial"
        completed_at = utc_now()
    else:
        status = "completed"
        completed_at = utc_now()

    conn.execute(
        """
        UPDATE campaigns
        SET sent_count = ?, delivered_count = ?, failed_count = ?, status = ?,
            completed_at = COALESCE(?, completed_at)
        WHERE id = ?
        """,
        (sent_ok, delivered, failed, status, completed_at, campaign_id),
    )
