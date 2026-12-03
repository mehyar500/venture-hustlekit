// functions/api/auth/signout.js
// POST /api/auth/signout — deletes the server-side session row and clears
// the cookie: the session is invalid immediately, not just cookie-deep.

import { destroyAccountSession, clearSessionCookieHeader } from "../_gate.js";

export async function onRequestPost({ request, env }) {
  await destroyAccountSession(request, env);
  const headers = new Headers({
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  headers.append("Set-Cookie", clearSessionCookieHeader());
  return new Response(JSON.stringify({ ok: true, signed_in: false }), { status: 200, headers });
}
