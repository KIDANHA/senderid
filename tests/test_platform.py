"""End-to-end tests for the Bulk SMS & Sender ID platform."""

from __future__ import annotations

import os
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
import pytest
from fastapi.testclient import TestClient

from app.db import init_db
from app.gateways import GenericHTTPGateway
from app.main import app
from app.sms_utils import analyze_sms, normalize_phone, validate_sender_id


@pytest.fixture()
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_file = tmp_path / "test_sms.db"
    monkeypatch.setenv("SMS_PLATFORM_DB", str(db_file))
    init_db(db_file)
    with TestClient(app) as c:
        yield c


def test_sms_encoding_and_segments():
    m1 = analyze_sms("Hello world")
    assert m1.encoding == "GSM-7"
    assert m1.segments == 1

    # 161 GSM-7 chars -> 2 segments
    m2 = analyze_sms("A" * 161)
    assert m2.encoding == "GSM-7"
    assert m2.segments == 2

    # Euro sign consumes 2 septets -> 81 euros = 162 septets -> 2 segments
    m3 = analyze_sms("€" * 81)
    assert m3.encoding == "GSM-7"
    assert m3.segments == 2

    # Emoji forces UCS-2 (70 chars limit for 1 segment)
    m4 = analyze_sms("Hello 👋 " + ("A" * 65))
    assert m4.encoding == "UCS-2"
    assert m4.segments == 2


def test_sender_id_and_phone_validation():
    sid, stype = validate_sender_id("ACMEPAY")
    assert sid == "ACMEPAY"
    assert stype == "alphanumeric"

    sc, sctype = validate_sender_id("15022")
    assert sc == "15022"
    assert sctype == "shortcode"

    with pytest.raises(ValueError):
        validate_sender_id("TOOLONGSENDERID")

    with pytest.raises(ValueError):
        validate_sender_id("123456", "alphanumeric")

    assert normalize_phone("0712 345 678", "+255") == "+255712345678"
    assert normalize_phone("+254712000202") == "+254712000202"


def test_sender_id_approval_and_send_flow(client: TestClient):
    # Register a pending Sender ID
    resp = client.post(
        "/api/sender-ids",
        json={
            "sender_id": "PAYFLOW",
            "provider_key": "sandbox",
            "purpose": "Payment receipts",
            "auto_approve": False,
        },
    )
    assert resp.status_code == 201
    sender = resp.json()
    assert sender["status"] == "pending"

    # Sending with unapproved Sender ID should fail
    blocked = client.post(
        "/api/sms/send",
        json={
            "sender_id": "PAYFLOW",
            "recipients": ["+255712111222"],
            "message": "Your receipt #1",
        },
    )
    assert blocked.status_code == 400

    # Approve Sender ID
    approve = client.patch(
        f"/api/sender-ids/{sender['id']}/status",
        json={"status": "approved", "is_default": True},
    )
    assert approve.status_code == 200
    assert approve.json()["status"] == "approved"
    assert approve.json()["is_default"] == 1

    # Now sending succeeds (including simulated failure on suffix 0000)
    sent = client.post(
        "/api/sms/send",
        json={
            "sender_id": "PAYFLOW",
            "recipients": ["+255712111222", "+255712000000"],
            "message": "Your receipt #1",
        },
    )
    assert sent.status_code == 200
    data = sent.json()
    assert data["sent_count"] == 1
    assert data["failed_count"] == 1


def test_contacts_opt_out_and_bulk_campaign_with_dlr(client: TestClient):
    # Import contacts via CSV text
    imp = client.post(
        "/api/contacts/import",
        json={
            "csv_text": "name,phone,group\nGrace,+255711111111,Launch\nPeter,0722222222,Launch\n",
            "default_group": "Launch",
            "default_country_code": "+255",
        },
    )
    assert imp.status_code == 200
    assert imp.json()["added"] == 2

    # Opt out Peter
    contacts = client.get("/api/contacts?group=Launch").json()["contacts"]
    peter = next(c for c in contacts if c["name"] == "Peter")
    opt = client.patch(f"/api/contacts/{peter['id']}", json={"opted_out": True})
    assert opt.status_code == 200

    # Launch bulk campaign to Launch group (TestClient runs BackgroundTasks synchronously)
    camp_resp = client.post(
        "/api/campaigns",
        json={
            "name": "Launch Day",
            "sender_id": "MYBRAND",
            "group_name": "Launch",
            "message_template": "Hi {{name}}, welcome to PulseSMS!",
        },
    )
    assert camp_resp.status_code == 201
    camp_id = camp_resp.json()["id"]

    details = client.get(f"/api/campaigns/{camp_id}").json()
    assert details["campaign"]["sent_count"] == 1
    assert details["campaign"]["failed_count"] == 1
    grace_msg = next(m for m in details["messages"] if m["recipient"] == "+255711111111")
    assert "Hi Grace, welcome to PulseSMS!" == grace_msg["body"]
    assert grace_msg["status"] == "sent"

    # Simulate DLR webhook delivery notification
    dlr = client.post(
        "/api/webhooks/dlr/sandbox",
        json={"message_id": grace_msg["provider_message_id"], "status": "delivered"},
    )
    assert dlr.status_code == 200
    assert dlr.json()["matched"] == 1

    updated_details = client.get(f"/api/campaigns/{camp_id}").json()
    assert updated_details["campaign"]["delivered_count"] == 1


def test_external_api_key_auth(client: TestClient):
    # Missing API key -> 401
    no_key = client.post(
        "/api/v1/send",
        json={"sender_id": "MYBRAND", "recipients": ["+255712000101"], "message": "Hi"},
    )
    assert no_key.status_code == 401

    # Generate API key
    key_resp = client.post("/api/keys", json={"name": "Billing Service"})
    assert key_resp.status_code == 201
    raw_key = key_resp.json()["api_key"]
    key_id = key_resp.json()["id"]

    # Send with valid API key
    ok = client.post(
        "/api/v1/send",
        headers={"X-API-Key": raw_key},
        json={"sender_id": "MYBRAND", "recipients": ["+255712000101"], "message": "Invoice paid"},
    )
    assert ok.status_code == 200
    assert ok.json()["sent_count"] == 1

    # Revoke key -> 401
    client.delete(f"/api/keys/{key_id}")
    revoked = client.post(
        "/api/v1/send",
        headers={"X-API-Key": raw_key},
        json={"sender_id": "MYBRAND", "recipients": ["+255712000101"], "message": "Invoice paid"},
    )
    assert revoked.status_code == 401


@pytest.mark.anyio
async def test_generic_http_gateway_payload_rendering():
    gw = GenericHTTPGateway(
        key="custom",
        name="Custom Aggregator",
        config={
            "endpoint_url": "https://sms.example.test/v1/send",
            "http_method": "POST",
            "auth_type": "bearer",
            "auth_secret": "secret-token",
            "content_type": "json",
            "payload_template": {
                "from": "{{sender_id}}",
                "to": "{{to}}",
                "text": "{{message}}",
                "ref": "{{reference}}",
            },
            "response_id_path": "data.id",
            "success_status_codes": [200, 201],
        },
    )

    mock_response = httpx.Response(201, json={"data": {"id": "gw_998877"}})
    with patch("httpx.AsyncClient.request", new=AsyncMock(return_value=mock_response)) as mock_req:
        res = await gw.send_sms("MYBRAND", "+255712000101", "Hello!", "msg_42")

    assert res.success is True
    assert res.status == "sent"
    assert res.provider_message_id == "gw_998877"
    call_kwargs = mock_req.call_args.kwargs
    assert call_kwargs["headers"]["Authorization"] == "Bearer secret-token"
    assert call_kwargs["json"] == {
        "from": "MYBRAND",
        "to": "+255712000101",
        "text": "Hello!",
        "ref": "msg_42",
    }
