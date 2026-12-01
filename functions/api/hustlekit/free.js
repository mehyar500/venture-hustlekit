// POST /api/hustlekit/free — the FREE playbook path (Mayor's free sweep,
// 2026-12-01). No checkout, no card: the gate is an email capture, abuse is
// carried by per-IP/64 (5/day) + per-email (3/day) quotas and a product-wide
// daily cap (150), and the personalization fields pass a prompt-injection
// screen before they ever reach the generator.
//
// Body: { email, inputs: { track, skills, hours_per_week, income_goal,
//         experience_level, niche } }
// Returns: { ok:true, order_token } — the client redirects to
// /success?token=…, where the existing status/generate/deliverable machinery
// produces the playbook PDF exactly as it did for paid orders.
//
// The order row is written at status 'paid' with a synthetic negative
// payment_id (the column is INTEGER; negative ids can never collide with a
// real billing payment) and product_id 'hustlekit-starter'. The capture joins
// hustlekit_subscribers as 'pending' + the usual double opt-in confirm email
// via the relay, source 'free-playbook'. The paid path (hub checkout →
// webhook order) is untouched and returns if FREE_MODE is flipped off.

import {
  FREE_MODE, FREE_DAILY_PER_IP, FREE_DAILY_PER_EMAIL, FREE_GLOBAL_DAILY_CAP,
  json, clientIp, rateLimitKey, screenUserText, normalizeInputs, todayDay,
} from "../../_shared/hustlekit.js";

function randomToken(bytes = 32) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

function isValidEmail(email) {
  return typeof email === "string" && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

export async function onRequestPost({ request, env }) {
  try {
    if (!FREE_MODE) return json({ ok: false, error: "free_mode_off" }, 403);
    if (!env.LEADS_DB) return json({ ok: false, error: "service_unavailable" }, 503);
    const db = env.LEADS_DB;

    let body = {};
    try { body = await request.json(); } catch { return json({ ok: false, error: "bad_request" }, 400); }

    const email = String(body.email || "").trim().toLowerCase();
    if (!isValidEmail(email)) return json({ ok: false, error: "invalid_email" }, 400);

    const inputs = normalizeInputs(body.inputs || body.params || {});

    // Prompt-injection screen on every user free-text field.
    const hit = screenUserText(inputs.skills, inputs.niche, inputs.income_goal);
    if (hit >= 0) {
      console.warn("hustlekit free: injection screen rejected input, pattern", hit);
      return json({ ok: false, error: "input_rejected" }, 400);
    }

    const ip = clientIp(request);
    const ipk = rateLimitKey(ip);
    const day = todayDay();

    // Global daily circuit breaker (AI spend), checked before quotas.
    const g = await db.prepare(
      "SELECT COUNT(*) AS c FROM hustlekit_orders WHERE payment_id < 0 AND date(created_at) = date('now')"
    ).first().catch(() => null);
    if (g && Number(g.c) >= FREE_GLOBAL_DAILY_CAP) {
      return json({ ok: false, error: "free_daily_cap_reached" }, 503);
    }

    // Per-IP/64 daily quota — quota+1 is rejected here.
    await db.prepare(
      "CREATE TABLE IF NOT EXISTS hk_free_usage (ip_key TEXT NOT NULL, day TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (ip_key, day))"
    ).run().catch(() => {});
    const row = await db.prepare("SELECT n FROM hk_free_usage WHERE ip_key = ? AND day = ?")
      .bind(ipk, day).first().catch(() => null);
    if (row && Number(row.n) >= FREE_DAILY_PER_IP) {
      return json({ ok: false, error: "rate_limited", limit_per_day: FREE_DAILY_PER_IP }, 429);
    }
    await db.prepare(
      "INSERT INTO hk_free_usage (ip_key, day, n) VALUES (?, ?, 1) ON CONFLICT(ip_key, day) DO UPDATE SET n = n + 1"
    ).bind(ipk, day).run();

    // Per-email daily quota — the durable identity key.
    const e = await db.prepare(
      "SELECT COUNT(*) AS c FROM hustlekit_orders WHERE email = ? AND payment_id < 0 AND date(created_at) = date('now')"
    ).bind(email).first().catch(() => null);
    if (e && Number(e.c) >= FREE_DAILY_PER_EMAIL) {
      return json({ ok: false, error: "rate_limited", limit_per_day: FREE_DAILY_PER_EMAIL }, 429);
    }

    // Capture: join the brand list via the same double opt-in path as
    // /api/hustlekit/subscribe (pending + confirm email through the relay).
    const confirmToken = randomToken(32);
    const unsubToken = randomToken(32);
    const existing = await db.prepare("SELECT id, status FROM hustlekit_subscribers WHERE email = ?")
      .bind(email).first().catch(() => null);
    if (!existing) {
      await db.prepare(
        "INSERT INTO hustlekit_subscribers (email, status, confirm_token, unsub_token, source, ip, ip_key) VALUES (?, 'pending', ?, ?, 'free-playbook', ?, ?)"
      ).bind(email, confirmToken, unsubToken, ip, ipk).run().catch(() => {});
      await db.prepare(
        "INSERT OR IGNORE INTO subscribers_global (email, brand, status) VALUES (?, 'hustlekit', 'pending')"
      ).bind(email).run().catch(() => {});
      const relaySecret = env.HUSTLEKIT_RELAY_SECRET || "";
      if (relaySecret) {
        try {
          await fetch("https://mehyar.us/api/hustlekit/send-confirm", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer " + relaySecret },
            body: JSON.stringify({ email, token: confirmToken, unsub_token: unsubToken }),
          });
        } catch {}
      }
    }

    // The free order — 'paid' so the existing generate/status/deliverable
    // machinery treats it exactly like a checkout order.
    const token = randomToken(24);
    const syntheticPaymentId = -(Date.now() * 1000 + Math.floor(Math.random() * 1000));
    await db.prepare(
      "INSERT INTO hustlekit_orders (payment_id, product_id, email, inputs_json, status, access_token) VALUES (?, 'hustlekit-starter', ?, ?, 'paid', ?)"
    ).bind(syntheticPaymentId, email, JSON.stringify(inputs), token).run();

    return json({ ok: true, order_token: token });
  } catch (e) {
    console.error("hustlekit/free failed", e && e.message);
    return json({ ok: false, error: "free_failed" }, 500);
  }
}
