# AI Gateway

One small Cloudflare Worker that proxies the Anthropic API for any of my static, no-backend front-ends. **Build once, use many.** A static page POSTs here; the gateway holds the Anthropic key server-side, enforces guardrails, and forwards to Anthropic. New tools just add a project entry and point at this URL. No key ever ships to a browser.

## Why this exists

A standalone browser tool can't safely hold an API key (anyone can read it in DevTools). The fix is a tiny backend that holds the key. This is that backend, made reusable across projects.

## Security model (read first)

The gateway is a **public** endpoint, so the protection is not secrecy. It is, in order:

1. **A hard monthly spend cap in the Anthropic console.** Set this first. It is the backstop that caps your worst case. (Anthropic console → Settings → Limits → monthly spend limit.)
2. **Per-IP daily rate limit** (KV namespace `RL`).
3. **Model + max_tokens allowlist** per project (cheap Haiku calls only).
4. **Origin allowlist + a rotatable client token** (stops casual abuse; the token is visible in a static page, so it's a soft gate, not a vault).

With 1–3 in place, even a determined abuser is capped at a known ceiling.

## Deploy — Dashboard path (no local tooling needed)

This machine has no Node, so use the Cloudflare dashboard. ~10 minutes.

1. Create a free Cloudflare account at dash.cloudflare.com.
2. **Workers & Pages → Create → Worker.** Name it `ai-gateway`. Deploy the starter, then **Edit code**.
3. Delete the starter code, paste the entire contents of [`src/index.js`](src/index.js), and **Deploy**.
4. **Settings → Variables and Secrets → add:**
   - `ANTHROPIC_API_KEY` = your Anthropic key (mark as **Secret / Encrypt**).
   - `CLIENT_TOKEN` = a long random string you make up (mark as Secret). Front-ends send this.
5. **Rate limiting (recommended):** Storage & Databases → **KV → Create namespace** (name it anything). Then Worker → Settings → Bindings → **Add → KV namespace**, variable name **`RL`**, pick that namespace. Redeploy. (Skip this and the gateway still works, just without per-IP limits.)
6. **Set the Anthropic monthly spend cap** (step 1 above) if you haven't.

Your endpoint is `https://ai-gateway.<your-subdomain>.workers.dev`.

## Deploy — CLI path (if you install Node + wrangler)

```
npm install
npx wrangler kv namespace create RL      # paste the id into wrangler.toml, uncomment the block
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler secret put CLIENT_TOKEN
npx wrangler deploy
```

## Add a new project

Edit the `PROJECTS` map in [`src/index.js`](src/index.js):

```js
"my-next-tool": {
  allowedOrigins: ["https://you.github.io", "http://localhost:8000", "null"],
  allowedModels: ["claude-haiku-4-5-20251001"],
  maxTokens: 1024,
  dailyLimitPerIp: 200,
},
```

Redeploy (paste again in the dashboard, or `wrangler deploy`). That's the whole "use many" step.

## Call it from a front-end

```js
const res = await fetch("https://ai-gateway.<your-subdomain>.workers.dev", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-Gateway-Token": "<CLIENT_TOKEN>" },
  body: JSON.stringify({
    project: "sardine-cpq",
    model: "claude-haiku-4-5-20251001",
    max_tokens: 1024,
    system: "You are…",
    messages: [{ role: "user", content: "…" }],
  }),
});
const data = await res.json();           // same shape as Anthropic's /v1/messages response
const text = data.content.filter(b => b.type === "text").map(b => b.text).join("\n");
```

Sardine CPQ is already wired for this: set `GATEWAY` in its `config.js` (url + token) and the AI edges route through the gateway, so visitors need no key.

## Files

| File | What it is |
|---|---|
| `src/index.js` | The Worker. Paste-ready for the dashboard. |
| `wrangler.toml` | Config for the CLI path only. |
| `.dev.vars.example` | Template for local secrets (`wrangler dev`). |
| `package.json` | Scripts + wrangler dev dependency (CLI path). |
