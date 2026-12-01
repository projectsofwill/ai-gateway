/* ============================================================================
   AI Gateway — one small backend for all of Will's front-ends.
   ----------------------------------------------------------------------------
   Build once, use many. A front-end with no backend of its own (a static page,
   or a native app) POSTs here; the gateway holds the Anthropic key server-side,
   enforces guardrails, forwards to Anthropic, and returns the response. New
   projects just add an entry to PROJECTS below and point their front-end at
   this URL.

   Security model (read this): the point of the gateway is that your Anthropic
   key never ships to a client. But the endpoint is public, so the real
   spending backstop is NOT secrecy. It is, in order of importance:
     1. A hard monthly spend cap set in the Anthropic console. Non-negotiable.
        Caps apply per WORKSPACE, not per key: a project that needs its own cap
        uses its own key (apiKeySecret) created in its own capped workspace.
     2. A daily rate limit (KV, below): per IP, or per client token.
     3. Model + max_tokens (+ thinking/effort, + request size) allowlist.
     4. Origin allowlist + a rotatable client token (stops casual abuse).

   Bindings / secrets (set in the Cloudflare dashboard or via wrangler):
     - ANTHROPIC_API_KEY  (secret)  default Anthropic key
     - CLIENT_TOKEN       (secret)  default shared token the front-ends send
     - RL                 (KV)      daily rate limiting; optional unless a
                                    project sets requireRateLimit
     - per-project secrets named by tokenSecret / apiKeySecret (see PROJECTS)

   mandarin-blueprint needs, before it will serve: ANTHROPIC_API_KEY_MB (a key in
   its own Anthropic workspace with a monthly spend limit), MB_DEVICE_TOKEN (a
   long random string), and the RL KV namespace bound.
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
  "mandarin-blueprint": {
    // Personal iOS study app. A native app sends no Origin header, so "" (no
    // Origin) is the only origin allowed: browsers always send one on a
    // cross-origin POST, so web pages can't use this project. The real gate is
    // MB_DEVICE_TOKEN, which the user types into the app once (stored in the iOS
    // Keychain, never in the app binary); the caps below bound the damage if it
    // leaks. ANTHROPIC_API_KEY_MB lives in its own capped Anthropic workspace:
    // that spend limit is the real ceiling (the KV count below is approximate).
    allowedOrigins: [""],
    tokenSecret: "MB_DEVICE_TOKEN",
    apiKeySecret: "ANTHROPIC_API_KEY_MB",
    allowedModels: ["claude-haiku-5-5"],
    maxTokens: 4096,
    allowedThinking: ["adaptive", "disabled"], // Haiku 5.5: disabled is valid at effort low/medium
    allowedEffort: ["low", "medium"],
    maxBodyBytes: 32768,
    textOnly: true,         // system = string, messages = user/assistant text only (no images,
                            // documents, file refs or cache_control: they'd escape the byte cap)
    dailyLimit: 300,        // requests per token per UTC day
    rateLimitBy: "token",   // a phone's IP changes; the token is stable
    requireRateLimit: true, // refuse to serve if the RL namespace isn't bound
  },
  // Add future projects here, e.g.:
  // "my-next-tool": { allowedOrigins: [...], allowedModels: [...], maxTokens: 1024, dailyLimitPerIp: 200 },
};

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const DEFAULT_MAX_BODY = 65536;
const MAX_READ = 65536; // largest body any project accepts

export default {
  async fetch(req, env) {
    const origin = req.headers.get("Origin") || "";

    if (req.method === "OPTIONS") return preflight(origin);
    if (req.method !== "POST") return json({ error: "POST only" }, 405, origin);

    // Refuse oversized bodies before reading them (declared size), then re-check the real size.
    const declared = Number(req.headers.get("Content-Length"));
    if (declared > MAX_READ) return json({ error: "request too large" }, 413, origin);
    let raw, body;
    try { raw = await req.text(); body = JSON.parse(raw); } catch { return json({ error: "invalid JSON" }, 400, origin); }
    if (!body || typeof body !== "object" || typeof body.project !== "string") {
      return json({ error: "invalid request" }, 400, origin);
    }

    const cfg = Object.prototype.hasOwnProperty.call(PROJECTS, body.project) ? PROJECTS[body.project] : null;
    if (!cfg) return json({ error: "unknown project" }, 400, origin);
    if (new TextEncoder().encode(raw).length > (cfg.maxBodyBytes || DEFAULT_MAX_BODY)) {
      return json({ error: "request too large" }, 413, origin);
    }

    // 1. origin allowlist
    if (!cfg.allowedOrigins.includes(origin)) return json({ error: "origin not allowed" }, 403, origin);

    // 2. client token (soft gate; rotatable). Each project can have its own.
    const expected = env[cfg.tokenSecret || "CLIENT_TOKEN"];
    const token = req.headers.get("X-Gateway-Token") || "";
    if (!expected || !(await sameSecret(token, expected))) return json({ error: "unauthorized" }, 401, origin);

    // 3. model + token caps
    if (!cfg.allowedModels.includes(body.model)) return json({ error: "model not allowed" }, 400, origin);
    const asked = Math.floor(Number(body.max_tokens));
    const maxTokens = asked >= 1 ? Math.min(asked, cfg.maxTokens) : cfg.maxTokens;
    if (cfg.textOnly && !isTextOnly(body)) return json({ error: "text-only project: plain string content only" }, 400, origin);
    const forward = { model: body.model, max_tokens: maxTokens, system: body.system, messages: body.messages };

    // 3b. thinking + effort, only for projects that allow them (others: ignored, as before)
    if (cfg.allowedThinking && body.thinking !== undefined) {
      const type = body.thinking && body.thinking.type;
      if (!cfg.allowedThinking.includes(type) || Object.keys(body.thinking).length !== 1) {
        return json({ error: "thinking not allowed" }, 400, origin);
      }
      forward.thinking = { type };
    }
    if (cfg.allowedEffort && body.output_config !== undefined) {
      const effort = body.output_config && body.output_config.effort;
      if (!cfg.allowedEffort.includes(effort) || Object.keys(body.output_config).length !== 1) {
        return json({ error: "output_config not allowed" }, 400, origin);
      }
      forward.output_config = { effort };
    }

    // 4. daily rate limit, per IP (default) or per token (stored as a hash, never the token)
    if (env.RL) {
      const who = cfg.rateLimitBy === "token" ? `t:${await sha256(token)}` : (req.headers.get("CF-Connecting-IP") || "unknown");
      const day = new Date().toISOString().slice(0, 10);
      const key = `rl:${body.project}:${who}:${day}`;
      const limit = cfg.dailyLimit || cfg.dailyLimitPerIp;
      const count = Number(await env.RL.get(key)) || 0;
      if (count >= limit) return json({ error: "daily rate limit reached" }, 429, origin);
      // Best effort: KV allows ~1 write/sec per key and isn't atomic, so the count is approximate.
      // A rejected write must not fail the request; the Anthropic workspace cap is the hard limit.
      try { await env.RL.put(key, String(count + 1), { expirationTtl: 90000 }); } catch { /* throttled */ }
    } else if (cfg.requireRateLimit) {
      return json({ error: "gateway not configured (rate limit store missing)" }, 500, origin);
    }

    const apiKey = env[cfg.apiKeySecret || "ANTHROPIC_API_KEY"];
    if (!apiKey) return json({ error: "gateway not configured (missing API key)" }, 500, origin);

    // forward to Anthropic with the server-side key
    const upstream = await fetch(ANTHROPIC_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(forward),
    });

    const text = await upstream.text();
    return new Response(text, { status: upstream.status, headers: { "Content-Type": "application/json", ...cors(origin) } });
  },
};

function isTextOnly(body) {
  if (body.system !== undefined && typeof body.system !== "string") return false;
  if (!Array.isArray(body.messages) || body.messages.length === 0) return false;
  return body.messages.every((m) => m && typeof m === "object" && Object.keys(m).length === 2
    && (m.role === "user" || m.role === "assistant") && typeof m.content === "string");
}
async function sha256(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}
// Constant-time compare: hash both sides to equal length first.
async function sameSecret(a, b) {
  const [ha, hb] = await Promise.all([a, b].map((s) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
  return crypto.subtle.timingSafeEqual(ha, hb);
}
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
