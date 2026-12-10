# n8n ↔ Brain Bridge — Spec (2026-12-06)

**Ordered by Larry, 2026-12-06 ~16:52 ET** ("that's the missing key that we've been missing this whole time"). Goal: goal_c583ce4bf21f (n8n agent team linking).

## The gap (verified live on the PC, 2026-12-06)
- The brain is Ollama on Larry's PC (LITREECEO): models at `C:\Users\litbi\.ollama\models` (litt-builder:8k default, litt-coder, litt-hermes-fast, litt-opencode, litt-tools).
- `OLLAMA_HOST=127.0.0.1:11434` — Ollama binds localhost only. Port 11434 also answers on the PC's Tailscale addresses (100.107.123.73). There is **no listener on the LAN address** (192.168.0.112) and none is to be added.
- n8n runs on Railway (cloud). From Railway it cannot see Tailscale addresses, so today n8n can exchange webhooks with LiTT but **cannot call the brain**. That is the missing link.

## The contract
- n8n reaches the brain through ONE bridge endpoint (HTTPS) that forwards to the Ollama API on the PC.
- Allowed paths only: `/api/tags`, `/api/generate`, `/api/chat`. Default model: `litt-builder:8k` (locked config; switching stays ask-first).
- **Inference only.** No shell, no file access, no system control through this bridge, ever.
- Auth, two layers: (1) Cloudflare Access service token on the bridge hostname; (2) a shared-secret header the PC-side forwarder checks. Secret lives in n8n's credential store and the PC's secure store — never in chat, never in a repo.
- Ollama's binding does not change. The LAN stays closed. Kill switch: stop the tunnel service on the PC and the bridge is gone.

## The route (Devin's lane — PC side)
PC-initiated outbound tunnel, the pattern Larry already approved for the sandbox work (Option C):
1. `cloudflared` on the PC as an auto-start service, outbound-only connection to Cloudflare.
2. Dedicated hostname (proposed: `brain.litlabs.net`) routed by the tunnel to `http://127.0.0.1:11434` on the PC.
3. Cloudflare Access policy on that hostname: service-token only (the token n8n presents).
4. PC-side check of the shared-secret header before forwarding (small local proxy if cloudflared alone cannot check it).

**Step 0 (Larry's standing restriction): verify the path before building on it** — once the tunnel is up, prove a call originating from the Railway side reaches the PC and returns, before any workflow depends on it.

Fallback if the tunnel route fails verification: Tailscale userspace networking in a Railway sidecar. Tailscale Funnel stays rejected (Larry's earlier ruling). No purchases; free tiers only.

## Larry's one batched hands step
Cloudflare is his dyingbreed account: approve the tunnel hostname + Access policy when Devin presents them (one sitting, alongside any other queued Cloudflare items).

## Proof of done (Coordinator's lane)
A new n8n workflow, "LiTT Brain — connection proof":
1. HTTP node → bridge `/api/tags` → returns the model list including litt-builder:8k.
2. HTTP node → bridge `/api/chat` with litt-builder:8k, one short prompt → a real generated answer in the execution log.
Both executions shown to Larry. Only then do real workflows get built on the bridge.

## What this unlocks
n8n stops being a message-passer and becomes an operator that can think with the house brain: workflows that draft, check, summarize, and route work using litt-builder, with the agents (Claude, Codex, Devin, Dot) sharing the same brain, the same repo, and the same .devin desk — instead of each running isolated tasks.
