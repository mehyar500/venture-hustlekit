// functions/api/oauth/google.js
// GET /api/oauth/google?next=/buy — start of the fleet Google sign-in
// (authorization-code flow + PKCE, the shape AI Mechanic + Rizza run in
// production on the SAME shared client). See functions/api/_gate.js and
// product-chief-of-staff/free-sweep/SIGNIN-GATE-PATTERN.md.
//
// Fail-closed: without GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET in the
// project env, this returns 503 google_unavailable instead of a broken
// redirect (Rizza's capabilities pattern).

import {
  PRODUCT,
  OAUTH_COOKIE,
  ensureGateTables,
  googleConfigured,
  googleClientId,
  randomB64url,
  sha256hex,
} from "../_gate.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function safeNext(raw) {
  const next = String(raw || "/buy");
  return next.startsWith("/") && !next.startsWith("//") && !next.includes("\\") && !/[\r\n]/.test(next)
    ? next
    : "/buy";
}

export async function onRequestGet({ request, env }) {
  try {
    if (!googleConfigured(env)) return json({ ok: false, error: "google_unavailable" }, 503);
    if (!env?.LEADS_DB) return json({ ok: false, error: "service_unavailable" }, 503);
    const url = new URL(request.url);
    const db = env.LEADS_DB;
    await ensureGateTables(db);

    const state = randomB64url(32);
    const verifier = randomB64url(32);

    // code_challenge = base64url(SHA-256(verifier)) per RFC 7636.
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const codeChallenge = Buffer.from(digest).toString("base64url");

    await db
      .prepare(
        "INSERT INTO product_oauth_states (state_hash, product, verifier, return_to, expires_at) VALUES (?, ?, ?, ?, ?)"
      )
      .bind(await sha256hex(state), PRODUCT, verifier, safeNext(url.searchParams.get("next")), Date.now() + 600000)
      .run();

    const redirectUri = url.origin + "/api/oauth/google/callback";
    const params = new URLSearchParams({
      client_id: googleClientId(env),
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid email profile",
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      access_type: "online",
      prompt: "select_account",
    });
    return new Response(null, {
      status: 302,
      headers: {
        Location: "https://accounts.google.com/o/oauth2/v2/auth?" + params.toString(),
        "Set-Cookie":
          OAUTH_COOKIE + "=" + state + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600",
        "Cache-Control": "no-store",
      },
    });
  } catch (e) {
    console.error("oauth/google start error", e && e.message);
    return json({ ok: false, error: "oauth_start_failed" }, 500);
  }
}
