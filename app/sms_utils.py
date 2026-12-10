"""SMS encoding, segment calculation, phone normalization, and Sender ID validation utilities."""

from __future__ import annotations

import re
from dataclasses import dataclass

# Standard GSM-7 basic character set (7-bit)
GSM7_BASIC = set(
    "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ\x1bÆæßÉ !\"#¤%&'()*+,-./"
    "0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿"
    "abcdefghijklmnopqrstuvwxyzäöñüà"
)

# Extended GSM-7 characters (consume 2 septets because of escape prefix)
GSM7_EXTENDED = set("^{}\\[~]|€")

ALPHANUMERIC_SENDER_RE = re.compile(r"^[A-Za-z0-9 _-]{3,11}$")
NUMERIC_SENDER_RE = re.compile(r"^\+?[0-9]{3,15}$")
E164_RE = re.compile(r"^\+[1-9][0-9]{6,14}$")
TEMPLATE_VAR_RE = re.compile(r"\{\{\s*([a-zA-Z0-9_]+)\s*\}\}")


@dataclass(frozen=True)
class SmsMetrics:
    encoding: str
    characters: int
    septets_or_units: int
    segments: int
    per_segment_limit: int
    remaining_in_segment: int


def analyze_sms(text: str) -> SmsMetrics:
    """Calculate encoding (GSM-7 vs UCS-2), character count, and SMS segment count."""
    if not text:
        return SmsMetrics(
            encoding="GSM-7",
            characters=0,
            septets_or_units=0,
            segments=0,
            per_segment_limit=160,
            remaining_in_segment=160,
        )

    septets = 0
    is_gsm7 = True
    for ch in text:
        if ch in GSM7_BASIC:
            septets += 1
        elif ch in GSM7_EXTENDED:
            septets += 2
        else:
            is_gsm7 = False
            break

    if is_gsm7:
        if septets <= 160:
            segments = 1
            limit = 160
            remaining = 160 - septets
        else:
            limit = 153
            segments = (septets + limit - 1) // limit
            remaining = (segments * limit) - septets
        return SmsMetrics(
            encoding="GSM-7",
            characters=len(text),
            septets_or_units=septets,
            segments=segments,
            per_segment_limit=limit,
            remaining_in_segment=remaining,
        )

    units = len(text)
    if units <= 70:
        segments = 1
        limit = 70
        remaining = 70 - units
    else:
        limit = 67
        segments = (units + limit - 1) // limit
        remaining = (segments * limit) - units
    return SmsMetrics(
        encoding="UCS-2",
        characters=units,
        septets_or_units=units,
        segments=segments,
        per_segment_limit=limit,
        remaining_in_segment=remaining,
    )


def validate_sender_id(sender_id: str, sender_type: str | None = None) -> tuple[str, str]:
    """Validate and classify a Sender ID according to GSM/telecom standards.

    Returns (normalized_sender_id, inferred_or_validated_type).
    Raises ValueError if invalid.
    """
    cleaned = sender_id.strip()
    if not cleaned:
        raise ValueError("Sender ID cannot be empty.")

    if sender_type is None:
        if cleaned.startswith("+") or cleaned.isdigit():
            sender_type = "shortcode" if len(cleaned.lstrip("+")) <= 6 else "numeric"
        else:
            sender_type = "alphanumeric"

    sender_type = sender_type.lower().strip()
    if sender_type not in {"alphanumeric", "numeric", "shortcode"}:
        raise ValueError("Sender type must be 'alphanumeric', 'numeric', or 'shortcode'.")

    if sender_type == "alphanumeric":
        # Strip spaces only? Telecom guidelines allow letters/digits and sometimes space/-/_ up to 11 chars,
        # but alphanumeric IDs must contain at least one letter.
        if not ALPHANUMERIC_SENDER_RE.match(cleaned):
            raise ValueError(
                "Alphanumeric Sender ID must be 3-11 characters using letters, digits, spaces, '-' or '_'."
            )
        if not any(c.isalpha() for c in cleaned):
            raise ValueError("Alphanumeric Sender ID must contain at least one letter.")
        return cleaned, "alphanumeric"

    if not NUMERIC_SENDER_RE.match(cleaned):
        raise ValueError("Numeric/Shortcode Sender ID must be 3-15 digits (optional leading '+').")
    if sender_type == "shortcode" and len(cleaned.lstrip("+")) > 8:
        raise ValueError("Shortcode Sender ID cannot exceed 8 digits.")
    return cleaned, sender_type


def normalize_phone(raw_phone: str, default_country_code: str = "+255") -> str:
    """Normalize a phone number into E.164 format.

    Accepts formats like '+255712345678', '0712 345 678', '255712345678'.
    """
    if not raw_phone:
        raise ValueError("Phone number cannot be empty.")

    cleaned = re.sub(r"[\s\-()]+", "", raw_phone.strip())
    if cleaned.startswith("00"):
        cleaned = "+" + cleaned[2:]
    elif cleaned.startswith("0"):
        cc = default_country_code if default_country_code.startswith("+") else f"+{default_country_code}"
        cleaned = cc + cleaned[1:]
    elif not cleaned.startswith("+"):
        cleaned = "+" + cleaned

    if not E164_RE.match(cleaned):
        raise ValueError(
            f"Invalid phone number '{raw_phone}'. Expected E.164 format like +255712345678."
        )
    return cleaned


def render_message_template(template: str, variables: dict[str, str] | None = None) -> str:
    """Substitute {{variable}} placeholders safely using provided values."""
    if not variables:
        return template

    def _replace(match: re.Match[str]) -> str:
        key = match.group(1)
        return str(variables.get(key, match.group(0)))

    return TEMPLATE_VAR_RE.sub(_replace, template)
