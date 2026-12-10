# PulseSMS — Bulk SMS & Sender ID Integration Platform

A Bulk SMS & Sender ID platform with **dual deployment support**:
1. **Cloudflare Workers + D1 SQLite + Static Assets** (`wrangler.jsonc`, `src/worker.js`, `public/`, `migrations/0001_init.sql`) — deploys directly via Cloudflare Workers Builds (`npx wrangler deploy`) from GitHub.
2. **Python FastAPI + SQLite** (`app/main.py`, `run.py`) — runs locally or on any Python host.

## Features

- **Sender ID Management**: Register Alphanumeric (3–11 chars), Shortcode, or Numeric Sender IDs; enforce approval before live dispatch; bind each Sender ID to a specific gateway provider.
- **Bulk SMS & Personalization**: Send instant SMS or launch bulk campaigns targeting contact groups or custom lists with `{{name}}`, `{{phone}}`, and `{{group}}` merge tags.
- **GSM-7 & UCS-2 Segment Meter**: Accurate character, septet, encoding, and multi-part SMS segment calculation.
- **Contacts & Opt-Out Compliance**: Add contacts, import CSV files or pasted lists with E.164 normalization, and automatically block opted-out recipients.
- **Pluggable Gateways**:
  - `sandbox`: Local simulator (numbers ending in `0000` simulate carrier failure; supports manual/webhook DLR testing).
  - `generic_http`: Configurable HTTP REST/Form adapter with built-in presets (Custom REST JSON, Twilio, Africa's Talking, Beem Africa).
- **Delivery Reports (DLR) & Webhooks**: Receive carrier callbacks at `POST /api/webhooks/dlr/{provider_key}` and inspect webhook logs in the UI.
- **External Integration API (`/api/v1/*`)**: Generate API keys (`X-API-Key`) to integrate your own apps, e-commerce checkouts, or CRMs.

## Deploy on Cloudflare Workers & Pages

The repository includes `wrangler.jsonc`, `src/worker.js`, `public/`, and `migrations/0001_init.sql`.
When connected to Cloudflare Workers Builds, `npx wrangler deploy` serves the dashboard from `./public` and provisions the `senderid-db` D1 SQLite database automatically.

## Run Locally (Python FastAPI)

```bash
pip install -r requirements.txt
python run.py
```

Then open:
- **Dashboard**: http://127.0.0.1:8000
- **Interactive API Docs (Swagger)**: http://127.0.0.1:8000/docs

## Running Tests

```bash
python -m pytest -v
```
