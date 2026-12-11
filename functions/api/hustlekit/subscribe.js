// POST /api/hustlekit/subscribe — email capture for free tier ("Subscribe
// for free tips" teaser form on the homepage).
// Body: { email (required), first_name?, last_name?, phone?, zip?,
//         sms_consent?, consent_version?, source?, utm_*? }
// Fleet capture standard (2026-11-21): phone + ZIP are OPTIONAL and never
// block the submit; SMS consent is a separate explicit opt-in — ticked
// carries consent_version fleet-sms-v1-2026-11-21 + a consent timestamp,
// phone with the box unticked persists as sms_consent = 0.
// Stores in hustlekit_subscribers (brand) AND subscribers_global (global,
// brand='hustlekit', suppression-safe: an unsubscribed row is never
// reactivated or overwritten back to pending).
// Double opt-in: the confirmation email is sent via the mehyar.us relay
// (POST /api/hustlekit/send-confirm, bearer HUSTLEKIT_RELAY_SECRET).
// Rate-limited: max 5 subscribes per IP per hour.

import { json, clientIp } from "../../_shared/hustlekit.js";

const RATE_LIMIT_PER_HOUR = 5;
const CONSENT_VERSION = "fleet-sms-v1-2026-11-21";

// hustlekit_subscribers predates the fleet fields — add them idempotently.
const EXTRA_COLUMNS = [
  ["first_name", "TEXT"],
  ["last_name", "TEXT"],
  ["phone", "TEXT"],
  ["zip", "TEXT"],
  ["sms_consent", "INTEGER NOT NULL DEFAULT 0"],
  ["consent_version", "TEXT"],
  ["consent_at", "TEXT"],
  ["utm_json", "TEXT"],
];
async function ensureColumns(db) {
  for (const [name, type] of EXTRA_COLUMNS) {
    await db
      .prepare(`ALTER TABLE hustlekit_subscribers ADD COLUMN ${name} ${type}`)
      .run()
      .catch(() => {});
  }
}

function randomToken(bytes = 32) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, b => b.toString(16).padStart(2, "0")).join("");
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

// Rate-limit key: IPv4 exact; IPv6 truncated to /64 (privacy extensions
// rotate the low 64 bits per connection, so exact-match would never trigger).
function rateLimitKey(ip) {
  if (!ip || typeof ip !== "string") return "unknown";
  if (ip.indexOf(":") === -1) return "v4:" + ip;
  const parts = ip.split(":").filter((p) => p.length > 0).slice(0, 4);
  return "v6:" + parts.join(":");
}

// Sync to subscribers_global (hub). Suppression-safe: an unsubscribed row
// keeps its status/unsubscribed flag; optional fields only fill or refresh,
// never wipe an existing value with a blank; SMS consent only ever upgrades
// to 1 with its version + timestamp provenance (attribution_json).
async function syncGlobal(db, f) {
  const attribution = JSON.stringify({
    source: f.source,
    utm: f.utmJson ? JSON.parse(f.utmJson) : undefined,
    sms_consent_version: f.consentVersion || undefined,
    sms_consent_at: f.consentAt || undefined,
  });
  await db.prepare(
    `INSERT INTO subscribers_global (email, brand, status, name, phone, zip, sms_consent, sms_consent_version, sms_consent_at, source, attribution_json)
     VALUES (?, 'hustlekit', 'pending', ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(email, brand) DO UPDATE SET
       name = COALESCE(excluded.name, subscribers_global.name),
       phone = COALESCE(excluded.phone, subscribers_global.phone),
       zip = COALESCE(excluded.zip, subscribers_global.zip),
       sms_consent = CASE WHEN excluded.sms_consent = 1 THEN 1 ELSE subscribers_global.sms_consent END,
       sms_consent_version = COALESCE(excluded.sms_consent_version, subscribers_global.sms_consent_version),
       sms_consent_at = COALESCE(excluded.sms_consent_at, subscribers_global.sms_consent_at),
       source = COALESCE(excluded.source, subscribers_global.source),
       attribution_json = excluded.attribution_json,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`
  ).bind(f.email, f.fullName, f.phone, f.zip, f.smsConsent, f.consentVersion, f.consentAt, f.source, attribution)
   .run().catch(() => null);
}

export async function onRequestPost({ request, env }) {
  try {
    if (!env.LEADS_DB) return json({ ok: false, error: "service_unavailable" }, 503);
    const db = env.LEADS_DB;

    let body = {};
    try { body = await request.json(); } catch { return json({ ok: false, error: "bad_request" }, 400); }

    const email = String(body.email || "").trim().toLowerCase();
    if (!isValidEmail(email)) {
      return json({ ok: false, error: "invalid_email" }, 400);
    }
    const source = String(body.source || "site").slice(0, 50);
    // Optional fleet fields: trimmed + length-capped, never format-rejected.
    const firstName = String(body.first_name || "").trim().slice(0, 120) || null;
    const lastName = String(body.last_name || "").trim().slice(0, 120) || null;
    const phone = String(body.phone || "").trim().slice(0, 40) || null;
    const zip = String(body.zip || "").trim().slice(0, 20) || null;
    const smsConsent =
      body.sms_consent === true || body.sms_consent === "true" || body.sms_consent === 1 || body.sms_consent === "1" ? 1 : 0;
    const consentVersion = smsConsent
      ? (/^[A-Za-z0-9._-]{1,64}$/.test(String(body.consent_version || "")) ? String(body.consent_version) : CONSENT_VERSION)
      : null;
    const consentAt = smsConsent ? new Date().toISOString() : null;
    const utm = {};
    for (const k of ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"]) {
      if (body[k]) utm[k] = String(body[k]).slice(0, 120);
    }
    const utmJson = Object.keys(utm).length ? JSON.stringify(utm) : null;
    const fullName = [firstName, lastName].filter(Boolean).join(" ") || null;
    const ip = clientIp(request);
    const ipk = rateLimitKey(ip);

    await ensureColumns(db);

    // ── IP rate limit (free-tier abuse backstop) ──
    try {
      const cnt = await db.prepare(
        "SELECT COUNT(*) AS n FROM hustlekit_subscribers " +
        "WHERE ip_key = ? AND created_at > strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour')"
      ).bind(ipk).first();
      if (cnt && cnt.n >= RATE_LIMIT_PER_HOUR) {
        return json({ ok: false, error: "rate_limited" }, 429);
      }
    } catch {}

    const confirmToken = randomToken(32);
    const unsubToken = randomToken(32);

    // If already confirmed, don't send another confirmation — but still
    // persist any new optional fields the form carried.
    const existing = await db.prepare(
      "SELECT id, status FROM hustlekit_subscribers WHERE email = ?"
    ).bind(email).first().catch(() => null);
    if (existing && existing.status === "confirmed") {
      await db.prepare(
        "UPDATE hustlekit_subscribers SET first_name = COALESCE(?, first_name), last_name = COALESCE(?, last_name), " +
        "phone = COALESCE(?, phone), zip = COALESCE(?, zip), " +
        "sms_consent = CASE WHEN ? = 1 THEN 1 ELSE sms_consent END, " +
        "consent_version = COALESCE(?, consent_version), consent_at = COALESCE(?, consent_at), " +
        "utm_json = COALESCE(?, utm_json) WHERE email = ?"
      ).bind(firstName, lastName, phone, zip, smsConsent, consentVersion, consentAt, utmJson, email).run().catch(() => null);
      await syncGlobal(db, { email, fullName, phone, zip, smsConsent, consentVersion, consentAt, source, utmJson });
      return json({ ok: true, message: "Already subscribed." });
    }

    if (existing) {
      // Pending re-subscribe: refresh tokens + ip + optional fields.
      await db.prepare(
        "UPDATE hustlekit_subscribers SET confirm_token = ?, unsub_token = COALESCE(unsub_token, ?), ip = ?, source = ?, " +
        "first_name = COALESCE(?, first_name), last_name = COALESCE(?, last_name), " +
        "phone = COALESCE(?, phone), zip = COALESCE(?, zip), " +
        "sms_consent = CASE WHEN ? = 1 THEN 1 ELSE sms_consent END, " +
        "consent_version = COALESCE(?, consent_version), consent_at = COALESCE(?, consent_at), " +
        "utm_json = COALESCE(?, utm_json) WHERE email = ?"
      ).bind(confirmToken, unsubToken, ip, source, firstName, lastName, phone, zip, smsConsent, consentVersion, consentAt, utmJson, email).run().catch(() => null);
    } else {
      await db.prepare(
        `INSERT INTO hustlekit_subscribers (email, status, confirm_token, unsub_token, source, ip, ip_key, first_name, last_name, phone, zip, sms_consent, consent_version, consent_at, utm_json)
         VALUES (?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(email, confirmToken, unsubToken, source, ip, ipk, firstName, lastName, phone, zip, smsConsent, consentVersion, consentAt, utmJson).run().catch(() => null);
    }
    // Fetch the effective unsub token (existing row may have kept its own).
    let finalUnsub = unsubToken;
    try {
      const r = await db.prepare("SELECT unsub_token FROM hustlekit_subscribers WHERE email = ?").bind(email).first();
      if (r && r.unsub_token) finalUnsub = r.unsub_token;
    } catch {}

    // Global table (brand='hustlekit') — suppression-safe sync.
    await syncGlobal(db, { email, fullName, phone, zip, smsConsent, consentVersion, consentAt, source, utmJson });

    // ── Double opt-in email via the mehyar.us relay ──
    const relaySecret = env.HUSTLEKIT_RELAY_SECRET || "";
    if (relaySecret) {
      try {
        const rr = await fetch("https://mehyar.us/api/hustlekit/send-confirm", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "authorization": "Bearer " + relaySecret,
          },
          body: JSON.stringify({ email, token: confirmToken, unsub_token: finalUnsub }),
        });
        if (!rr.ok) console.error("subscribe: confirm relay failed", rr.status);
      } catch (e) {
        console.error("subscribe: confirm relay threw", e && e.message);
      }
    } else {
      console.error("subscribe: HUSTLEKIT_RELAY_SECRET not configured");
    }

    return json({
      ok: true,
      message: "Check your email to confirm your subscription.",
    });
  } catch (e) {
    console.error("hustlekit/subscribe failed", e && e.message);
    return json({ ok: false, error: "subscribe_failed" }, 500);
  }
}
