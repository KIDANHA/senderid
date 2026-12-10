# PulseSMS — Bulk SMS & Sender ID Integration Platform

A FastAPI + SQLite + Web Dashboard platform for registering and approving **Sender IDs**, managing contacts/groups, launching personalized **Bulk SMS campaigns**, testing locally with a **Sandbox Simulator**, and connecting real telecom/SMS aggregators via a **Generic HTTP Gateway adapter** and **DLR webhooks**.

## Features

- **Sender ID Management**: Register Alphanumeric (3–11 chars), Shortcode, or Numeric Sender IDs; enforce carrier approval before live dispatch; bind each Sender ID to a specific gateway provider.
- **Bulk SMS & Personalization**: Send instant SMS or launch bulk campaigns targeting contact groups or custom lists with `{{name}}`, `{{phone}}`, and `{{group}}` merge tags.
- **GSM-7 & UCS-2 Segment Meter**: Accurate character, septet, encoding, and multi-part SMS segment calculation.
- **Contacts & Opt-Out Compliance**: Add contacts, import CSV files or pasted lists with E.164 normalization, and automatically block opted-out recipients.
- **Pluggable Gateways**:
  - `sandbox`: Local simulator (numbers ending in `0000` simulate carrier failure; supports manual/webhook DLR testing).
  - `generic_http`: Configurable HTTP REST/Form adapter with built-in presets (Custom REST JSON, Twilio, Africa's Talking, Beem Africa).
- **Delivery Reports (DLR) & Webhooks**: Receive carrier callbacks at `POST /api/webhooks/dlr/{provider_key}` and inspect webhook logs in the UI.
- **External Integration API (`/api/v1/*`)**: Generate API keys (`X-API-Key`) to integrate your own apps, e-commerce checkouts, or CRMs.

## Quick Start

```bash
pip install -r requirements.txt
uvicorn app.main:app --reload --port 8000
```

Then open:
- **Dashboard**: http://127.0.0.1:8000
- **Interactive API Docs (Swagger)**: http://127.0.0.1:8000/docs

## Running Tests

```bash
python -m pytest -v
```
