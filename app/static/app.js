const state = {
  senderIds: [],
  providers: [],
  presets: {},
  contacts: [],
  groups: [],
  campaigns: [],
  messages: [],
  apiKeys: [],
  activeSnippet: "curl",
};

const VIEW_META = {
  overview: ["Overview", "Monitor Sender IDs, bulk campaigns, and SMS delivery status."],
  send: ["Send & Campaigns", "Dispatch quick messages or launch personalized bulk SMS campaigns."],
  senders: ["Sender IDs", "Register alphanumeric, shortcode, or numeric Sender IDs and manage approvals."],
  contacts: ["Contacts & Groups", "Manage subscriber lists, CSV imports, and opt-out compliance."],
  logs: ["Delivery Logs & DLR", "Inspect message delivery statuses and test DLR webhook callbacks."],
  gateways: ["Gateways & API", "Configure HTTP SMS gateway adapters, API keys, and integration code."],
};

function esc(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function toast(msg, type = "success") {
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = msg;
  document.getElementById("toast-container").appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

async function api(path, options = {}) {
  const res = await fetch(path, options);
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const detail = data?.detail || `HTTP ${res.status}`;
    throw new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
  }
  return data;
}

function switchView(viewName) {
  document.querySelectorAll(".nav-item").forEach((b) => {
    b.classList.toggle("active", b.dataset.view === viewName);
  });
  document.querySelectorAll(".view").forEach((v) => {
    v.classList.toggle("active", v.id === `view-${viewName}`);
  });
  const [title, sub] = VIEW_META[viewName] || ["Dashboard", ""];
  document.getElementById("page-title").textContent = title;
  document.getElementById("page-subtitle").textContent = sub;
}

document.querySelectorAll(".nav-item").forEach((btn) => {
  btn.addEventListener("click", () => switchView(btn.dataset.view));
});
document.querySelectorAll("[data-jump]").forEach((btn) => {
  btn.addEventListener("click", () => switchView(btn.dataset.jump));
});

async function updateSmsPreview(text, meterEl, previewEl = null) {
  if (!text) {
    meterEl.textContent = "GSM-7 · 0 chars · 0 segments";
    if (previewEl) previewEl.textContent = "Type a message to preview...";
    return;
  }
  try {
    const data = await api("/api/sms/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: text, sample_name: "Amina", sample_phone: "+255712000101" }),
    });
    meterEl.textContent = `${data.encoding} · ${data.characters} chars · ${data.segments} segment(s) (${data.remaining_in_segment} left in segment)`;
    if (previewEl) previewEl.textContent = data.rendered_message;
  } catch {
    // Ignore transient preview errors
  }
}

function renderSelectors() {
  const approvedSenders = state.senderIds.filter((s) => s.status === "approved");
  const senderOpts = approvedSenders.length
    ? approvedSenders
        .map(
          (s) =>
            `<option value="${esc(s.sender_id)}" ${s.is_default ? "selected" : ""}>${esc(s.sender_id)} (${esc(s.type)} · ${esc(s.provider_key)})</option>`
        )
        .join("")
    : `<option value="">No approved Sender IDs</option>`;

  document.getElementById("quick-sender-select").innerHTML = senderOpts;
  document.getElementById("campaign-sender-select").innerHTML = senderOpts;

  const provOpts = state.providers
    .filter((p) => p.is_active)
    .map((p) => `<option value="${esc(p.key)}">${esc(p.name)} (${esc(p.key)})</option>`)
    .join("");

  document.getElementById("quick-provider-select").innerHTML =
    `<option value="">Use Sender ID's gateway</option>` + provOpts;
  document.getElementById("campaign-provider-select").innerHTML =
    `<option value="">Use Sender ID's gateway</option>` + provOpts;
  document.getElementById("sender-provider-select").innerHTML = provOpts;

  const defaultProv = state.providers.find((p) => p.is_default) || state.providers[0];
  document.getElementById("default-provider-pill").textContent = defaultProv
    ? `Default: ${defaultProv.name}`
    : "No active gateway";

  const groupFilter = document.getElementById("contacts-group-filter");
  const prevFilter = groupFilter.value;
  groupFilter.innerHTML =
    `<option value="ALL">All Groups</option>` +
    state.groups.map((g) => `<option value="${esc(g)}">${esc(g)}</option>`).join("");
  if (prevFilter) groupFilter.value = prevFilter;

  const campGroup = document.getElementById("campaign-group-select");
  const prevCampGroup = campGroup.value;
  campGroup.innerHTML =
    `<option value="">None (use custom list below)</option><option value="ALL">ALL Active Contacts</option>` +
    state.groups.map((g) => `<option value="${esc(g)}">Group: ${esc(g)}</option>`).join("");
  if (prevCampGroup) campGroup.value = prevCampGroup;
}

async function loadStats() {
  const s = await api("/api/stats");
  document.getElementById("kpi-total-messages").textContent = s.total_messages;
  document.getElementById("kpi-segments").textContent = s.total_segments;
  document.getElementById("kpi-delivery-rate").textContent = `${s.delivery_rate_pct}%`;
  document.getElementById("kpi-delivered").textContent = s.delivered_count;
  document.getElementById("kpi-failed").textContent = s.failed_count;
  document.getElementById("kpi-sender-ids").textContent = s.approved_sender_ids;
  document.getElementById("kpi-total-senders").textContent = s.total_sender_ids;
  document.getElementById("kpi-contacts").textContent = s.active_contacts;
  document.getElementById("kpi-campaigns").textContent = s.total_campaigns;
}

async function loadSenderIds() {
  state.senderIds = await api("/api/sender-ids");
  const tbody = document.getElementById("senders-table-body");
  tbody.innerHTML = state.senderIds
    .map(
      (s) => `
      <tr>
        <td><strong>${esc(s.sender_id)}</strong> ${s.is_default ? '<span class="badge badge-info">Default</span>' : ""}</td>
        <td>${esc(s.type)}</td>
        <td><code>${esc(s.provider_key)}</code></td>
        <td><span class="badge badge-${esc(s.status)}">${esc(s.status)}</span></td>
        <td>
          <div class="action-group">
            ${s.status !== "approved" ? `<button class="btn btn-sm btn-success" onclick="setSenderStatus(${s.id}, 'approved', false)">Approve</button>` : ""}
            ${s.status === "approved" && !s.is_default ? `<button class="btn btn-sm btn-secondary" onclick="setSenderStatus(${s.id}, 'approved', true)">Set Default</button>` : ""}
            ${s.status !== "rejected" ? `<button class="btn btn-sm btn-danger" onclick="setSenderStatus(${s.id}, 'rejected', false)">Reject</button>` : ""}
            <button class="btn btn-sm btn-secondary" onclick="deleteSender(${s.id})">Delete</button>
          </div>
        </td>
      </tr>`
    )
    .join("");
}

window.setSenderStatus = async (id, status, isDefault) => {
  try {
    await api(`/api/sender-ids/${id}/status`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status, is_default: isDefault }),
    });
    toast(`Sender ID updated (${status})`);
    await refreshAll();
  } catch (err) {
    toast(err.message, "error");
  }
};

window.deleteSender = async (id) => {
  try {
    await api(`/api/sender-ids/${id}`, { method: "DELETE" });
    toast("Sender ID removed");
    await refreshAll();
  } catch (err) {
    toast(err.message, "error");
  }
};

async function loadContacts() {
  const group = document.getElementById("contacts-group-filter").value || "ALL";
  const search = document.getElementById("contacts-search").value || "";
  const params = new URLSearchParams();
  if (group !== "ALL") params.set("group", group);
  if (search) params.set("search", search);

  const data = await api(`/api/contacts?${params.toString()}`);
  state.contacts = data.contacts;
  state.groups = data.groups;

  const tbody = document.getElementById("contacts-table-body");
  tbody.innerHTML = state.contacts
    .map(
      (c) => `
      <tr>
        <td>${esc(c.name || "—")}</td>
        <td><code>${esc(c.phone)}</code></td>
        <td>${esc(c.group_name)}</td>
        <td><span class="badge ${c.opted_out ? "badge-failed" : "badge-approved"}">${c.opted_out ? "Opted Out" : "Active"}</span></td>
        <td>
          <div class="action-group">
            <button class="btn btn-sm btn-secondary" onclick="toggleOptOut(${c.id}, ${!c.opted_out})">${c.opted_out ? "Re-subscribe" : "Opt Out"}</button>
            <button class="btn btn-sm btn-danger" onclick="deleteContact(${c.id})">Delete</button>
          </div>
        </td>
      </tr>`
    )
    .join("");
}

window.toggleOptOut = async (id, optedOut) => {
  try {
    await api(`/api/contacts/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ opted_out: optedOut }),
    });
    toast(optedOut ? "Contact opted out" : "Contact re-subscribed");
    await refreshAll();
  } catch (err) {
    toast(err.message, "error");
  }
};

window.deleteContact = async (id) => {
  try {
    await api(`/api/contacts/${id}`, { method: "DELETE" });
    toast("Contact deleted");
    await refreshAll();
  } catch (err) {
    toast(err.message, "error");
  }
};

async function loadCampaigns() {
  state.campaigns = await api("/api/campaigns");
  document.getElementById("campaign-count-label").textContent = `${state.campaigns.length} campaigns`;

  document.getElementById("overview-campaigns-body").innerHTML = state.campaigns
    .slice(0, 6)
    .map(
      (c) => `
      <tr>
        <td><strong>${esc(c.name)}</strong></td>
        <td><code>${esc(c.sender_id)}</code></td>
        <td>${c.sent_count}/${c.total_recipients} (${c.delivered_count} deliv)</td>
        <td><span class="badge badge-${esc(c.status)}">${esc(c.status)}</span></td>
      </tr>`
    )
    .join("");

  document.getElementById("campaigns-table-body").innerHTML = state.campaigns
    .map(
      (c) => `
      <tr>
        <td><strong>${esc(c.name)}</strong></td>
        <td><code>${esc(c.sender_id)}</code></td>
        <td>${esc(c.group_name)} (${c.total_recipients})</td>
        <td>${c.sent_count} / ${c.delivered_count} / ${c.failed_count}</td>
        <td><span class="badge badge-${esc(c.status)}">${esc(c.status)}</span></td>
      </tr>`
    )
    .join("");
}

async function loadMessages() {
  const status = document.getElementById("messages-status-filter").value || "ALL";
  const params = new URLSearchParams({ limit: "100" });
  if (status !== "ALL") params.set("status", status);
  state.messages = await api(`/api/messages?${params.toString()}`);

  document.getElementById("messages-table-body").innerHTML = state.messages
    .map(
      (m) => `
      <tr>
        <td>#${m.id}</td>
        <td><code>${esc(m.sender_id)}</code></td>
        <td><code>${esc(m.recipient)}</code></td>
        <td title="${esc(m.body)}">${esc(m.body.slice(0, 48))}${m.body.length > 48 ? "…" : ""}</td>
        <td>${m.segments} · ${esc(m.encoding)}</td>
        <td><code>${esc(m.provider_message_id || "—")}</code></td>
        <td>
          <span class="badge badge-${esc(m.status)}">${esc(m.status)}</span>
          ${m.error_message ? `<div class="muted" style="font-size:11px">${esc(m.error_message)}</div>` : ""}
        </td>
        <td>
          ${
            m.provider_message_id && m.status === "sent"
              ? `<div class="action-group">
                  <button class="btn btn-sm btn-success" onclick="simDlr(${m.id}, 'delivered')">Deliver</button>
                  <button class="btn btn-sm btn-danger" onclick="simDlr(${m.id}, 'failed')">Fail</button>
                 </div>`
              : `<span class="muted">—</span>`
          }
        </td>
      </tr>`
    )
    .join("");

  const logs = await api("/api/webhooks/logs?limit=25");
  document.getElementById("webhooks-table-body").innerHTML = logs
    .map(
      (l) => `
      <tr>
        <td>${esc(l.created_at)}</td>
        <td><code>${esc(l.provider_key)}</code></td>
        <td><span class="badge ${l.processed ? "badge-delivered" : "badge-pending"}">${l.processed ? "Matched" : "Unmatched"}</span></td>
        <td><code>${esc(l.payload_json)}</code></td>
      </tr>`
    )
    .join("");
}

window.simDlr = async (msgId, status) => {
  try {
    await api(`/api/messages/${msgId}/simulate-dlr`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        status,
        error_message: status === "failed" ? "Simulated handset unreachable" : null,
      }),
    });
    toast(`Simulated DLR: ${status}`);
    await refreshAll();
  } catch (err) {
    toast(err.message, "error");
  }
};

async function loadProviders() {
  state.providers = await api("/api/providers");
  state.presets = await api("/api/providers/presets");

  const gwSel = document.getElementById("gateway-select");
  const prevKey = gwSel.value;
  gwSel.innerHTML = state.providers
    .map((p) => `<option value="${esc(p.key)}">${esc(p.name)} (${esc(p.key)})</option>`)
    .join("");
  if (prevKey && state.providers.some((p) => p.key === prevKey)) {
    gwSel.value = prevKey;
  }

  const presetSel = document.getElementById("gateway-preset-select");
  presetSel.innerHTML =
    `<option value="">-- Choose a preset --</option>` +
    Object.entries(state.presets)
      .map(([k, v]) => `<option value="${esc(k)}">${esc(v.label)}</option>`)
      .join("");

  populateGatewayEditor();
}

function populateGatewayEditor() {
  const key = document.getElementById("gateway-select").value;
  const prov = state.providers.find((p) => p.key === key);
  if (!prov) return;
  document.getElementById("gw-name").value = prov.name;
  document.getElementById("gw-kind").value = prov.kind;
  document.getElementById("gw-config").value = JSON.stringify(prov.config, null, 2);
  document.getElementById("gw-active").checked = Boolean(prov.is_active);
  document.getElementById("gw-default").checked = Boolean(prov.is_default);
}

async function loadApiKeys() {
  state.apiKeys = await api("/api/keys");
  document.getElementById("apikeys-table-body").innerHTML = state.apiKeys
    .map(
      (k) => `
      <tr>
        <td>${esc(k.name)}</td>
        <td><code>${esc(k.key_prefix)}…</code></td>
        <td><span class="badge ${k.is_active ? "badge-approved" : "badge-failed"}">${k.is_active ? "Active" : "Revoked"}</span></td>
        <td>
          ${k.is_active ? `<button class="btn btn-sm btn-danger" onclick="revokeKey(${k.id})">Revoke</button>` : `<span class="muted">Revoked</span>`}
        </td>
      </tr>`
    )
    .join("");
  renderSnippet();
}

window.revokeKey = async (id) => {
  try {
    await api(`/api/keys/${id}`, { method: "DELETE" });
    toast("API key revoked");
    await loadApiKeys();
  } catch (err) {
    toast(err.message, "error");
  }
};

function renderSnippet() {
  const origin = window.location.origin;
  const sender = state.senderIds.find((s) => s.status === "approved")?.sender_id || "MYBRAND";
  const snippets = {
    curl: `curl -X POST "${origin}/api/v1/send" \\
  -H "Content-Type: application/json" \\
  -H "X-API-Key: YOUR_API_KEY" \\
  -d '{
    "sender_id": "${sender}",
    "recipients": ["+255712000101", "+254712000202"],
    "message": "Hello {{name}}, your order is ready!"
  }'`,
    python: `import requests

resp = requests.post(
    "${origin}/api/v1/send",
    headers={"X-API-Key": "YOUR_API_KEY"},
    json={
        "sender_id": "${sender}",
        "recipients": ["+255712000101", "+254712000202"],
        "message": "Hello {{name}}, your order is ready!",
    },
)
print(resp.json())`,
    js: `const res = await fetch("${origin}/api/v1/send", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "X-API-Key": "YOUR_API_KEY",
  },
  body: JSON.stringify({
    sender_id: "${sender}",
    recipients: ["+255712000101", "+254712000202"],
    message: "Hello {{name}}, your order is ready!",
  }),
});
console.log(await res.json());`,
  };
  document.getElementById("integration-snippet").textContent = snippets[state.activeSnippet];
}

// Form Event Handlers
document.getElementById("quick-message-input").addEventListener("input", (e) => {
  updateSmsPreview(e.target.value, document.getElementById("quick-sms-meter"));
});

document.getElementById("campaign-message-input").addEventListener("input", (e) => {
  updateSmsPreview(
    e.target.value,
    document.getElementById("campaign-sms-meter"),
    document.getElementById("campaign-preview-text")
  );
});

document.getElementById("quick-send-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const recipients = String(fd.get("recipients") || "")
    .split(/[\n,;]+/)
    .map((x) => x.trim())
    .filter(Boolean);
  try {
    const res = await api("/api/sms/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sender_id: fd.get("sender_id"),
        provider_key: fd.get("provider_key") || null,
        recipients,
        message: fd.get("message"),
      }),
    });
    toast(`Dispatched ${res.sent_count}/${res.total_recipients} SMS via ${res.provider_key}`);
    await refreshAll();
  } catch (err) {
    toast(err.message, "error");
  }
});

document.getElementById("campaign-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const recipients = String(fd.get("recipients") || "")
    .split(/[\n,;]+/)
    .map((x) => x.trim())
    .filter(Boolean);
  try {
    const camp = await api("/api/campaigns", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: fd.get("name"),
        sender_id: fd.get("sender_id"),
        provider_key: fd.get("provider_key") || null,
        group_name: fd.get("group_name") || null,
        recipients,
        message_template: fd.get("message_template"),
      }),
    });
    toast(`Campaign '${camp.name}' queued (${camp.total_recipients} recipients)`);
    e.target.reset();
    setTimeout(refreshAll, 700);
    await refreshAll();
  } catch (err) {
    toast(err.message, "error");
  }
});

document.getElementById("sender-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    const created = await api("/api/sender-ids", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sender_id: fd.get("sender_id"),
        type: fd.get("type") || null,
        provider_key: fd.get("provider_key"),
        purpose: fd.get("purpose") || "",
        sample_message: fd.get("sample_message") || "",
        auto_approve: fd.get("auto_approve") === "on",
      }),
    });
    toast(`Sender ID '${created.sender_id}' registered (${created.status})`);
    e.target.reset();
    await refreshAll();
  } catch (err) {
    toast(err.message, "error");
  }
});

document.getElementById("contact-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    await api("/api/contacts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: fd.get("name") || "",
        phone: fd.get("phone"),
        group_name: fd.get("group_name") || "General",
        tags: fd.get("tags") || "",
      }),
    });
    toast("Contact added");
    e.target.reset();
    await refreshAll();
  } catch (err) {
    toast(err.message, "error");
  }
});

document.getElementById("import-text-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    const res = await api("/api/contacts/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        csv_text: fd.get("csv_text"),
        default_group: fd.get("default_group") || "Imported",
        default_country_code: fd.get("default_country_code") || "+255",
      }),
    });
    toast(`Imported ${res.added} contacts (${res.skipped_duplicates} duplicates skipped)`);
    await refreshAll();
  } catch (err) {
    toast(err.message, "error");
  }
});

document.getElementById("import-file-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    const res = await api("/api/contacts/import-file", {
      method: "POST",
      body: fd,
    });
    toast(`Uploaded ${res.added} contacts (${res.skipped_duplicates} duplicates skipped)`);
    e.target.reset();
    await refreshAll();
  } catch (err) {
    toast(err.message, "error");
  }
});

document.getElementById("gateway-select").addEventListener("change", populateGatewayEditor);

document.getElementById("gateway-preset-select").addEventListener("change", (e) => {
  const presetKey = e.target.value;
  if (!presetKey || !state.presets[presetKey]) return;
  const preset = { ...state.presets[presetKey] };
  delete preset.label;
  document.getElementById("gw-kind").value = "generic_http";
  document.getElementById("gw-config").value = JSON.stringify(preset, null, 2);
  toast(`Loaded ${state.presets[presetKey].label} template. Add your credentials and save.`);
});

document.getElementById("gateway-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const key = document.getElementById("gateway-select").value;
  try {
    const parsedConfig = JSON.parse(document.getElementById("gw-config").value || "{}");
    await api(`/api/providers/${encodeURIComponent(key)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: document.getElementById("gw-name").value,
        kind: document.getElementById("gw-kind").value,
        config: parsedConfig,
        is_active: document.getElementById("gw-active").checked,
        is_default: document.getElementById("gw-default").checked,
      }),
    });
    toast(`Gateway '${key}' saved`);
    await refreshAll();
  } catch (err) {
    toast(err.message, "error");
  }
});

document.getElementById("test-gateway-btn").addEventListener("click", async () => {
  const key = document.getElementById("gateway-select").value;
  try {
    const res = await api(`/api/providers/${encodeURIComponent(key)}/test`, { method: "POST" });
    toast(res.detail, res.ok ? "success" : "error");
  } catch (err) {
    toast(err.message, "error");
  }
});

document.getElementById("apikey-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  try {
    const res = await api("/api/keys", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: fd.get("name") }),
    });
    document.getElementById("new-apikey-value").textContent = res.api_key;
    document.getElementById("new-apikey-banner").classList.remove("hidden");
    e.target.reset();
    await loadApiKeys();
  } catch (err) {
    toast(err.message, "error");
  }
});

document.querySelectorAll("[data-snippet]").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("[data-snippet]").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    state.activeSnippet = btn.dataset.snippet;
    renderSnippet();
  });
});

document.getElementById("contacts-group-filter").addEventListener("change", loadContacts);
document.getElementById("contacts-search").addEventListener("input", loadContacts);
document.getElementById("messages-status-filter").addEventListener("change", loadMessages);
document.getElementById("refresh-all-btn").addEventListener("click", refreshAll);

async function refreshAll() {
  await Promise.all([
    loadStats(),
    loadProviders(),
    loadSenderIds(),
    loadContacts(),
    loadCampaigns(),
    loadMessages(),
    loadApiKeys(),
  ]);
  renderSelectors();
  renderSnippet();
}

refreshAll().catch((err) => toast(err.message, "error"));
