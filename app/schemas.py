"""Pydantic request and response schemas for the Bulk SMS & Sender ID API."""

from __future__ import annotations

from typing import Any
from pydantic import BaseModel, Field


class SenderIdCreate(BaseModel):
    sender_id: str = Field(..., min_length=3, max_length=15, description="Alphanumeric (3-11 chars) or numeric/shortcode")
    type: str | None = Field(default=None, description="alphanumeric | numeric | shortcode")
    provider_key: str = Field(default="sandbox")
    purpose: str = Field(default="")
    sample_message: str = Field(default="")
    auto_approve: bool = Field(default=False, description="Approve immediately (useful for sandbox/dev)")


class SenderIdStatusUpdate(BaseModel):
    status: str = Field(..., description="pending | approved | rejected")
    is_default: bool | None = None


class ContactCreate(BaseModel):
    name: str = Field(default="")
    phone: str
    group_name: str = Field(default="General")
    tags: str = Field(default="")


class ContactUpdate(BaseModel):
    name: str | None = None
    group_name: str | None = None
    tags: str | None = None
    opted_out: bool | None = None


class ContactImportText(BaseModel):
    csv_text: str = Field(..., description="Lines of phone or name,phone,group,tags")
    default_group: str = Field(default="Imported")
    default_country_code: str = Field(default="+255")


class SmsPreviewRequest(BaseModel):
    message: str
    sample_name: str = Field(default="Customer")
    sample_phone: str = Field(default="+255712345678")


class SmsSendRequest(BaseModel):
    sender_id: str
    recipients: list[str] = Field(..., min_length=1)
    message: str = Field(..., min_length=1)
    provider_key: str | None = None
    default_country_code: str = Field(default="+255")
    allow_unapproved_in_sandbox: bool = Field(default=False)


class CampaignCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=120)
    sender_id: str
    message_template: str = Field(..., min_length=1)
    group_name: str | None = Field(default=None, description="Send to all active contacts in this group (or ALL)")
    recipients: list[str] = Field(default_factory=list, description="Optional ad-hoc recipients")
    provider_key: str | None = None
    default_country_code: str = Field(default="+255")


class ProviderUpsert(BaseModel):
    name: str
    kind: str = Field(..., description="sandbox | generic_http")
    config: dict[str, Any] = Field(default_factory=dict)
    is_active: bool = True
    is_default: bool = False


class ApiKeyCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=80)


class SimulateDlrRequest(BaseModel):
    status: str = Field(..., description="delivered | failed")
    error_message: str | None = None
