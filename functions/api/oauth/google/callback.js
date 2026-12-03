// functions/api/oauth/google/callback.js
// GET /api/oauth/google/callback — completes the fleet Google sign-in:
// verifies the state (cookie + stored row, single-use), exchanges the code
// (PKCE), cryptographically verifies the Google ID token against Google's
// JWKS (the AI Mechanic google-auth.ts pattern), upserts the identity
// (subscribers_global brand 'hustlekit' + hustlekit_captures — the
// sign-in IS the capture), mints the persistent account session, and
// redirects back to the page the user came from.

import {
  PRODUCT,
  OAUTH_COOKIE,
  ensureGateTables,
  googleConfigured,
  googleClientId,
  parseCookies,
  sha256hex,
  upsertIdentity,
  createAccountSession,
  sessionCookieHeader,
} from "../../_gate.js";
// Product-local capture: a Google-verified sign-in joins the brand list as
// confirmed (no double opt-in needed — Google verified the address).
async function captureLocal(db, email, ip) {
  try {
    const existing = await db.prepare("SELECT id FROM hustlekit_subscribers WHERE email = ?").bind(email).first();
    if (!existing) {
      const tok = () => { const a=new Uint8Array(32); crypto.getRandomValues(a); return Array.from(a,b=>b.toString(16).padStart(2,"0")).join(""); };
      await db.prepare("INSERT INTO hustlekit_subscribers (email, status, confirm_token, unsub_token, source, ip, ip_key) VALUES (?, 'confirmed', ?, ?, 'google-signin', ?, ?)")
        .bind(email, tok(), tok(), ip, ip).run();
    }
  } catch (e) { /* global capture already landed; local list is best-effort */ }
}

const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const SESSION_MAX_AGE_SECS = 30 * 24 * 60 * 60; // matches the 30-day sliding session

function b64urlDecode(input) {
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
function b64urlDecodeJson(input) {
  return JSON.parse(new TextDecoder().decode(b64urlDecode(input)));
}

let jwksCache = null;
async function getGoogleKey(kid) {
  if (!jwksCache || Date.now() - jwksCache.fetchedAt > 3600000) {
    const res = await fetch(GOOGLE_JWKS_URL);
    if (!res.ok) throw new Error("jwks_fetch_failed");
    const data = await res.json();
    jwksCache = { keys: data.keys || [], fetchedAt: Date.now() };
  }
  return jwksCache.keys.find((k) => k.kid === kid) || null;
}

// Full verification: RS256 signature (JWKS), issuer, audience, expiry,
// email_verified. Returns the claims or throws.
async function verifyGoogleIdToken(idToken, clientId) {
  const parts = String(idToken || "").split(".");
  if (parts.length !== 3) throw new Error("bad_token");
  const header = b64urlDecodeJson(parts[0]);
  if (header.alg !== "RS256" || !header.kid) throw new Error("bad_header");
  const jwk = await getGoogleKey(header.kid);
  if (!jwk) throw new Error("unknown_kid");
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", use: "sig" },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const ok = await crypto.subtle.verify(
    { name: "RSASSA-PKCS1-v1_5" },
    key,
    b64urlDecode(parts[2]),
    new TextEncoder().encode(parts[0] + "." + parts[1])
  );
  if (!ok) throw new Error("bad_signature");
  const claims = b64urlDecodeJson(parts[1]);
  if (!GOOGLE_ISSUERS.includes(claims.iss)) throw new Error("bad_issuer");
  if (claims.aud !== clientId) throw new Error("bad_audience");
  if (!claims.exp || Date.now() > Number(claims.exp) * 1000) throw new Error("expired");
  if (!claims.email || claims.email_verified !== true) throw new Error("email_unverified");
  return claims;
}

function fail(origin, reason) {
  return new Response(null, {
    status: 302,
    headers: {
      Location: origin + "/buy?signin=" + encodeURIComponent(reason),
      "Set-Cookie": OAUTH_COOKIE + "=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0",
      "Cache-Control": "no-store",
    },
  });
}

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const origin = url.origin;
  try {
    if (!googleConfigured(env)) return fail(origin, "unavailable");
    if (!env?.LEADS_DB) return fail(origin, "unavailable");
    const db = env.LEADS_DB;
    await ensureGateTables(db);

    const state = url.searchParams.get("state") || "";
    const code = url.searchParams.get("code") || "";
    const cookieState = parseCookies(request)[OAUTH_COOKIE] || "";
    if (!state || !code || !cookieState || state !== cookieState) return fail(origin, "state");

    const stateHash = await sha256hex(state);
    const row = await db
      .prepare("SELECT verifier, return_to, expires_at FROM product_oauth_states WHERE state_hash = ? AND product = ?")
      .bind(stateHash, PRODUCT)
      .first();
    if (!row || Date.now() > Number(row.expires_at)) return fail(origin, "state");
    await db.prepare("DELETE FROM product_oauth_states WHERE state_hash = ?").bind(stateHash).run();

    const redirectUri = origin + "/api/oauth/google/callback";
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: googleClientId(env),
        client_secret: env.GOOGLE_CLIENT_SECRET,
        code,
        code_verifier: String(row.verifier),
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!tokenRes.ok) return fail(origin, "exchange");
    const tokens = await tokenRes.json().catch(() => ({}));
    if (!tokens.id_token) return fail(origin, "exchange");

    const claims = await verifyGoogleIdToken(tokens.id_token, googleClientId(env));
    const email = String(claims.email).trim().toLowerCase();
    const name = claims.name ? String(claims.name).slice(0, 120) : null;

    // The sign-in IS the capture.
    await upsertIdentity(db, email, name, claims.sub);
    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    await captureLocal(db, email, ip);

    const rawSession = await createAccountSession(db, email);
    const next =
      String(row.return_to || "/buy").startsWith("/") && !String(row.return_to).startsWith("//")
        ? String(row.return_to)
        : "/buy";
    const headers = new Headers({
      Location: origin + next,
      "Cache-Control": "no-store",
    });
    headers.append("Set-Cookie", sessionCookieHeader(rawSession, SESSION_MAX_AGE_SECS));
    headers.append("Set-Cookie", OAUTH_COOKIE + "=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0");
    return new Response(null, { status: 302, headers });
  } catch (e) {
    console.error("oauth/google callback error", e && e.message);
    return fail(origin, "failed");
  }
}
