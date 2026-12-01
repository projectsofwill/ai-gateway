import { webcrypto, timingSafeEqual } from "node:crypto";
import assert from "node:assert/strict";
if (!webcrypto.subtle.timingSafeEqual) webcrypto.subtle.timingSafeEqual = (a, b) => timingSafeEqual(Buffer.from(a), Buffer.from(b));
const sent = [];
globalThis.fetch = async (url, init) => { sent.push({ url, init }); return new Response('{"ok":true}', { status: 200 }); };
const { default: gw } = await import("../src/index.js");
const kv = () => { const m = new Map(); return { get: async k => m.get(k) ?? null, put: async (k, v) => m.set(k, v), m }; };
const ENV = () => ({ ANTHROPIC_API_KEY: "k-default", CLIENT_TOKEN: "ct", ANTHROPIC_API_KEY_MB: "k-mb", MB_DEVICE_TOKEN: "dev-tok", RL: kv() });
const call = (body, { origin, token, env = ENV(), method = "POST", raw } = {}) => {
  const h = { "Content-Type": "application/json" }; if (origin !== undefined) h.Origin = origin; if (token) h["X-Gateway-Token"] = token;
  return gw.fetch(new Request("https://gw.test/", { method, headers: h, body: method === "POST" ? (raw ?? JSON.stringify(body)) : undefined }), env);
};
const mb = (extra = {}) => ({ project: "mandarin-blueprint", model: "claude-haiku-5-5", max_tokens: 99999, system: "s", messages: [{ role: "user", content: "hi" }], ...extra });
let r, n = 0; const ok = (c, m) => { assert.ok(c, m); n++; };
// sardine unchanged
r = await call({ project: "sardine-cpq", model: "claude-haiku-4-5-20251001", messages: [] }, { origin: "https://projectsofwill.github.io", token: "ct" });
ok(r.status === 200 && JSON.parse(sent.at(-1).init.body).max_tokens === 1500 && sent.at(-1).init.headers["x-api-key"] === "k-default", "sardine forwards with default key");
r = await call({ project: "sardine-cpq", model: "claude-haiku-4-5-20251001", messages: [], thinking: { type: "adaptive" } }, { origin: "null", token: "ct" });
ok(r.status === 200 && !("thinking" in JSON.parse(sent.at(-1).init.body)), "sardine ignores thinking (unchanged)");
r = await call({ project: "sardine-cpq", model: "claude-haiku-4-5-20251001" }, { origin: "", token: "ct" }); ok(r.status === 403, "sardine rejects no-origin");
r = await call({ project: "sardine-cpq", model: "claude-haiku-4-5-20251001" }, { origin: "null", token: "dev-tok" }); ok(r.status === 401, "sardine rejects MB token");
// mandarin-blueprint
const before = sent.length;
r = await call(mb({ thinking: { type: "disabled" }, output_config: { effort: "low" } }), { token: "dev-tok" });
const fwd = JSON.parse(sent.at(-1).init.body);
ok(r.status === 200 && sent.length === before + 1, "mb ok with no Origin");
ok(sent.at(-1).init.headers["x-api-key"] === "k-mb", "mb uses its own key");
ok(fwd.max_tokens === 4096 && fwd.thinking.type === "disabled" && fwd.output_config.effort === "low", "caps + thinking/effort forwarded");
r = await call(mb(), { token: "ct" }); ok(r.status === 401, "mb rejects shared CLIENT_TOKEN");
r = await call(mb(), {}); ok(r.status === 401, "mb rejects missing token");
r = await call(mb(), { origin: "https://evil.example", token: "dev-tok" }); ok(r.status === 403, "mb rejects browser origin");
r = await call(mb({ model: "claude-opus-5-5" }), { token: "dev-tok" }); ok(r.status === 400, "mb rejects other model");
r = await call(mb({ thinking: { type: "enabled", budget_tokens: 5000 } }), { token: "dev-tok" }); ok(r.status === 400, "mb rejects budget thinking");
r = await call(mb({ thinking: { type: "adaptive", display: "summarized" } }), { token: "dev-tok" }); ok(r.status === 400, "mb rejects extra thinking fields");
r = await call(mb({ output_config: { effort: "max" } }), { token: "dev-tok" }); ok(r.status === 400, "mb rejects effort max");
r = await call(mb({ output_config: { effort: "low", format: {} } }), { token: "dev-tok" }); ok(r.status === 400, "mb rejects extra output_config fields");
r = await call(mb({ messages: [{ role: "user", content: "字".repeat(11000) }] }), { token: "dev-tok" }); ok(r.status === 413, "mb byte cap counts UTF-8 bytes (33KB of hanzi)");
const e1 = ENV(); delete e1.RL; r = await call(mb(), { token: "dev-tok", env: e1 }); ok(r.status === 500, "mb fails closed without RL");
const e2 = ENV(); delete e2.ANTHROPIC_API_KEY_MB; r = await call(mb(), { token: "dev-tok", env: e2 }); ok(r.status === 500, "mb fails closed without its key (no fallback to default key)");
const e3 = ENV(); for (let i = 0; i < 300; i++) await call(mb(), { token: "dev-tok", env: e3 });
r = await call(mb(), { token: "dev-tok", env: e3 }); ok(r.status === 429, "mb daily cap 300");
ok([...e3.RL.m.keys()].every(k => !k.includes("dev-tok")), "token never stored in KV key");
r = await call({ project: "__proto__", model: "x" }, { token: "ct" }); ok(r.status === 400, "prototype project name rejected");
r = await call(null, { method: "GET" }); ok(r.status === 405, "GET still 405");

// gate fixes
r = await call(mb({ messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: "https://x/y.png" } }] }] }), { token: "dev-tok" }); ok(r.status === 400, "mb rejects image content");
r = await call(mb({ messages: [{ role: "user", content: "hi", cache_control: { type: "ephemeral" } }] }), { token: "dev-tok" }); ok(r.status === 400, "mb rejects extra message fields");
r = await call(mb({ system: [{ type: "text", text: "s" }] }), { token: "dev-tok" }); ok(r.status === 400, "mb rejects non-string system");
r = await call(mb({ messages: [] }), { token: "dev-tok" }); ok(r.status === 400, "mb rejects empty messages");
r = await call(mb({ max_tokens: -5 }), { token: "dev-tok" }); ok(r.status === 200 && JSON.parse(sent.at(-1).init.body).max_tokens === 4096, "negative max_tokens -> cap");
r = await call(mb({ max_tokens: 100.7 }), { token: "dev-tok" }); ok(JSON.parse(sent.at(-1).init.body).max_tokens === 100, "fractional max_tokens floored");
const e4 = ENV(); e4.RL.put = async () => { throw new Error("429 write throttled"); };
r = await call(mb(), { token: "dev-tok", env: e4 }); ok(r.status === 200, "KV write throttle does not fail the request");
r = await call(null, { raw: "null", token: "ct" }); ok(r.status === 400, "JSON null -> 400");
r = await call({ project: 5 }, { token: "ct" }); ok(r.status === 400, "non-string project -> 400");
r = await gw.fetch(new Request("https://gw.test/", { method: "POST", headers: { "Content-Length": "999999" }, body: "{}" }), ENV()); ok(r.status === 413, "declared oversize rejected before read");
r = await call({ project: "sardine-cpq", model: "claude-haiku-4-5-20251001", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }, { origin: "null", token: "ct" }); ok(r.status === 200, "sardine still accepts block content (unchanged)");
console.log(`PASS ${n} checks`);
