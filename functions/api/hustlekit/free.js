// POST /api/hustlekit/free — the FREEMIUM playbook path (Mayor's orders
// 2026-12-03: sign-in gate + 2 free uses + paywall; supersedes the Dec 1
// email-capture gate, which stays only as capture plumbing inside the
// OAuth callback).
//
// Model: the working surface requires Sign in with Google (session cookie
// hk_acct, see ../_gate.js). A signed-in user gets THE FULL playbook for
// 2 uses (product_usage ledger, action 'playbook'); use #3 returns 402
// paywall pointing at the pre-existing $27 tier (SKU hustlekit-starter,
// hub checkout — untouched behind FREE_MODE). A real paid order
// (payment_id > 0) covers further playbooks uncounted. Silent backstops
// from the Dec 1 build stay behind the meter: per-IP/64 5/day,
// per-account 3/day, 150/day global AI-spend breaker — they are never the
// user-facing limit.
//
// Body: { inputs: { track, skills, hours_per_week, income_goal,
//         experience_level, niche } } — the email comes from the session,
// never from the body.
// Returns: { ok:true, order_token } — the client redirects to
// /success?token=<redacted> where the existing status/generate/deliverable
// machinery produces the playbook PDF exactly as for paid orders.

import {
  FREE_MODE, FREE_DAILY_PER_IP, FREE_DAILY_PER_EMAIL, FREE_GLOBAL_DAILY_CAP,
  json, clientIp, rateLimitKey, screenUserText, normalizeInputs, todayDay,
} from "../../_shared/hustlekit.js";
import {
  readAccountSession, entitlement, recordUse, USE_ACTION, COVERED_ACTION,
} from "../_gate.js";

function randomToken(bytes = 32) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function onRequestPost({ request, env }) {
  try {
    if (!FREE_MODE) return json({ ok: false, error: "free_mode_off" }, 403);
    if (!env.LEADS_DB) return json({ ok: false, error: "service_unavailable" }, 503);
    const db = env.LEADS_DB;

    let body = {};
    try { body = await request.json(); } catch { return json({ ok: false, error: "bad_request" }, 400); }

    const inputs = normalizeInputs(body.inputs || body.params || {});

    // Prompt-injection screen on every user free-text field (unchanged).
    const hit = screenUserText(inputs.skills, inputs.niche, inputs.income_goal);
    if (hit >= 0) {
      console.warn("hustlekit free: injection screen rejected input, pattern", hit);
      return json({ ok: false, error: "input_rejected" }, 400);
    }

    // The gate: no session, no working surface (anonymous gets the teaser).
    const session = await readAccountSession(request, env);
    if (!session) return json({ ok: false, error: "signin_required" }, 401);
    const email = session.email;

    const ip = clientIp(request);
    const ipk = rateLimitKey(ip);
    const day = todayDay();

    // Silent backstop: global daily circuit breaker (AI spend).
    const g = await db.prepare(
      "SELECT COUNT(*) AS c FROM hustlekit_orders WHERE payment_id < 0 AND date(created_at) = date('now')"
    ).first().catch(() => null);
    if (g && Number(g.c) >= FREE_GLOBAL_DAILY_CAP) {
      return json({ ok: false, error: "free_daily_cap_reached" }, 503);
    }

    // Silent backstop: per-IP/64 daily quota.
    await db.prepare(
      "CREATE TABLE IF NOT EXISTS hk_free_usage (ip_key TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (ip_key, day))"
    ).run().catch(() => {});
    const row = await db.prepare("SELECT n FROM hk_free_usage WHERE ip_key = ? AND day = ?")
      .bind(ipk, day).first().catch(() => null);
    if (row && Number(row.n) >= FREE_DAILY_PER_IP) {
      return json({ ok: false, error: "rate_limited", limit_per_day: FREE_DAILY_PER_IP }, 429);
    }

    // Silent backstop: per-account daily budget (the old per-email number).
    const e = await db.prepare(
      "SELECT COUNT(*) AS c FROM hustlekit_orders WHERE email = ? AND payment_id < 0 AND date(created_at) = date('now')"
    ).bind(email).first().catch(() => null);
    if (e && Number(e.c) >= FREE_DAILY_PER_EMAIL) {
      return json({ ok: false, error: "rate_limited", limit_per_day: FREE_DAILY_PER_EMAIL }, 429);
    }

    // Entitlement: covered (paid) → serve uncounted · allowance → serve +
    // ledger row · otherwise the paywall is the control.
    const ent = await entitlement(db, env, email);
    if (!ent.covered && ent.left <= 0) {
      return json({
        ok: false, error: "paywall", uses_used: ent.uses, free_uses: ent.free_uses,
        buy: [{ product_id: "hustlekit-starter", price: 27, label: "HustleKit playbook — $27 one-time" }],
      }, 402);
    }

    await db.prepare(
      "INSERT INTO hk_free_usage (ip_key, day, n) VALUES (?, ?, 1) ON CONFLICT(ip_key, day) DO UPDATE SET n = n + 1"
    ).bind(ipk, day).run();

    // The free order — 'paid' so the existing generate/status/deliverable
    // machinery treats it exactly like a checkout order.
    const token = randomToken(24);
    const syntheticPaymentId = -(Date.now() * 1000 + Math.floor(Math.random() * 1000));
    await db.prepare(
      "INSERT INTO hustlekit_orders (payment_id, product_id, email, inputs_json, status, access_token) VALUES (?, 'hustlekit-starter', ?, ?, 'paid', ?)"
    ).bind(syntheticPaymentId, email, JSON.stringify(inputs), token).run();

    await recordUse(db, email, ent.covered ? COVERED_ACTION : USE_ACTION, { order_token: token });

    return json({ ok: true, order_token: token, covered: ent.covered, uses_left: ent.covered ? null : ent.left - 1 });
  } catch (e) {
    console.error("hustlekit/free failed", e && e.message);
    return json({ ok: false, error: "free_failed" }, 500);
  }
}
