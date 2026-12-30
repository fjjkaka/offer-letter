/* Relays the offer-letter page's notifications to ntfy.sh.

   Since 16 December 2026 ntfy.sh refuses publishes from other websites' pages
   (403 "blocked"), but still allows them from servers. The page posts JSON here
   as text/plain, so the browser needs no preflight.

   Origin can be forged outside a browser, so the field checks and the limits
   below, not the origin check, are what bound abuse. */
import { DurableObject } from "cloudflare:workers";

const TAGS = ["envelope", "round_pushpin", "tada", "slightly_smiling_face", "calendar", "white_check_mark"];
const MAX_BODY = 4000;

const text = (v, max) => typeof v === "string" && v.trim() !== "" && v.length <= max;

function validNote(b) {
  if (!b || typeof b !== "object") return null;
  if (typeof b.topic !== "string" || !/^[-_A-Za-z0-9]{6,64}$/.test(b.topic)) return null;
  if (!text(b.title, 150) || !text(b.message, 1000)) return null;
  if (!Array.isArray(b.tags) || b.tags.length > 3 || !b.tags.every(t => TAGS.includes(t))) return null;
  const priority = b.priority ?? 3;
  if (!Number.isInteger(priority) || priority < 1 || priority > 5) return null;
  const note = { topic: b.topic, title: b.title, message: b.message, tags: b.tags, priority };
  if (b.click !== undefined) {
    if (typeof b.click !== "string" || !/^https:\/\/maps\.google\.com\/\?q=-?[\d.]+,-?[\d.]+$/.test(b.click)) return null;
    note.click = b.click;
  }
  return note;
}

/* One instance counts everything, so the caps hold exactly under a burst. */
export class Limiter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS hits (k TEXT PRIMARY KEY, n INTEGER NOT NULL, exp INTEGER NOT NULL)");
  }

  /* limits: [[key, cap, expiry in ms]]. Counts the hit only if every cap allows it. */
  take(limits) {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM hits WHERE exp <= ?", Date.now());
    for (const [k, cap] of limits) {
      const row = sql.exec("SELECT n FROM hits WHERE k = ?", k).toArray()[0];
      if (row && row.n >= cap) return false;
    }
    for (const [k, , exp] of limits) {
      sql.exec("INSERT INTO hits VALUES (?, 1, ?) ON CONFLICT (k) DO UPDATE SET n = n + 1", k, exp);
    }
    return true;
  }
}

/* Workers share outgoing IPs, and ntfy.sh limits anonymous publishes per IP, so a
   429 here is often someone else's traffic: wait and try again. The optional secret
   NTFY_TOKEN (an ntfy.sh access token) uses that account's own limit instead. */
async function deliver(note, env) {
  const waits = [500, 1000, 2000, 4000, 8000];
  for (let tries = 1; ; tries++) {
    const res = await fetch("https://ntfy.sh/", {
      method: "POST",
      headers: env.NTFY_TOKEN ? { Authorization: `Bearer ${env.NTFY_TOKEN}` } : {},
      body: JSON.stringify(note),
    }).catch(() => null);
    const out = await res?.json().catch(() => null);
    if (res?.ok) return { status: res.status, id: out?.id, tries };
    const status = res?.status ?? 0;
    console.warn(`ntfy refused, try ${tries}: ${status} ${out?.code ?? ""} ${out?.error ?? ""}`);
    if ((status && status !== 429 && status < 500) || tries > waits.length) return { status, tries };
    await new Promise(r => setTimeout(r, waits[tries - 1]));
  }
}

export default {
  async fetch(req, env, ctx) {
    const origin = req.headers.get("Origin");
    const headers = { "Content-Type": "application/json", Vary: "Origin" };
    const reply = (status, body) => new Response(JSON.stringify(body), { status, headers });

    if (origin !== env.ALLOWED_ORIGIN) return reply(403, { error: "origin not allowed" });
    headers["Access-Control-Allow-Origin"] = origin;
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { ...headers, "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type" } });
    }
    if (req.method !== "POST") return reply(405, { error: "POST only" });
    if (Number(req.headers.get("Content-Length")) > MAX_BODY) return reply(413, { error: "too large" });

    let note = null;
    try { note = validNote(JSON.parse(await req.text())); } catch {}
    if (!note) return reply(400, { error: "invalid notification" });

    const now = Date.now(), minute = Math.floor(now / 6e4), day = Math.floor(now / 864e5);
    const ip = req.headers.get("CF-Connecting-IP") || "unknown";
    try {
      const ok = await env.LIMITER.get(env.LIMITER.idFromName("all")).take([
        [`m:${ip}:${minute}`, Number(env.PER_IP_MINUTE), (minute + 1) * 6e4],
        [`d:${ip}:${day}`, Number(env.PER_IP_DAILY), (day + 1) * 864e5],
        [`all:${day}`, Number(env.GLOBAL_DAILY), (day + 1) * 864e5],
      ]);
      if (!ok) return reply(429, { error: "too many notifications" });
    } catch (e) {
      console.error("limiter failed", e);
      return reply(503, { error: "try again" });
    }

    // waitUntil: finish delivering even if she closes the page meanwhile.
    const job = deliver(note, env);
    ctx.waitUntil(job);
    const { status, id, tries } = await job;
    if (status !== 200) return reply(502, { error: "ntfy did not accept it", ntfyStatus: status, tries });
    return reply(200, { ok: true, ntfyStatus: status, id, tries });
  },
};
