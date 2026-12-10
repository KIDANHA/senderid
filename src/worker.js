/**
 * PulseSMS — Bulk SMS & Sender ID Integration Platform (Cloudflare Workers + D1)
 */

const GSM7_BASIC = new Set(
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ\x1bÆæßÉ !\"#¤%&'()*+,-./" +
    "0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿" +
    "abcdefghijklmnopqrstuvwxyzäöñüà"
);
const GSM7_EXTENDED = new Set("^{}\\[~]|€");

const ALPHANUMERIC_SENDER_RE = /^[A-Za-z0-9 _-]{3,11}$/;
const NUMERIC_SENDER_RE = /^\+?[0-9]{3,15}$/;
const E164_RE = /^\+[1-9][0-9]{6,14}$/;
const TEMPLATE_VAR_RE = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

const GATEWAY_PRESETS = {
  custom_json: {
    label: "Custom REST JSON Gateway",
    endpoint_url: "https://api.your-sms-provider.com/v1/sms/send",
    http_method: "POST",
    auth_type: "bearer",
    api_key_header: "X-API-Key",
    content_type: "json",
    headers: { "Content-Type": "application/json" },
    payload_template: {
      sender_id: "{{sender_id}}",
      to: "{{to}}",
      message: "{{message}}",
      reference: "{{reference}}",
    },
    response_id_path: "message_id",
    success_status_codes: [200, 201, 202],
  },
  twilio: {
    label: "Twilio Programmable SMS",
    endpoint_url: "https://api.twilio.com/2010-04-01/Accounts/YOUR_ACCOUNT_SID/Messages.json",
    http_method: "POST",
    auth_type: "basic",
    api_key_header: "X-API-Key",
    content_type: "form",
    headers: {},
    payload_template: {
      From: "{{sender_id}}",
      To: "{{to}}",
      Body: "{{message}}",
    },
    response_id_path: "sid",
    success_status_codes: [200, 201],
  },
  africas_talking: {
    label: "Africa's Talking SMS",
    endpoint_url: "https://api.africastalking.com/version1/messaging",
    http_method: "POST",
    auth_type: "api_key_header",
    api_key_header: "apiKey",
    content_type: "form",
    headers: { Accept: "application/json" },
    payload_template: {
      username: "sandbox",
      from: "{{sender_id}}",
      to: "{{to}}",
      message: "{{message}}",
    },
    response_id_path: "SMSMessageData.Recipients.0.messageId",
    success_status_codes: [200, 201],
  },
  beem_africa: {
    label: "Beem Africa / East Africa REST",
    endpoint_url: "https://apisms.beem.africa/v1/send",
    http_method: "POST",
    auth_type: "basic",
    api_key_header: "X-API-Key",
    content_type: "json",
    headers: { "Content-Type": "application/json" },
    payload_template: {
      source_addr: "{{sender_id}}",
      encoding: 0,
      message: "{{message}}",
      recipients: [{ recipient_id: "{{reference}}", dest_addr: "{{to}}" }],
    },
    response_id_path: "request_id",
    success_status_codes: [200, 201],
  },
};

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS providers (
    key TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('sandbox', 'generic_http')),
    config_json TEXT NOT NULL DEFAULT '{}',
    is_active INTEGER NOT NULL DEFAULT 1,
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sender_ids (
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
  )`,
  `CREATE TABLE IF NOT EXISTS contacts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL UNIQUE,
    group_name TEXT NOT NULL DEFAULT 'General',
    tags TEXT NOT NULL DEFAULT '',
    opted_out INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS campaigns (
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
  )`,
  `CREATE TABLE IF NOT EXISTS messages (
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
  )`,
  `CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    key_prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    is_active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    last_used_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS webhook_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider_key TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    processed INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_messages_status ON messages(status)`,
  `CREATE INDEX IF NOT EXISTS idx_messages_campaign ON messages(campaign_id)`,
  `CREATE INDEX IF NOT EXISTS idx_messages_provider_msg_id ON messages(provider_message_id)`,
  `CREATE INDEX IF NOT EXISTS idx_contacts_group ON contacts(group_name)`,
];

class HttpError extends Error {
  constructor(status, detail) {
    super(detail);
    this.status = status;
    this.detail = detail;
  }
}

function utcNow() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function randomHex(byteCount = 8) {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function randomToken(byteCount = 24) {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Hex(input) {
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function analyzeSms(text) {
  if (!text) {
    return {
      encoding: "GSM-7",
      characters: 0,
      septets_or_units: 0,
      segments: 0,
      per_segment_limit: 160,
      remaining_in_segment: 160,
    };
  }
  let septets = 0;
  let isGsm7 = true;
  for (const ch of text) {
    if (GSM7_BASIC.has(ch)) {
      septets += 1;
    } else if (GSM7_EXTENDED.has(ch)) {
      septets += 2;
    } else {
      isGsm7 = false;
      break;
    }
  }
  if (isGsm7) {
    if (septets <= 160) {
      return {
        encoding: "GSM-7",
        characters: text.length,
        septets_or_units: septets,
        segments: 1,
        per_segment_limit: 160,
        remaining_in_segment: 160 - septets,
      };
    }
    const limit = 153;
    const segments = Math.ceil(septets / limit);
    return {
      encoding: "GSM-7",
      characters: text.length,
      septets_or_units: septets,
      segments,
      per_segment_limit: limit,
      remaining_in_segment: segments * limit - septets,
    };
  }
  const units = text.length;
  if (units <= 70) {
    return {
      encoding: "UCS-2",
      characters: units,
      septets_or_units: units,
      segments: 1,
      per_segment_limit: 70,
      remaining_in_segment: 70 - units,
    };
  }
  const limit = 67;
  const segments = Math.ceil(units / limit);
  return {
    encoding: "UCS-2",
    characters: units,
    septets_or_units: units,
    segments,
    per_segment_limit: limit,
    remaining_in_segment: segments * limit - units,
  };
}

function validateSenderId(senderId, senderType = null) {
  const cleaned = String(senderId || "").trim();
  if (!cleaned) throw new HttpError(400, "Sender ID cannot be empty.");

  let resolvedType = senderType ? String(senderType).toLowerCase().trim() : null;
  if (!resolvedType) {
    if (cleaned.startsWith("+") || /^\d+$/.test(cleaned)) {
      resolvedType = cleaned.replace(/^\+/, "").length <= 6 ? "shortcode" : "numeric";
    } else {
      resolvedType = "alphanumeric";
    }
  }
  if (!["alphanumeric", "numeric", "shortcode"].includes(resolvedType)) {
    throw new HttpError(400, "Sender type must be 'alphanumeric', 'numeric', or 'shortcode'.");
  }
  if (resolvedType === "alphanumeric") {
    if (!ALPHANUMERIC_SENDER_RE.test(cleaned)) {
      throw new HttpError(
        400,
        "Alphanumeric Sender ID must be 3-11 characters using letters, digits, spaces, '-' or '_'."
      );
    }
    if (!/[A-Za-z]/.test(cleaned)) {
      throw new HttpError(400, "Alphanumeric Sender ID must contain at least one letter.");
    }
    return { sender_id: cleaned, type: "alphanumeric" };
  }
  if (!NUMERIC_SENDER_RE.test(cleaned)) {
    throw new HttpError(400, "Numeric/Shortcode Sender ID must be 3-15 digits (optional leading '+').");
  }
  if (resolvedType === "shortcode" && cleaned.replace(/^\+/, "").length > 8) {
    throw new HttpError(400, "Shortcode Sender ID cannot exceed 8 digits.");
  }
  return { sender_id: cleaned, type: resolvedType };
}

function normalizePhone(rawPhone, defaultCountryCode = "+255") {
  if (!rawPhone || !String(rawPhone).trim()) {
    throw new HttpError(400, "Phone number cannot be empty.");
  }
  let cleaned = String(rawPhone).trim().replace(/[\s\-()]+/g, "");
  if (cleaned.startsWith("00")) {
    cleaned = "+" + cleaned.slice(2);
  } else if (cleaned.startsWith("0")) {
    const cc = defaultCountryCode.startsWith("+") ? defaultCountryCode : `+${defaultCountryCode}`;
    cleaned = cc + cleaned.slice(1);
  } else if (!cleaned.startsWith("+")) {
    cleaned = "+" + cleaned;
  }
  if (!E164_RE.test(cleaned)) {
    throw new HttpError(400, `Invalid phone number '${rawPhone}'. Expected E.164 format like +255712345678.`);
  }
  return cleaned;
}

function renderTemplate(template, variables = {}) {
  return String(template).replace(TEMPLATE_VAR_RE, (full, key) => {
    return Object.prototype.hasOwnProperty.call(variables, key) ? String(variables[key]) : full;
  });
}

function renderNestedTemplate(obj, variables) {
  if (typeof obj === "string") {
    let out = obj;
    for (const [k, v] of Object.entries(variables)) {
      out = out.split(`{{${k}}}`).join(String(v));
    }
    return out;
  }
  if (Array.isArray(obj)) {
    return obj.map((item) => renderNestedTemplate(item, variables));
  }
  if (obj && typeof obj === "object") {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = renderNestedTemplate(v, variables);
    }
    return out;
  }
  return obj;
}

function extractJsonPath(data, path) {
  if (!path) return null;
  let current = data;
  for (const part of path.split(".")) {
    if (Array.isArray(current)) {
      const idx = Number.parseInt(part, 10);
      if (Number.isNaN(idx) || idx < 0 || idx >= current.length) return null;
      current = current[idx];
    } else if (current && typeof current === "object" && Object.prototype.hasOwnProperty.call(current, part)) {
      current = current[part];
    } else {
      return null;
    }
  }
  return current;
}

async function ensureSchema(db) {
  if (!db) {
    throw new HttpError(
      500,
      "Cloudflare D1 binding 'DB' is not configured. Bind a D1 database named 'senderid-db' as 'DB'."
    );
  }
  await db.batch(SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)));

  const provCount = await db.prepare("SELECT COUNT(*) AS cnt FROM providers").first();
  if (!provCount || provCount.cnt === 0) {
    const now = utcNow();
    const sandboxCfg = JSON.stringify({
      auto_deliver: false,
      fail_suffix: "0000",
      cost_per_segment: 0.015,
    });
    const genericCfg = JSON.stringify({
      endpoint_url: "https://api.example-sms-gateway.com/v1/messages",
      http_method: "POST",
      auth_type: "bearer",
      auth_username: "",
      auth_secret: "",
      api_key_header: "X-API-Key",
      headers: { "Content-Type": "application/json" },
      content_type: "json",
      payload_template: {
        from: "{{sender_id}}",
        to: "{{to}}",
        text: "{{message}}",
        reference: "{{reference}}",
      },
      response_id_path: "message_id",
      success_status_codes: [200, 201, 202],
      timeout_seconds: 15,
      cost_per_segment: 0.02,
    });
    await db.batch([
      db
        .prepare(
          `INSERT INTO providers (key, name, kind, config_json, is_active, is_default, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, 1, ?, ?)`
        )
        .bind("sandbox", "Sandbox Simulator", "sandbox", sandboxCfg, now, now),
      db
        .prepare(
          `INSERT INTO providers (key, name, kind, config_json, is_active, is_default, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, 0, ?, ?)`
        )
        .bind("generic_http", "Generic HTTP Gateway", "generic_http", genericCfg, now, now),
    ]);
  }

  const senderCount = await db.prepare("SELECT COUNT(*) AS cnt FROM sender_ids").first();
  if (!senderCount || senderCount.cnt === 0) {
    const now = utcNow();
    await db
      .prepare(
        `INSERT INTO sender_ids (sender_id, type, provider_key, status, purpose, sample_message, is_default, created_at, updated_at)
         VALUES (?, 'alphanumeric', 'sandbox', 'approved', ?, ?, 1, ?, ?)`
      )
      .bind(
        "MYBRAND",
        "Transactional alerts and bulk customer notifications",
        "Hello {{name}}, your order #1042 has been dispatched.",
        now,
        now
      )
      .run();
  }

  const contactCount = await db.prepare("SELECT COUNT(*) AS cnt FROM contacts").first();
  if (!contactCount || contactCount.cnt === 0) {
    const now = utcNow();
    const samples = [
      ["Amina Hassan", "+255712000101", "VIP Customers", "vip,retail"],
      ["John Mwangi", "+254712000202", "VIP Customers", "vip"],
      ["Neema Kileo", "+255755000303", "Newsletter", "promo"],
    ];
    await db.batch(
      samples.map(([name, phone, groupName, tags]) =>
        db
          .prepare(
            `INSERT INTO contacts (name, phone, group_name, tags, opted_out, created_at)
             VALUES (?, ?, ?, ?, 0, ?)`
          )
          .bind(name, phone, groupName, tags, now)
      )
    );
  }
}

async function sendViaGateway(providerRow, senderId, recipient, message, reference) {
  const cfg = JSON.parse(providerRow.config_json || "{}");
  if (providerRow.kind === "sandbox") {
    const failSuffix = String(cfg.fail_suffix ?? "0000");
    const autoDeliver = Boolean(cfg.auto_deliver);
    if (failSuffix && recipient.endsWith(failSuffix)) {
      return {
        success: false,
        status: "failed",
        provider_message_id: `sim_fail_${randomHex(6)}`,
        error_message: `Simulated carrier failure (recipient ends with '${failSuffix}')`,
      };
    }
    return {
      success: true,
      status: autoDeliver ? "delivered" : "sent",
      provider_message_id: `sim_${randomHex(8)}`,
      error_message: null,
    };
  }

  const endpointUrl = String(cfg.endpoint_url || "").trim();
  if (!endpointUrl) {
    return {
      success: false,
      status: "failed",
      provider_message_id: null,
      error_message: "Generic HTTP Gateway endpoint_url is not configured.",
    };
  }

  const variables = { sender_id: senderId, to: recipient, message, reference };
  let url = renderNestedTemplate(endpointUrl, variables);
  const method = String(cfg.http_method || "POST").toUpperCase().trim();
  const contentType = String(cfg.content_type || "json").toLowerCase().trim();
  const successCodes = new Set(cfg.success_status_codes || [200, 201, 202]);

  const headers = { ...(cfg.headers || {}) };
  const authType = String(cfg.auth_type || "none").toLowerCase().trim();
  const authUsername = String(cfg.auth_username || "");
  const authSecret = String(cfg.auth_secret || "");
  const apiKeyHeader = String(cfg.api_key_header || "X-API-Key");

  if (authType === "bearer" && authSecret) {
    headers["Authorization"] = `Bearer ${authSecret}`;
  } else if (authType === "basic" && (authUsername || authSecret)) {
    headers["Authorization"] = `Basic ${btoa(`${authUsername}:${authSecret}`)}`;
  } else if (authType === "api_key_header" && authSecret) {
    headers[apiKeyHeader] = authSecret;
  }

  let rawTemplate = cfg.payload_template || {
    from: "{{sender_id}}",
    to: "{{to}}",
    text: "{{message}}",
    reference: "{{reference}}",
  };
  if (typeof rawTemplate === "string") {
    rawTemplate = JSON.parse(rawTemplate);
  }
  const payload = renderNestedTemplate(rawTemplate, variables);

  const fetchOpts = { method, headers };
  if (method === "GET" || contentType === "query") {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(payload)) qs.set(k, String(v));
    url += (url.includes("?") ? "&" : "?") + qs.toString();
  } else if (contentType === "form") {
    delete headers["Content-Type"];
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(payload)) form.set(k, String(v));
    fetchOpts.body = form;
  } else {
    headers["Content-Type"] = headers["Content-Type"] || "application/json";
    fetchOpts.body = JSON.stringify(payload);
  }

  let resp;
  let respText = "";
  try {
    resp = await fetch(url, fetchOpts);
    respText = await resp.text();
  } catch (err) {
    return {
      success: false,
      status: "failed",
      provider_message_id: null,
      error_message: `HTTP request failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let parsedBody;
  try {
    parsedBody = JSON.parse(respText);
  } catch {
    parsedBody = { raw_text: respText };
  }

  if (!successCodes.has(resp.status)) {
    return {
      success: false,
      status: "failed",
      provider_message_id: null,
      error_message: `Gateway returned HTTP ${resp.status}: ${respText.slice(0, 300)}`,
    };
  }

  const idPath = String(cfg.response_id_path || "message_id").trim();
  const extracted = extractJsonPath(parsedBody, idPath);
  return {
    success: true,
    status: "sent",
    provider_message_id: extracted != null ? String(extracted) : `http_${randomHex(6)}`,
    error_message: null,
  };
}

async function resolveSenderAndProvider(db, senderId, providerKey = null, allowUnapprovedInSandbox = false) {
  const cleanedSender = String(senderId || "").trim();
  const senderRow = await db
    .prepare("SELECT * FROM sender_ids WHERE LOWER(sender_id) = LOWER(?)")
    .bind(cleanedSender)
    .first();

  let normalizedSender;
  let resolvedProviderKey = providerKey || null;

  if (!senderRow) {
    if (!allowUnapprovedInSandbox) {
      throw new HttpError(400, `Sender ID '${cleanedSender}' is not registered. Register and approve it first.`);
    }
    normalizedSender = validateSenderId(cleanedSender).sender_id;
    resolvedProviderKey = resolvedProviderKey || "sandbox";
  } else {
    normalizedSender = senderRow.sender_id;
    resolvedProviderKey = resolvedProviderKey || senderRow.provider_key;
    if (senderRow.status !== "approved") {
      if (!(allowUnapprovedInSandbox && resolvedProviderKey === "sandbox")) {
        throw new HttpError(
          400,
          `Sender ID '${normalizedSender}' is currently '${senderRow.status}'. It must be approved before sending.`
        );
      }
    }
  }

  let providerRow;
  if (!resolvedProviderKey) {
    providerRow =
      (await db.prepare("SELECT * FROM providers WHERE is_active = 1 AND is_default = 1 LIMIT 1").first()) ||
      (await db.prepare("SELECT * FROM providers WHERE is_active = 1 LIMIT 1").first());
    if (!providerRow) throw new HttpError(400, "No active SMS gateway provider configured.");
  } else {
    providerRow = await db.prepare("SELECT * FROM providers WHERE key = ?").bind(resolvedProviderKey).first();
    if (!providerRow) throw new HttpError(404, `Provider '${resolvedProviderKey}' not found.`);
    if (!providerRow.is_active) throw new HttpError(400, `Provider '${resolvedProviderKey}' is disabled.`);
  }

  if (allowUnapprovedInSandbox && !senderRow && providerRow.kind !== "sandbox") {
    throw new HttpError(400, "Unregistered Sender IDs can only be used with a Sandbox provider.");
  }

  return { senderId: normalizedSender, provider: providerRow };
}

async function prepareRecipients(db, rawRecipients, defaultCountryCode = "+255") {
  const seen = new Set();
  const prepared = [];
  for (const raw of rawRecipients || []) {
    if (!raw || !String(raw).trim()) continue;
    const phone = normalizePhone(raw, defaultCountryCode);
    if (seen.has(phone)) continue;
    seen.add(phone);
    const contact = await db
      .prepare("SELECT name, phone, group_name, opted_out FROM contacts WHERE phone = ?")
      .bind(phone)
      .first();
    prepared.push({
      phone,
      name: contact ? contact.name : "",
      group_name: contact ? contact.group_name : "",
      opted_out: contact && contact.opted_out ? "1" : "0",
    });
  }
  if (prepared.length === 0) {
    throw new HttpError(400, "No valid recipients provided.");
  }
  return prepared;
}

async function queueMessagesInDb(db, senderId, providerKey, recipients, messageTemplate, campaignId = null) {
  const now = utcNow();
  const messageIds = [];
  let totalSegments = 0;

  for (const rec of recipients) {
    const renderedBody = renderTemplate(messageTemplate, {
      name: rec.name || "Customer",
      phone: rec.phone,
      group: rec.group_name || "",
    });
    const metrics = analyzeSms(renderedBody);
    totalSegments += metrics.segments;
    const isOptedOut = rec.opted_out === "1";

    const res = await db
      .prepare(
        `INSERT INTO messages (
          campaign_id, sender_id, recipient, body, segments, encoding,
          provider_key, status, error_message, cost, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0.0, ?, ?)`
      )
      .bind(
        campaignId,
        senderId,
        rec.phone,
        renderedBody,
        metrics.segments,
        metrics.encoding,
        providerKey,
        isOptedOut ? "failed" : "queued",
        isOptedOut ? "Recipient opted out of SMS messages" : null,
        now,
        now
      )
      .run();
    messageIds.push(res.meta.last_row_id);
  }
  return { messageIds, totalSegments };
}

async function refreshCampaignCounts(db, campaignId) {
  const row = await db
    .prepare(
      `SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status IN ('sent', 'delivered') THEN 1 ELSE 0 END) AS sent_ok,
        SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) AS delivered,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
        SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued
       FROM messages WHERE campaign_id = ?`
    )
    .bind(campaignId)
    .first();

  const total = row?.total || 0;
  const sentOk = row?.sent_ok || 0;
  const delivered = row?.delivered || 0;
  const failed = row?.failed || 0;
  const queued = row?.queued || 0;

  let status = "completed";
  let completedAt = utcNow();
  if (queued > 0) {
    status = "sending";
    completedAt = null;
  } else if (total === 0 || failed === total) {
    status = "failed";
  } else if (failed > 0) {
    status = "partial";
  }

  await db
    .prepare(
      `UPDATE campaigns
       SET sent_count = ?, delivered_count = ?, failed_count = ?, status = ?,
           completed_at = COALESCE(?, completed_at)
       WHERE id = ?`
    )
    .bind(sentOk, delivered, failed, status, completedAt, campaignId)
    .run();
}

async function dispatchMessageBatch(db, messageIds, providerRow, campaignId = null) {
  const cfg = JSON.parse(providerRow.config_json || "{}");
  const costPerSegment = Number(cfg.cost_per_segment ?? 0.015);
  const placeholders = messageIds.map(() => "?").join(",");
  const { results: records } = await db
    .prepare(`SELECT * FROM messages WHERE id IN (${placeholders}) ORDER BY id ASC`)
    .bind(...messageIds)
    .all();

  const updatedRows = [];
  for (const rec of records) {
    if (rec.status === "failed") {
      updatedRows.push(rec);
      continue;
    }
    const result = await sendViaGateway(
      providerRow,
      rec.sender_id,
      rec.recipient,
      rec.body,
      `msg_${rec.id}`
    );
    const now = utcNow();
    const cost = result.success ? Number((rec.segments * costPerSegment).toFixed(4)) : 0.0;
    await db
      .prepare(
        `UPDATE messages
         SET status = ?, provider_message_id = ?, error_message = ?, cost = ?, updated_at = ?
         WHERE id = ?`
      )
      .bind(result.status, result.provider_message_id, result.error_message, cost, now, rec.id)
      .run();
    const updated = await db.prepare("SELECT * FROM messages WHERE id = ?").bind(rec.id).first();
    updatedRows.push(updated);
  }

  if (campaignId !== null) {
    await refreshCampaignCounts(db, campaignId);
  }
  return updatedRows;
}

function normalizeDlrStatus(rawStatus) {
  const val = String(rawStatus || "").trim().toLowerCase();
  if (["delivered", "delivrd", "success", "completed", "ok", "1"].includes(val)) return "delivered";
  if (["failed", "undelivered", "rejected", "expired", "error", "bounced", "0"].includes(val)) return "failed";
  return "sent";
}

function parseDlrPayload(payload) {
  let items = [];
  if (Array.isArray(payload)) {
    items = payload.filter((x) => x && typeof x === "object");
  } else if (payload && typeof payload === "object") {
    if (Array.isArray(payload.events)) items = payload.events;
    else if (Array.isArray(payload.results)) items = payload.results;
    else items = [payload];
  }
  const updates = [];
  for (const item of items) {
    const msgId =
      item.provider_message_id ||
      item.message_id ||
      item.messageId ||
      item.MessageSid ||
      item.sid ||
      item.id;
    const rawStatus =
      item.status || item.delivery_status || item.MessageStatus || item.state || "";
    if (!msgId || !rawStatus) continue;
    const err = item.error || item.error_message || item.ErrorMessage || null;
    updates.push({
      provider_message_id: String(msgId),
      status: normalizeDlrStatus(rawStatus),
      error_message: err ? String(err) : null,
    });
  }
  return updates;
}

async function applyDlrWebhook(db, providerKey, payload) {
  const updates = parseDlrPayload(payload);
  const now = utcNow();
  let matched = 0;
  const touchedCampaigns = new Set();

  for (const upd of updates) {
    const msgRow = await db
      .prepare("SELECT id, campaign_id FROM messages WHERE provider_message_id = ?")
      .bind(upd.provider_message_id)
      .first();
    if (msgRow) {
      await db
        .prepare(
          `UPDATE messages
           SET status = ?, error_message = COALESCE(?, error_message), updated_at = ?
           WHERE id = ?`
        )
        .bind(upd.status, upd.error_message, now, msgRow.id)
        .run();
      matched += 1;
      if (msgRow.campaign_id != null) touchedCampaigns.add(msgRow.campaign_id);
    }
  }

  for (const cid of touchedCampaigns) {
    await refreshCampaignCounts(db, cid);
  }

  await db
    .prepare(
      `INSERT INTO webhook_logs (provider_key, event_type, payload_json, processed, created_at)
       VALUES (?, 'dlr', ?, ?, ?)`
    )
    .bind(providerKey, JSON.stringify(payload), matched > 0 ? 1 : 0, now)
    .run();

  return { received: updates.length, matched };
}

function parseCsvLine(line) {
  const cols = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      cols.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cols.push(cur.trim());
  return cols;
}

async function importCsvLines(db, text, defaultGroup = "Imported", defaultCountryCode = "+255") {
  const lines = String(text || "").trim().split(/\r?\n/);
  let added = 0;
  let skipped = 0;
  const errors = [];
  const now = utcNow();

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx].trim();
    if (!line) continue;
    const cols = parseCsvLine(line);
    if (cols.length === 0 || cols.every((c) => !c)) continue;
    if (idx === 0 && /phone|mobile/i.test(cols.join(","))) continue;

    let name = "";
    let rawPhone = "";
    let groupName = defaultGroup;
    let tags = "";

    if (cols.length === 1) {
      rawPhone = cols[0];
    } else {
      const firstIsNum = /^\+?\d+$/.test(cols[0]);
      const secondIsNum = /^\+?\d+$/.test(cols[1]);
      if (firstIsNum && !secondIsNum) {
        rawPhone = cols[0];
        name = cols[1];
      } else {
        name = cols[0];
        rawPhone = cols[1];
      }
      if (cols[2]) groupName = cols[2];
      if (cols[3]) tags = cols[3];
    }

    let phone;
    try {
      phone = normalizePhone(rawPhone, defaultCountryCode);
    } catch (err) {
      errors.push(`Row ${idx + 1}: ${err.detail || err.message}`);
      continue;
    }

    const existing = await db.prepare("SELECT id FROM contacts WHERE phone = ?").bind(phone).first();
    if (existing) {
      skipped += 1;
      continue;
    }

    await db
      .prepare(
        `INSERT INTO contacts (name, phone, group_name, tags, opted_out, created_at)
         VALUES (?, ?, ?, ?, 0, ?)`
      )
      .bind(name, phone, groupName, tags, now)
      .run();
    added += 1;
  }

  return { added, skipped_duplicates: skipped, errors: errors.slice(0, 20) };
}

async function verifyExternalApiKey(request, db) {
  const rawKey = request.headers.get("X-API-Key");
  if (!rawKey) throw new HttpError(401, "Missing X-API-Key header.");
  const keyHash = await sha256Hex(rawKey.trim());
  const row = await db
    .prepare("SELECT * FROM api_keys WHERE key_hash = ? AND is_active = 1")
    .bind(keyHash)
    .first();
  if (!row) throw new HttpError(401, "Invalid or revoked API key.");
  await db.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").bind(utcNow(), row.id).run();
  return row;
}

async function readJsonBody(request) {
  try {
    return await request.json();
  } catch {
    throw new HttpError(400, "Invalid JSON request body.");
  }
}

async function handleApi(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (method === "GET" && path === "/api/health") {
    return jsonResponse({ status: "ok", runtime: "cloudflare-workers", timestamp: utcNow() });
  }

  if (method === "GET" && path === "/openapi.json") {
    return jsonResponse({
      openapi: "3.0.3",
      info: {
        title: "PulseSMS — Bulk SMS & Sender ID Platform",
        version: "1.0.0",
        description: "Cloudflare Workers + D1 API for Sender IDs, Bulk SMS, Gateways, and DLR Webhooks.",
      },
      paths: {
        "/api/v1/send": { post: { summary: "Send SMS using X-API-Key" } },
        "/api/v1/bulk": { post: { summary: "Launch Bulk SMS campaign using X-API-Key" } },
        "/api/sender-ids": { get: { summary: "List Sender IDs" }, post: { summary: "Register Sender ID" } },
        "/api/contacts": { get: { summary: "List Contacts" }, post: { summary: "Create Contact" } },
        "/api/webhooks/dlr/{provider_key}": { post: { summary: "Receive DLR Webhook" } },
      },
    });
  }

  if (method === "GET" && path === "/docs") {
    const html = `<!DOCTYPE html>
<html>
<head>
  <title>PulseSMS API Docs</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" />
</head>
<body>
  <div id="swagger-ui"></div>
  <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
  <script>SwaggerUIBundle({ url: "/openapi.json", dom_id: "#swagger-ui" });</script>
</body>
</html>`;
    return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }

  const db = env.DB;
  await ensureSchema(db);

  // Stats
  if (method === "GET" && path === "/api/stats") {
    const msgStats = await db
      .prepare(
        `SELECT
          COUNT(*) AS total_messages,
          SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent_count,
          SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) AS delivered_count,
          SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_count,
          SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued_count,
          COALESCE(SUM(segments), 0) AS total_segments,
          COALESCE(SUM(cost), 0.0) AS total_cost
         FROM messages`
      )
      .first();
    const senderStats = await db
      .prepare(
        `SELECT
          COUNT(*) AS total_sender_ids,
          SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved_sender_ids
         FROM sender_ids`
      )
      .first();
    const contactStats = await db
      .prepare(
        `SELECT
          COUNT(*) AS total_contacts,
          SUM(CASE WHEN opted_out = 0 THEN 1 ELSE 0 END) AS active_contacts
         FROM contacts`
      )
      .first();
    const campCount = await db.prepare("SELECT COUNT(*) AS cnt FROM campaigns").first();

    const delivered = msgStats?.delivered_count || 0;
    const sent = msgStats?.sent_count || 0;
    const accepted = delivered + sent;
    return jsonResponse({
      total_messages: msgStats?.total_messages || 0,
      sent_count: sent,
      delivered_count: delivered,
      failed_count: msgStats?.failed_count || 0,
      queued_count: msgStats?.queued_count || 0,
      total_segments: msgStats?.total_segments || 0,
      total_cost: Number(Number(msgStats?.total_cost || 0).toFixed(4)),
      delivery_rate_pct: accepted > 0 ? Number(((delivered / accepted) * 100).toFixed(1)) : 0.0,
      total_sender_ids: senderStats?.total_sender_ids || 0,
      approved_sender_ids: senderStats?.approved_sender_ids || 0,
      total_contacts: contactStats?.total_contacts || 0,
      active_contacts: contactStats?.active_contacts || 0,
      total_campaigns: campCount?.cnt || 0,
    });
  }

  // Sender IDs
  if (method === "GET" && path === "/api/sender-ids") {
    const { results } = await db
      .prepare("SELECT * FROM sender_ids ORDER BY is_default DESC, created_at DESC")
      .all();
    return jsonResponse(results);
  }

  if (method === "POST" && path === "/api/sender-ids") {
    const body = await readJsonBody(request);
    const { sender_id, type } = validateSenderId(body.sender_id, body.type || null);
    const providerKey = String(body.provider_key || "sandbox");
    const prov = await db.prepare("SELECT key FROM providers WHERE key = ?").bind(providerKey).first();
    if (!prov) throw new HttpError(404, `Provider '${providerKey}' not found.`);

    const existing = await db
      .prepare("SELECT id FROM sender_ids WHERE LOWER(sender_id) = LOWER(?)")
      .bind(sender_id)
      .first();
    if (existing) throw new HttpError(409, `Sender ID '${sender_id}' already exists.`);

    const now = utcNow();
    const status = body.auto_approve ? "approved" : "pending";
    const res = await db
      .prepare(
        `INSERT INTO sender_ids (sender_id, type, provider_key, status, purpose, sample_message, is_default, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`
      )
      .bind(
        sender_id,
        type,
        providerKey,
        status,
        String(body.purpose || "").trim(),
        String(body.sample_message || "").trim(),
        now,
        now
      )
      .run();
    const row = await db.prepare("SELECT * FROM sender_ids WHERE id = ?").bind(res.meta.last_row_id).first();
    return jsonResponse(row, 201);
  }

  const senderStatusMatch = path.match(/^\/api\/sender-ids\/(\d+)\/status$/);
  if (method === "PATCH" && senderStatusMatch) {
    const pk = Number(senderStatusMatch[1]);
    const body = await readJsonBody(request);
    const newStatus = String(body.status || "").toLowerCase().trim();
    if (!["pending", "approved", "rejected"].includes(newStatus)) {
      throw new HttpError(400, "Status must be pending, approved, or rejected.");
    }
    const row = await db.prepare("SELECT * FROM sender_ids WHERE id = ?").bind(pk).first();
    if (!row) throw new HttpError(404, "Sender ID not found.");

    if (body.is_default) {
      if (newStatus !== "approved") throw new HttpError(400, "Only approved Sender IDs can be set as default.");
      await db.prepare("UPDATE sender_ids SET is_default = 0").run();
    }
    const isDefault = body.is_default ? 1 : newStatus !== "approved" ? 0 : row.is_default;
    await db
      .prepare("UPDATE sender_ids SET status = ?, is_default = ?, updated_at = ? WHERE id = ?")
      .bind(newStatus, isDefault, utcNow(), pk)
      .run();
    const updated = await db.prepare("SELECT * FROM sender_ids WHERE id = ?").bind(pk).first();
    return jsonResponse(updated);
  }

  const senderIdMatch = path.match(/^\/api\/sender-ids\/(\d+)$/);
  if (method === "DELETE" && senderIdMatch) {
    const pk = Number(senderIdMatch[1]);
    const res = await db.prepare("DELETE FROM sender_ids WHERE id = ?").bind(pk).run();
    if (!res.meta.changes) throw new HttpError(404, "Sender ID not found.");
    return jsonResponse({ deleted: true, id: pk });
  }

  // Contacts
  if (method === "GET" && path === "/api/contacts") {
    const group = url.searchParams.get("group");
    const search = url.searchParams.get("search");
    let query = "SELECT * FROM contacts WHERE 1=1";
    const params = [];
    if (group && group !== "ALL") {
      query += " AND group_name = ?";
      params.push(group);
    }
    if (search) {
      query += " AND (name LIKE ? OR phone LIKE ? OR tags LIKE ?)";
      const like = `%${search.trim()}%`;
      params.push(like, like, like);
    }
    query += " ORDER BY id DESC";
    const { results: contacts } = await db.prepare(query).bind(...params).all();
    const { results: groupRows } = await db
      .prepare("SELECT DISTINCT group_name FROM contacts ORDER BY group_name")
      .all();
    return jsonResponse({ contacts, groups: groupRows.map((g) => g.group_name) });
  }

  if (method === "POST" && path === "/api/contacts") {
    const body = await readJsonBody(request);
    const phone = normalizePhone(body.phone);
    const existing = await db.prepare("SELECT id FROM contacts WHERE phone = ?").bind(phone).first();
    if (existing) throw new HttpError(409, `Contact with phone '${phone}' already exists.`);
    const res = await db
      .prepare(
        `INSERT INTO contacts (name, phone, group_name, tags, opted_out, created_at)
         VALUES (?, ?, ?, ?, 0, ?)`
      )
      .bind(
        String(body.name || "").trim(),
        phone,
        String(body.group_name || "General").trim() || "General",
        String(body.tags || "").trim(),
        utcNow()
      )
      .run();
    const row = await db.prepare("SELECT * FROM contacts WHERE id = ?").bind(res.meta.last_row_id).first();
    return jsonResponse(row, 201);
  }

  const contactMatch = path.match(/^\/api\/contacts\/(\d+)$/);
  if (method === "PATCH" && contactMatch) {
    const cid = Number(contactMatch[1]);
    const body = await readJsonBody(request);
    const row = await db.prepare("SELECT * FROM contacts WHERE id = ?").bind(cid).first();
    if (!row) throw new HttpError(404, "Contact not found.");
    const name = body.name != null ? String(body.name).trim() : row.name;
    const groupName = body.group_name != null ? String(body.group_name).trim() : row.group_name;
    const tags = body.tags != null ? String(body.tags).trim() : row.tags;
    const optedOut = body.opted_out != null ? (body.opted_out ? 1 : 0) : row.opted_out;
    await db
      .prepare("UPDATE contacts SET name = ?, group_name = ?, tags = ?, opted_out = ? WHERE id = ?")
      .bind(name, groupName, tags, optedOut, cid)
      .run();
    const updated = await db.prepare("SELECT * FROM contacts WHERE id = ?").bind(cid).first();
    return jsonResponse(updated);
  }

  if (method === "DELETE" && contactMatch) {
    const cid = Number(contactMatch[1]);
    const res = await db.prepare("DELETE FROM contacts WHERE id = ?").bind(cid).run();
    if (!res.meta.changes) throw new HttpError(404, "Contact not found.");
    return jsonResponse({ deleted: true, id: cid });
  }

  if (method === "POST" && path === "/api/contacts/import") {
    const body = await readJsonBody(request);
    return jsonResponse(
      await importCsvLines(
        db,
        body.csv_text,
        body.default_group || "Imported",
        body.default_country_code || "+255"
      )
    );
  }

  if (method === "POST" && path === "/api/contacts/import-file") {
    const formData = await request.formData();
    const file = formData.get("file");
    if (!file || typeof file.text !== "function") throw new HttpError(400, "Missing CSV file.");
    const text = await file.text();
    const defaultGroup = String(formData.get("default_group") || "Imported");
    const defaultCc = String(formData.get("default_country_code") || "+255");
    return jsonResponse(await importCsvLines(db, text, defaultGroup, defaultCc));
  }

  // SMS Preview & Send
  if (method === "POST" && path === "/api/sms/preview") {
    const body = await readJsonBody(request);
    const rendered = renderTemplate(body.message || "", {
      name: body.sample_name || "Customer",
      phone: body.sample_phone || "+255712345678",
      group: "VIP",
    });
    const metrics = analyzeSms(rendered);
    return jsonResponse({ rendered_message: rendered, ...metrics });
  }

  const executeSmsSend = async (body) => {
    if (!body.sender_id || !Array.isArray(body.recipients) || body.recipients.length === 0 || !body.message) {
      throw new HttpError(400, "sender_id, recipients (non-empty array), and message are required.");
    }
    const { senderId, provider } = await resolveSenderAndProvider(
      db,
      body.sender_id,
      body.provider_key || null,
      Boolean(body.allow_unapproved_in_sandbox)
    );
    const recipients = await prepareRecipients(db, body.recipients, body.default_country_code || "+255");
    const { messageIds, totalSegments } = await queueMessagesInDb(
      db,
      senderId,
      provider.key,
      recipients,
      body.message,
      null
    );
    const dispatched = await dispatchMessageBatch(db, messageIds, provider, null);
    const sentOk = dispatched.filter((m) => m.status === "sent" || m.status === "delivered").length;
    const failed = dispatched.filter((m) => m.status === "failed").length;
    return {
      sender_id: senderId,
      provider_key: provider.key,
      total_recipients: dispatched.length,
      total_segments: totalSegments,
      sent_count: sentOk,
      failed_count: failed,
      messages: dispatched,
    };
  };

  if (method === "POST" && path === "/api/sms/send") {
    const body = await readJsonBody(request);
    return jsonResponse(await executeSmsSend(body));
  }

  // Campaigns
  if (method === "GET" && path === "/api/campaigns") {
    const { results } = await db.prepare("SELECT * FROM campaigns ORDER BY id DESC LIMIT 100").all();
    return jsonResponse(results);
  }

  const campaignMatch = path.match(/^\/api\/campaigns\/(\d+)$/);
  if (method === "GET" && campaignMatch) {
    const cid = Number(campaignMatch[1]);
    const campaign = await db.prepare("SELECT * FROM campaigns WHERE id = ?").bind(cid).first();
    if (!campaign) throw new HttpError(404, "Campaign not found.");
    const { results: messages } = await db
      .prepare("SELECT * FROM messages WHERE campaign_id = ? ORDER BY id ASC")
      .bind(cid)
      .all();
    return jsonResponse({ campaign, messages });
  }

  const launchCampaign = async (body) => {
    if (!body.name || !body.sender_id || !body.message_template) {
      throw new HttpError(400, "name, sender_id, and message_template are required.");
    }
    const { senderId, provider } = await resolveSenderAndProvider(db, body.sender_id, body.provider_key || null, false);
    const recipientsMap = new Map();

    if (body.group_name) {
      let rows;
      if (body.group_name === "ALL") {
        rows = (await db.prepare("SELECT name, phone, group_name, opted_out FROM contacts").all()).results;
      } else {
        rows = (
          await db
            .prepare("SELECT name, phone, group_name, opted_out FROM contacts WHERE group_name = ?")
            .bind(body.group_name)
            .all()
        ).results;
      }
      for (const r of rows) {
        recipientsMap.set(r.phone, {
          phone: r.phone,
          name: r.name,
          group_name: r.group_name,
          opted_out: r.opted_out ? "1" : "0",
        });
      }
    }

    if (Array.isArray(body.recipients) && body.recipients.length > 0) {
      const adhoc = await prepareRecipients(db, body.recipients, body.default_country_code || "+255");
      for (const item of adhoc) {
        if (!recipientsMap.has(item.phone)) recipientsMap.set(item.phone, item);
      }
    }

    const recipients = Array.from(recipientsMap.values());
    if (recipients.length === 0) {
      throw new HttpError(400, "Campaign must target at least one contact group member or recipient phone number.");
    }

    const res = await db
      .prepare(
        `INSERT INTO campaigns (
          name, sender_id, message_template, group_name, provider_key,
          status, total_recipients, created_at
        ) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)`
      )
      .bind(
        String(body.name).trim(),
        senderId,
        body.message_template,
        body.group_name || "Custom List",
        provider.key,
        recipients.length,
        utcNow()
      )
      .run();
    const campaignId = res.meta.last_row_id;

    const { messageIds, totalSegments } = await queueMessagesInDb(
      db,
      senderId,
      provider.key,
      recipients,
      body.message_template,
      campaignId
    );
    await db
      .prepare("UPDATE campaigns SET estimated_segments = ?, status = 'sending' WHERE id = ?")
      .bind(totalSegments, campaignId)
      .run();
    await refreshCampaignCounts(db, campaignId);

    ctx.waitUntil(dispatchMessageBatch(db, messageIds, provider, campaignId));
    return await db.prepare("SELECT * FROM campaigns WHERE id = ?").bind(campaignId).first();
  };

  if (method === "POST" && path === "/api/campaigns") {
    const body = await readJsonBody(request);
    return jsonResponse(await launchCampaign(body), 201);
  }

  // Messages & DLR
  if (method === "GET" && path === "/api/messages") {
    const status = url.searchParams.get("status");
    const senderId = url.searchParams.get("sender_id");
    const campaignId = url.searchParams.get("campaign_id");
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 100), 1), 500);

    let query = "SELECT * FROM messages WHERE 1=1";
    const params = [];
    if (status && status !== "ALL") {
      query += " AND status = ?";
      params.push(status);
    }
    if (senderId) {
      query += " AND sender_id = ?";
      params.push(senderId);
    }
    if (campaignId) {
      query += " AND campaign_id = ?";
      params.push(Number(campaignId));
    }
    query += " ORDER BY id DESC LIMIT ?";
    params.push(limit);

    const { results } = await db.prepare(query).bind(...params).all();
    return jsonResponse(results);
  }

  const simDlrMatch = path.match(/^\/api\/messages\/(\d+)\/simulate-dlr$/);
  if (method === "POST" && simDlrMatch) {
    const msgId = Number(simDlrMatch[1]);
    const body = await readJsonBody(request);
    if (!["delivered", "failed"].includes(body.status)) {
      throw new HttpError(400, "Simulated DLR status must be 'delivered' or 'failed'.");
    }
    const msg = await db.prepare("SELECT * FROM messages WHERE id = ?").bind(msgId).first();
    if (!msg) throw new HttpError(404, "Message not found.");
    if (!msg.provider_message_id) throw new HttpError(400, "Message has no provider_message_id yet.");

    const result = await applyDlrWebhook(db, msg.provider_key, {
      provider_message_id: msg.provider_message_id,
      status: body.status,
      error_message: body.error_message || null,
      simulated: true,
    });
    return jsonResponse({ updated: result.matched > 0, ...result });
  }

  const dlrWebhookMatch = path.match(/^\/api\/webhooks\/dlr\/([A-Za-z0-9_-]+)$/);
  if (method === "POST" && dlrWebhookMatch) {
    const providerKey = dlrWebhookMatch[1];
    const ct = (request.headers.get("content-type") || "").toLowerCase();
    let payload;
    if (ct.includes("application/x-www-form-urlencoded") || ct.includes("multipart/form-data")) {
      const form = await request.formData();
      payload = Object.fromEntries(form.entries());
    } else {
      payload = await readJsonBody(request);
    }
    return jsonResponse(await applyDlrWebhook(db, providerKey, payload));
  }

  if (method === "GET" && path === "/api/webhooks/logs") {
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 50), 1), 200);
    const { results } = await db
      .prepare("SELECT * FROM webhook_logs ORDER BY id DESC LIMIT ?")
      .bind(limit)
      .all();
    return jsonResponse(results);
  }

  // Gateways / Providers
  if (method === "GET" && path === "/api/providers/presets") {
    return jsonResponse(GATEWAY_PRESETS);
  }

  if (method === "GET" && path === "/api/providers") {
    const { results } = await db.prepare("SELECT * FROM providers ORDER BY is_default DESC, key ASC").all();
    return jsonResponse(
      results.map((r) => {
        const item = { ...r, config: JSON.parse(r.config_json || "{}") };
        delete item.config_json;
        return item;
      })
    );
  }

  const providerMatch = path.match(/^\/api\/providers\/([A-Za-z0-9_-]+)$/);
  if (method === "PUT" && providerMatch) {
    const key = providerMatch[1].trim().toLowerCase();
    const body = await readJsonBody(request);
    if (!["sandbox", "generic_http"].includes(body.kind)) {
      throw new HttpError(400, "Provider kind must be 'sandbox' or 'generic_http'.");
    }
    const now = utcNow();
    const cfgStr = JSON.stringify(body.config || {});
    if (body.is_default) {
      await db.prepare("UPDATE providers SET is_default = 0").run();
    }
    const existing = await db.prepare("SELECT key FROM providers WHERE key = ?").bind(key).first();
    if (existing) {
      await db
        .prepare(
          `UPDATE providers
           SET name = ?, kind = ?, config_json = ?, is_active = ?, is_default = ?, updated_at = ?
           WHERE key = ?`
        )
        .bind(
          String(body.name || key).trim(),
          body.kind,
          cfgStr,
          body.is_active ? 1 : 0,
          body.is_default ? 1 : 0,
          now,
          key
        )
        .run();
    } else {
      await db
        .prepare(
          `INSERT INTO providers (key, name, kind, config_json, is_active, is_default, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          key,
          String(body.name || key).trim(),
          body.kind,
          cfgStr,
          body.is_active ? 1 : 0,
          body.is_default ? 1 : 0,
          now,
          now
        )
        .run();
    }
    const row = await db.prepare("SELECT * FROM providers WHERE key = ?").bind(key).first();
    const out = { ...row, config: JSON.parse(row.config_json || "{}") };
    delete out.config_json;
    return jsonResponse(out);
  }

  const providerTestMatch = path.match(/^\/api\/providers\/([A-Za-z0-9_-]+)\/test$/);
  if (method === "POST" && providerTestMatch) {
    const key = providerTestMatch[1];
    const row = await db.prepare("SELECT * FROM providers WHERE key = ?").bind(key).first();
    if (!row) throw new HttpError(404, `Provider '${key}' not found.`);
    if (row.kind === "sandbox") {
      return jsonResponse({
        ok: true,
        provider: row.key,
        kind: "sandbox",
        detail: "Sandbox Simulator is active and ready for local testing.",
      });
    }
    const cfg = JSON.parse(row.config_json || "{}");
    const endpointUrl = String(cfg.endpoint_url || "").trim();
    if (!endpointUrl) {
      return jsonResponse({ ok: false, provider: row.key, kind: "generic_http", detail: "Missing endpoint_url configuration." });
    }
    const isExample = endpointUrl.includes("example-sms-gateway.com");
    return jsonResponse({
      ok: !isExample,
      provider: row.key,
      kind: "generic_http",
      detail: isExample
        ? "Replace the placeholder example-sms-gateway.com URL with your SMS provider endpoint."
        : `Configured for ${cfg.http_method || "POST"} ${endpointUrl}`,
    });
  }

  // API Keys
  if (method === "GET" && path === "/api/keys") {
    const { results } = await db
      .prepare("SELECT id, name, key_prefix, is_active, created_at, last_used_at FROM api_keys ORDER BY id DESC")
      .all();
    return jsonResponse(results);
  }

  if (method === "POST" && path === "/api/keys") {
    const body = await readJsonBody(request);
    const name = String(body.name || "").trim();
    if (!name) throw new HttpError(400, "API key name is required.");
    const rawKey = `bsms_live_${randomToken(24)}`;
    const prefix = rawKey.slice(0, 16);
    const keyHash = await sha256Hex(rawKey);
    const now = utcNow();
    const res = await db
      .prepare("INSERT INTO api_keys (name, key_prefix, key_hash, is_active, created_at) VALUES (?, ?, ?, 1, ?)")
      .bind(name, prefix, keyHash, now)
      .run();
    return jsonResponse(
      { id: res.meta.last_row_id, name, key_prefix: prefix, api_key: rawKey, created_at: now },
      201
    );
  }

  const keyMatch = path.match(/^\/api\/keys\/(\d+)$/);
  if (method === "DELETE" && keyMatch) {
    const kid = Number(keyMatch[1]);
    const res = await db.prepare("UPDATE api_keys SET is_active = 0 WHERE id = ?").bind(kid).run();
    if (!res.meta.changes) throw new HttpError(404, "API key not found.");
    return jsonResponse({ revoked: true, id: kid });
  }

  // External Integration API (/api/v1/*)
  if (method === "POST" && path === "/api/v1/send") {
    await verifyExternalApiKey(request, db);
    const body = await readJsonBody(request);
    return jsonResponse(await executeSmsSend(body));
  }

  if (method === "POST" && path === "/api/v1/bulk") {
    await verifyExternalApiKey(request, db);
    const body = await readJsonBody(request);
    return jsonResponse(await launchCampaign(body), 201);
  }

  const v1MsgMatch = path.match(/^\/api\/v1\/messages\/(\d+)$/);
  if (method === "GET" && v1MsgMatch) {
    await verifyExternalApiKey(request, db);
    const mid = Number(v1MsgMatch[1]);
    const row = await db.prepare("SELECT * FROM messages WHERE id = ?").bind(mid).first();
    if (!row) throw new HttpError(404, "Message not found.");
    return jsonResponse(row);
  }

  throw new HttpError(404, "API endpoint not found.");
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const isApiRoute =
      url.pathname.startsWith("/api/") ||
      url.pathname === "/docs" ||
      url.pathname === "/openapi.json";

    if (isApiRoute) {
      try {
        return await handleApi(request, env, ctx);
      } catch (err) {
        if (err instanceof HttpError) {
          console.log(
            JSON.stringify({
              level: "warn",
              method: request.method,
              path: url.pathname,
              status: err.status,
              detail: err.detail,
            })
          );
          return jsonResponse({ detail: err.detail }, err.status);
        }
        console.error(
          JSON.stringify({
            level: "error",
            method: request.method,
            path: url.pathname,
            error: err instanceof Error ? err.message : String(err),
          })
        );
        return jsonResponse(
          { detail: err instanceof Error ? err.message : "Internal server error" },
          500
        );
      }
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response("Static assets binding is not configured.", { status: 404 });
  },
};
