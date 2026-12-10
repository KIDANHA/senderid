"""Pluggable SMS gateway adapters (Sandbox Simulator + Generic HTTP Gateway)."""

from __future__ import annotations

import json
import secrets
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any

import httpx


@dataclass
class SendResult:
    success: bool
    status: str  # 'sent' | 'delivered' | 'failed'
    provider_message_id: str | None = None
    error_message: str | None = None
    raw_response: dict[str, Any] = field(default_factory=dict)


@dataclass
class DLRUpdate:
    provider_message_id: str
    status: str  # 'sent' | 'delivered' | 'failed'
    error_message: str | None = None


def extract_json_path(data: Any, path: str) -> Any:
    """Extract a nested value from dict/list using dot notation like 'a.b.0.id'."""
    if not path:
        return None
    current = data
    for part in path.split("."):
        if isinstance(current, dict) and part in current:
            current = current[part]
        elif isinstance(current, list):
            try:
                idx = int(part)
                current = current[idx]
            except (ValueError, IndexError):
                return None
        else:
            return None
    return current


def render_nested_template(obj: Any, variables: dict[str, str]) -> Any:
    """Recursively substitute {{var}} placeholders inside dicts, lists, and strings."""
    if isinstance(obj, str):
        out = obj
        for key, val in variables.items():
            out = out.replace(f"{{{{{key}}}}}", str(val))
        return out
    if isinstance(obj, list):
        return [render_nested_template(item, variables) for item in obj]
    if isinstance(obj, dict):
        return {k: render_nested_template(v, variables) for k, v in obj.items()}
    return obj


class BaseSMSGateway(ABC):
    def __init__(self, key: str, name: str, config: dict[str, Any]) -> None:
        self.key = key
        self.name = name
        self.config = config

    @abstractmethod
    async def send_sms(
        self,
        sender_id: str,
        recipient: str,
        message: str,
        reference: str,
    ) -> SendResult:
        """Dispatch a single SMS message."""

    @abstractmethod
    async def check_health(self) -> dict[str, Any]:
        """Validate gateway configuration and readiness."""


class SandboxGateway(BaseSMSGateway):
    """Local simulator gateway for testing Sender IDs, bulk campaigns, and DLR callbacks."""

    async def send_sms(
        self,
        sender_id: str,
        recipient: str,
        message: str,
        reference: str,
    ) -> SendResult:
        fail_suffix = str(self.config.get("fail_suffix", "0000") or "")
        auto_deliver = bool(self.config.get("auto_deliver", False))

        if fail_suffix and recipient.endswith(fail_suffix):
            return SendResult(
                success=False,
                status="failed",
                provider_message_id=f"sim_fail_{secrets.token_hex(6)}",
                error_message=f"Simulated carrier failure (recipient ends with '{fail_suffix}')",
                raw_response={"simulated": True, "sender_id": sender_id, "to": recipient},
            )

        msg_id = f"sim_{secrets.token_hex(8)}"
        status = "delivered" if auto_deliver else "sent"
        return SendResult(
            success=True,
            status=status,
            provider_message_id=msg_id,
            raw_response={
                "simulated": True,
                "message_id": msg_id,
                "sender_id": sender_id,
                "to": recipient,
                "reference": reference,
                "status": status,
            },
        )

    async def check_health(self) -> dict[str, Any]:
        return {
            "ok": True,
            "provider": self.key,
            "kind": "sandbox",
            "detail": "Sandbox Simulator is active and ready for local testing.",
        }


class GenericHTTPGateway(BaseSMSGateway):
    """Configurable HTTP REST/Form adapter for connecting any external SMS provider."""

    async def send_sms(
        self,
        sender_id: str,
        recipient: str,
        message: str,
        reference: str,
    ) -> SendResult:
        endpoint_url = str(self.config.get("endpoint_url", "")).strip()
        if not endpoint_url:
            return SendResult(
                success=False,
                status="failed",
                error_message="Generic HTTP Gateway endpoint_url is not configured.",
            )

        variables = {
            "sender_id": sender_id,
            "to": recipient,
            "message": message,
            "reference": reference,
        }

        url = render_nested_template(endpoint_url, variables)
        method = str(self.config.get("http_method", "POST")).upper().strip()
        content_type = str(self.config.get("content_type", "json")).lower().strip()
        timeout = float(self.config.get("timeout_seconds", 15))
        success_codes = set(self.config.get("success_status_codes") or [200, 201, 202])

        headers = dict(self.config.get("headers") or {})
        auth_type = str(self.config.get("auth_type", "none")).lower().strip()
        auth_username = str(self.config.get("auth_username", ""))
        auth_secret = str(self.config.get("auth_secret", ""))
        api_key_header = str(self.config.get("api_key_header", "X-API-Key"))

        auth: tuple[str, str] | None = None
        if auth_type == "bearer" and auth_secret:
            headers["Authorization"] = f"Bearer {auth_secret}"
        elif auth_type == "basic" and (auth_username or auth_secret):
            auth = (auth_username, auth_secret)
        elif auth_type == "api_key_header" and auth_secret:
            headers[api_key_header] = auth_secret

        raw_template = self.config.get("payload_template") or {
            "from": "{{sender_id}}",
            "to": "{{to}}",
            "text": "{{message}}",
            "reference": "{{reference}}",
        }
        if isinstance(raw_template, str):
            raw_template = json.loads(raw_template)
        payload = render_nested_template(raw_template, variables)

        request_kwargs: dict[str, Any] = {
            "method": method,
            "url": url,
            "headers": headers,
            "timeout": timeout,
        }
        if auth is not None:
            request_kwargs["auth"] = auth

        if method == "GET" or content_type == "query":
            request_kwargs["params"] = payload
        elif content_type == "form":
            headers.pop("Content-Type", None)
            request_kwargs["data"] = payload
        else:
            request_kwargs["json"] = payload

        try:
            async with httpx.AsyncClient() as client:
                resp = await client.request(**request_kwargs)
        except httpx.HTTPError as exc:
            return SendResult(
                success=False,
                status="failed",
                error_message=f"HTTP request failed: {exc}",
            )

        parsed_body: Any
        try:
            parsed_body = resp.json()
        except ValueError:
            parsed_body = {"raw_text": resp.text}

        if resp.status_code not in success_codes:
            return SendResult(
                success=False,
                status="failed",
                error_message=f"Gateway returned HTTP {resp.status_code}: {resp.text[:300]}",
                raw_response=parsed_body if isinstance(parsed_body, dict) else {"body": parsed_body},
            )

        id_path = str(self.config.get("response_id_path", "message_id")).strip()
        extracted_id = extract_json_path(parsed_body, id_path)
        provider_msg_id = str(extracted_id) if extracted_id is not None else f"http_{secrets.token_hex(6)}"

        return SendResult(
            success=True,
            status="sent",
            provider_message_id=provider_msg_id,
            raw_response=parsed_body if isinstance(parsed_body, dict) else {"body": parsed_body},
        )

    async def check_health(self) -> dict[str, Any]:
        endpoint_url = str(self.config.get("endpoint_url", "")).strip()
        if not endpoint_url:
            return {
                "ok": False,
                "provider": self.key,
                "kind": "generic_http",
                "detail": "Missing endpoint_url configuration.",
            }
        is_example = "example-sms-gateway.com" in endpoint_url
        return {
            "ok": not is_example,
            "provider": self.key,
            "kind": "generic_http",
            "detail": (
                "Replace the placeholder example-sms-gateway.com URL with your SMS provider endpoint."
                if is_example
                else f"Configured for {self.config.get('http_method', 'POST')} {endpoint_url}"
            ),
        }


def build_gateway(provider_row: dict[str, Any]) -> BaseSMSGateway:
    """Instantiate the right adapter from a database provider row."""
    cfg = provider_row.get("config_json") or "{}"
    if isinstance(cfg, str):
        cfg = json.loads(cfg)
    kind = provider_row["kind"]
    if kind == "sandbox":
        return SandboxGateway(provider_row["key"], provider_row["name"], cfg)
    if kind == "generic_http":
        return GenericHTTPGateway(provider_row["key"], provider_row["name"], cfg)
    raise ValueError(f"Unsupported provider kind: {kind}")


def normalize_dlr_status(raw_status: str) -> str:
    """Map heterogeneous gateway DLR status strings into 'delivered', 'failed', or 'sent'."""
    val = (raw_status or "").strip().lower()
    if val in {"delivered", "delivrd", "success", "completed", "ok", "1"}:
        return "delivered"
    if val in {"failed", "undelivered", "rejected", "expired", "error", "bounced", "0"}:
        return "failed"
    return "sent"


def parse_dlr_payload(payload: Any) -> list[DLRUpdate]:
    """Parse common webhook DLR payloads (single dict, list, or nested events) into DLRUpdate items."""
    items: list[dict[str, Any]] = []
    if isinstance(payload, list):
        items = [x for x in payload if isinstance(x, dict)]
    elif isinstance(payload, dict):
        if isinstance(payload.get("events"), list):
            items = [x for x in payload["events"] if isinstance(x, dict)]
        elif isinstance(payload.get("results"), list):
            items = [x for x in payload["results"] if isinstance(x, dict)]
        else:
            items = [payload]

    updates: list[DLRUpdate] = []
    for item in items:
        msg_id = (
            item.get("provider_message_id")
            or item.get("message_id")
            or item.get("messageId")
            or item.get("MessageSid")
            or item.get("sid")
            or item.get("id")
        )
        raw_status = (
            item.get("status")
            or item.get("delivery_status")
            or item.get("MessageStatus")
            or item.get("state")
            or ""
        )
        if not msg_id or not raw_status:
            continue
        err = item.get("error") or item.get("error_message") or item.get("ErrorMessage")
        updates.append(
            DLRUpdate(
                provider_message_id=str(msg_id),
                status=normalize_dlr_status(str(raw_status)),
                error_message=str(err) if err else None,
            )
        )
    return updates


GATEWAY_PRESETS: dict[str, dict[str, Any]] = {
    "custom_json": {
        "label": "Custom REST JSON Gateway",
        "endpoint_url": "https://api.your-sms-provider.com/v1/sms/send",
        "http_method": "POST",
        "auth_type": "bearer",
        "api_key_header": "X-API-Key",
        "content_type": "json",
        "headers": {"Content-Type": "application/json"},
        "payload_template": {
            "sender_id": "{{sender_id}}",
            "to": "{{to}}",
            "message": "{{message}}",
            "reference": "{{reference}}",
        },
        "response_id_path": "message_id",
        "success_status_codes": [200, 201, 202],
    },
    "twilio": {
        "label": "Twilio Programmable SMS",
        "endpoint_url": "https://api.twilio.com/2010-04-01/Accounts/YOUR_ACCOUNT_SID/Messages.json",
        "http_method": "POST",
        "auth_type": "basic",
        "api_key_header": "X-API-Key",
        "content_type": "form",
        "headers": {},
        "payload_template": {
            "From": "{{sender_id}}",
            "To": "{{to}}",
            "Body": "{{message}}",
        },
        "response_id_path": "sid",
        "success_status_codes": [200, 201],
    },
    "africas_talking": {
        "label": "Africa's Talking SMS",
        "endpoint_url": "https://api.africastalking.com/version1/messaging",
        "http_method": "POST",
        "auth_type": "api_key_header",
        "api_key_header": "apiKey",
        "content_type": "form",
        "headers": {"Accept": "application/json"},
        "payload_template": {
            "username": "sandbox",
            "from": "{{sender_id}}",
            "to": "{{to}}",
            "message": "{{message}}",
        },
        "response_id_path": "SMSMessageData.Recipients.0.messageId",
        "success_status_codes": [200, 201],
    },
    "beem_africa": {
        "label": "Beem Africa / East Africa REST",
        "endpoint_url": "https://apisms.beem.africa/v1/send",
        "http_method": "POST",
        "auth_type": "basic",
        "api_key_header": "X-API-Key",
        "content_type": "json",
        "headers": {"Content-Type": "application/json"},
        "payload_template": {
            "source_addr": "{{sender_id}}",
            "encoding": 0,
            "message": "{{message}}",
            "recipients": [{"recipient_id": "{{reference}}", "dest_addr": "{{to}}"}],
        },
        "response_id_path": "request_id",
        "success_status_codes": [200, 201],
    },
}
