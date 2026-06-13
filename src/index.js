/* ============================================================================
   AI Gateway — one small backend for all of Will's static front-ends.
   ----------------------------------------------------------------------------
   Build once, use many. A static page (no backend of its own) POSTs here; the
   gateway holds the Anthropic key server-side, enforces guardrails, forwards to
   Anthropic, and returns the response. New projects just add an entry to
   PROJECTS below and point their front-end at this URL.

   Security model (read this): the point of the gateway is that your Anthropic
   key never ships to a browser. But the endpoint is public, so the real
   spending backstop is NOT secrecy (a token baked into a static page is
   visible). It is, in order of importance:
     1. A hard monthly spend cap set in the Anthropic console. Non-negotiable.
     2. Per-IP daily rate limit (KV, below).
     3. Model + max_tokens allowlist (cheap calls only).
     4. Origin allowlist + a rotatable client token (stops casual abuse).

   Bindings / secrets (set in the Cloudflare dashboard or via wrangler):
     - ANTHROPIC_API_KEY  (secret)  your Anthropic key
     - CLIENT_TOKEN       (secret)  shared token the front-ends send
     - RL                 (KV)      optional; enables per-IP daily rate limiting
   ========================================================================== */

const PROJECTS = {
  "sardine-cpq": {
    allowedOrigins: [
      "http://localhost:8000",
      "https://projectsofwill.github.io",
      "null", // file:// pages send Origin: null
    ],
    allowedModels: ["claude-haiku-4-5-20251001"],
    maxTokens: 1500,
    dailyLimitPerIp: 100,
  },
  // Add future projects here, e.g.:
  // "my-next-tool": { allowedOrigins: [...], allowedModels: [...], maxTokens: 1024, dailyLimitPerIp: 200 },
};

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";

    if (req.method === "OPTIONS") return preflight(origin);
    if (req.method !== "POST") return json({ error: "POST only" }, 405, origin);

    let body;
    try { body = await req.json(); } catch { return json({ error: "invalid JSON" }, 400, origin); }

    const cfg = PROJECTS[body.project];
    if (!cfg) return json({ error: "unknown project" }, 400, origin);

    // 1. origin allowlist
    if (!cfg.allowedOrigins.includes(origin)) return json({ error: "origin not allowed" }, 403, origin);

    // 2. client token (soft gate; rotatable)
    const token = req.headers.get("X-Gateway-Token") || "";
    if (!env.CLIENT_TOKEN || token !== env.CLIENT_TOKEN) return json({ error: "unauthorized" }, 401, origin);

    // 3. model + token caps
    if (!cfg.allowedModels.includes(body.model)) return json({ error: "model not allowed" }, 400, origin);
    const maxTokens = Math.min(Number(body.max_tokens) || cfg.maxTokens, cfg.maxTokens);

    // 4. per-IP daily rate limit (only if a KV namespace named RL is bound)
    if (env.RL) {
      const ip = req.headers.get("CF-Connecting-IP") || "unknown";
      const day = new Date().toISOString().slice(0, 10);
      const key = `rl:${body.project}:${ip}:${day}`;
      const count = Number(await env.RL.get(key)) || 0;
      if (count >= cfg.dailyLimitPerIp) return json({ error: "daily rate limit reached" }, 429, origin);
      await env.RL.put(key, String(count + 1), { expirationTtl: 90000 });
    }

    if (!env.ANTHROPIC_API_KEY) return json({ error: "gateway not configured (missing ANTHROPIC_API_KEY)" }, 500, origin);

    // forward to Anthropic with the server-side key
    const upstream = await fetch(ANTHROPIC_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({ model: body.model, max_tokens: maxTokens, system: body.system, messages: body.messages }),
    });

    const text = await upstream.text();
    return new Response(text, { status: upstream.status, headers: { "Content-Type": "application/json", ...cors(origin) } });
  },
};

function cors(origin) {
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Gateway-Token",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}
function preflight(origin) { return new Response(null, { status: 204, headers: cors(origin) }); }
function json(obj, status, origin) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...cors(origin) } });
}
