// functions/api/_gate.js
// The FREEMIUM SIGN-IN GATE for HustleKit — instantiation of the fleet
// pattern (product-chief-of-staff/free-sweep/SIGNIN-GATE-PATTERN.md; Mayor's
// orders 2026-12-03: sign-in gate + freemium refinement + execution specs +
// Clarifications A/B + Add-ons C/D).
//
// Model: the product presents as free. The working surface requires Sign in
// with Google. A signed-in user gets THE FULL PAID VERSION for FREE_USES
// uses (default 2) — free vs paid differs by COUNT, never features. After
// the allowance the PAYWALL (the pre-existing paid tiers) is the control.
// Rate limits survive only as silent backstops (see _free.js).
//
// Pieces: Google OAuth (fleet shared client, PKCE code flow — the shape
// AI Mechanic + Rizza run in production), identity = capture
// (subscribers_global brand 'hustlekit' + hustlekit_captures), persistent
// server-side sessions (30-day sliding), the shared usage ledger
// (product_usage), entitlement (Watchdog subscription covers drafting).

export const PRODUCT = "hustlekit";
export const BRAND = "hustlekit";
export const USE_ACTION = "playbook";
export const COVERED_ACTION = "playbook_covered";
export const SESSION_COOKIE = "hk_acct";
export const OAUTH_COOKIE = "__Host-hk_oauth";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days, sliding
const SESSION_REFRESH_MS = 15 * 24 * 60 * 60 * 1000; // refresh when <15d remain

export function freeUses(env) {
  const n = parseInt(String((env && env.FREE_USES) || ""), 10);
  return Number.isFinite(n) && n > 0 ? n : 2;
}

export const GOOGLE_CLIENT_ID_DEFAULT =
  "254702188444-gqo157cr97kcaf1l8oko12i7tvg50bpm.apps.googleusercontent.com";
export function googleClientId(env) {
  return (env && env.GOOGLE_CLIENT_ID) || GOOGLE_CLIENT_ID_DEFAULT;
}
export function googleConfigured(env) {
  return !!(env && env.GOOGLE_CLIENT_SECRET);
}

// --- tables (shared fleet shapes, hub D1) ------------------------------------
let tablesReady = false;
export async function ensureGateTables(db) {
  if (tablesReady) return;
  await db.exec(
    "CREATE TABLE IF NOT EXISTS product_usage (" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT, product TEXT NOT NULL, email TEXT NOT NULL, " +
      "action TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), meta TEXT);" +
      "CREATE INDEX IF NOT EXISTS idx_product_usage_pe ON product_usage(product, email);" +
      "CREATE TABLE IF NOT EXISTS product_sessions (" +
      "id TEXT PRIMARY KEY, product TEXT NOT NULL, email TEXT NOT NULL, " +
      "created_at INTEGER NOT NULL, exp INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS product_oauth_states (" +
      "state_hash TEXT PRIMARY KEY, product TEXT NOT NULL, verifier TEXT NOT NULL, " +
      "return_to TEXT NOT NULL DEFAULT '/', expires_at INTEGER NOT NULL);"
  );
  tablesReady = true;
}

// --- helpers -------------------------------------------------------------------
export async function sha256hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (x) => x.toString(16).padStart(2, "0")).join("");
}

export function randomB64url(bytes) {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function parseCookies(request) {
  const out = {};
  const raw = request.headers.get("cookie") || "";
  for (const part of raw.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function sessionCookieHeader(rawId, maxAgeSecs) {
  return (
    SESSION_COOKIE + "=" + rawId + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" + maxAgeSecs
  );
}

export function clearSessionCookieHeader() {
  return SESSION_COOKIE + "=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0";
}

// --- identity = capture ----------------------------------------------------------
// Called ONLY from the OAuth callback, where the email is Google-verified.
export async function upsertIdentity(db, email, name, googleSub) {
  await db
    .prepare(
      "INSERT INTO subscribers_global (email, brand, name, status, attribution_json) VALUES (?, ?, ?, 'subscribed', ?) " +
        "ON CONFLICT(email, brand) DO UPDATE SET name = excluded.name, attribution_json = excluded.attribution_json, " +
        "status = CASE WHEN subscribers_global.unsubscribed = 1 THEN subscribers_global.status ELSE 'subscribed' END, " +
        "updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')"
    )
    .bind(
      email,
      BRAND,
      name || null,
      JSON.stringify({ source: "google-signin", google_sub: googleSub || null })
    )
    .run()
    .catch(() => {});
}

// --- sessions ----------------------------------------------------------------------
export async function createAccountSession(db, email) {
  await ensureGateTables(db);
  const raw = randomB64url(32);
  const id = await sha256hex(raw);
  const now = Date.now();
  await db
    .prepare("INSERT INTO product_sessions (id, product, email, created_at, exp) VALUES (?, ?, ?, ?, ?)")
    .bind(id, PRODUCT, email, now, now + SESSION_TTL_MS)
    .run();
  db.prepare("DELETE FROM product_sessions WHERE exp < ?")
    .bind(now)
    .run()
    .catch(() => {});
  return raw;
}

// Returns { email } for a valid session cookie, else null. Slides the expiry.
export async function readAccountSession(request, env) {
  try {
    const db = env && env.LEADS_DB;
    if (!db) return null;
    const raw = parseCookies(request)[SESSION_COOKIE];
    if (!raw) return null;
    await ensureGateTables(db);
    const id = await sha256hex(raw);
    const row = await db
      .prepare("SELECT email, exp FROM product_sessions WHERE id = ? AND product = ?")
      .bind(id, PRODUCT)
      .first();
    if (!row) return null;
    const now = Date.now();
    if (now > Number(row.exp)) return null;
    if (Number(row.exp) - now < SESSION_REFRESH_MS) {
      await db
        .prepare("UPDATE product_sessions SET exp = ? WHERE id = ?")
        .bind(now + SESSION_TTL_MS, id)
        .run()
        .catch(() => {});
    }
    return { email: String(row.email) };
  } catch (e) {
    return null;
  }
}

export async function destroyAccountSession(request, env) {
  try {
    const db = env && env.LEADS_DB;
    if (!db) return;
    const raw = parseCookies(request)[SESSION_COOKIE];
    if (!raw) return;
    const id = await sha256hex(raw);
    await db
      .prepare("DELETE FROM product_sessions WHERE id = ? AND product = ?")
      .bind(id, PRODUCT)
      .run()
      .catch(() => {});
  } catch (e) {
    /* sign-out is best-effort on the row; the cookie is always cleared */
  }
}

// --- usage ledger + entitlement -------------------------------------------------------
export async function countUses(db, email) {
  const row = await db
    .prepare("SELECT COUNT(*) AS c FROM product_usage WHERE product = ? AND email = ? AND action = ?")
    .bind(PRODUCT, email, USE_ACTION)
    .first()
    .catch(() => null);
  return row ? Number(row.c) || 0 : 0;
}

export async function recordUse(db, email, action, meta) {
  await db
    .prepare("INSERT INTO product_usage (product, email, action, meta) VALUES (?, ?, ?, ?)")
    .bind(PRODUCT, email, action, meta ? JSON.stringify(meta) : null)
    .run()
    .catch(() => {});
}

// Covered = a real paid HustleKit order (payment_id > 0 — hub billing ids are
// positive; free orders carry synthetic negative ids). The $27 one-time
// purchase is the paywall tier: buying it covers further playbooks.
export async function isCovered(db, email) {
  const row = await db
    .prepare("SELECT id FROM hustlekit_orders WHERE email = ? AND payment_id > 0 LIMIT 1")
    .bind(email)
    .first()
    .catch(() => null);
  return !!row;
}

export async function entitlement(db, env, email) {
  await ensureGateTables(db);
  const covered = await isCovered(db, email);
  const uses = await countUses(db, email);
  const total = freeUses(env);
  return { covered, uses, free_uses: total, left: covered ? null : Math.max(0, total - uses) };
}
