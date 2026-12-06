import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccessUnavailable } from "../lib/auth.mjs";
import { createBridgeServer } from "../lib/proxy.mjs";

const SECRET = "s".repeat(48);

function makeConfig(overrides = {}) {
  return {
    secret: SECRET,
    accessTeamDomain: "bridge-proof.cloudflareaccess.com",
    accessAud: "aud-123",
    accessCertsUrl: "http://127.0.0.1:1/certs",
    upstream: "http://127.0.0.1:1",
    allowedModels: ["litt-builder:8k"],
    bindHost: "127.0.0.1",
    bindPort: 0,
    maxBodyBytes: 4096,
    maxQueue: 2,
    queueWaitMs: 2000,
    inferenceTimeoutMs: 2000,
    tagsTimeoutMs: 1000,
    rateLimitPerMinute: 1000,
    circuitFailureThreshold: 3,
    circuitCooldownMs: 30000,
    duplicateWindowMs: 5000,
    maxConcurrentInference: 1,
    ...overrides,
  };
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function rawRequest(port, { method = "GET", path = "/", headers = {}, body = null, signal } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, method, path, headers }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () =>
        resolve({
          status: response.statusCode,
          headers: response.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    request.on("error", reject);
    if (signal) {
      signal.addEventListener("abort", () => request.destroy(new Error("aborted")), { once: true });
    }
    if (body !== null) request.write(body);
    request.end();
  });
}

let tokenCounter = 0;
const authHeaders = (token) => ({
  "x-litt-bridge-secret": SECRET,
  "cf-access-jwt-assertion": token ?? `good-${++tokenCounter}`,
  "content-type": "application/json",
});

function chatBody(model = "litt-builder:8k", prompt = "ping") {
  return JSON.stringify({ model, stream: false, messages: [{ role: "user", content: prompt }] });
}

async function startUpstream(options = {}) {
  const state = { requests: [], delay: options.delay ?? 0, status: options.status ?? 200, aborted: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      state.requests.push({ path: req.url, body });
      if (state.status >= 500) {
        res.writeHead(state.status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "boom" }));
        return;
      }
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ models: [{ name: "litt-builder:8k" }] }));
        return;
      }
      if (body.stream === true) {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write('{"message":{"content":"a"},"done":false}\n');
        setTimeout(() => res.end('{"done":true}\n'), 30);
        return;
      }
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ model: body.model, message: { role: "assistant", content: "pong" }, done: true }));
      }, state.delay);
    });
    req.on("close", () => {
      if (!res.writableEnded) state.aborted += 1;
    });
  });
  const port = await listen(server);
  return { server, port, url: `http://127.0.0.1:${port}`, state };
}

async function startBridge(upstreamUrl, overrides = {}) {
  const logs = [];
  const server = createBridgeServer(makeConfig({ upstream: upstreamUrl, ...overrides }), {
    verifyAccess: async (token) =>
      token && !token.includes("forged")
        ? { ok: true }
        : { ok: false, code: "access_bad_signature" },
    log: (event) => logs.push(event),
  });
  const port = await listen(server);
  return { server, port, logs };
}

async function withServers(overrides, run) {
  const upstream = await startUpstream(overrides.upstream);
  const bridge = await startBridge(upstream.url, overrides.bridge);
  try {
    await run({ upstream, bridge });
  } finally {
    bridge.server.close();
    upstream.server.close();
  }
}

test("rejects a request with no shared secret", async () => {
  await withServers({}, async ({ bridge }) => {
    const response = await rawRequest(bridge.port, { path: "/api/tags" });
    assert.equal(response.status, 401);
    assert.deepEqual(JSON.parse(response.body), { error: "unauthorized" });
  });
});

test("rejects an invalid shared secret", async () => {
  await withServers({}, async ({ bridge }) => {
    const response = await rawRequest(bridge.port, {
      path: "/api/tags",
      headers: { "x-litt-bridge-secret": "w".repeat(48), "cf-access-jwt-assertion": "good" },
    });
    assert.equal(response.status, 401);
  });
});

test("rejects a missing or invalid Cloudflare Access assertion", async () => {
  await withServers({}, async ({ bridge }) => {
    const missing = await rawRequest(bridge.port, {
      path: "/api/tags",
      headers: { "x-litt-bridge-secret": SECRET },
    });
    assert.equal(missing.status, 401);

    const invalid = await rawRequest(bridge.port, {
      path: "/api/tags",
      headers: { "x-litt-bridge-secret": SECRET, "cf-access-jwt-assertion": "forged" },
    });
    assert.equal(invalid.status, 401);
  });
});

test("fails closed with 503 when the Access verifier is unavailable", async () => {
  const upstream = await startUpstream();
  const server = createBridgeServer(makeConfig({ upstream: upstream.url }), {
    verifyAccess: async () => {
      throw new AccessUnavailable("certs down");
    },
    log: () => {},
  });
  const port = await listen(server);
  try {
    const response = await rawRequest(port, { path: "/api/tags", headers: authHeaders() });
    assert.equal(response.status, 503);
    assert.deepEqual(JSON.parse(response.body), { error: "auth_unavailable" });
  } finally {
    server.close();
    upstream.server.close();
  }
});

test("rejects a replayed Access assertion", async () => {
  await withServers({}, async ({ bridge }) => {
    const token = "replay-token-fixed";
    const first = await rawRequest(bridge.port, { path: "/api/tags", headers: authHeaders(token) });
    const second = await rawRequest(bridge.port, { path: "/api/tags", headers: authHeaders(token) });
    assert.equal(first.status, 200);
    assert.equal(second.status, 401);
    assert.deepEqual(JSON.parse(second.body), { error: "unauthorized" });
  });
});

test("writes a secret-free heartbeat when configured", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-bridge-health-"));
  const healthFile = join(dir, "health.json");
  const upstream = await startUpstream();
  const bridge = await startBridge(upstream.url, { healthFile, heartbeatMs: 5000 });
  try {
    await new Promise((resolve) => setTimeout(resolve, 60));
    const initial = JSON.parse(readFileSync(healthFile, "utf8"));
    assert.equal(initial.service, "brain-bridge");
    assert.equal(initial.status, "operational");
    assert.equal(initial.requests, 0);
    assert.equal(readFileSync(healthFile, "utf8").includes(SECRET), false);

    await rawRequest(bridge.port, { path: "/api/tags", headers: authHeaders() });
    const after = JSON.parse(readFileSync(healthFile, "utf8"));
    assert.equal(after.requests, 1);
    assert.ok(after.checked_at);
  } finally {
    bridge.server.close();
    upstream.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serves /api/tags with both auth layers", async () => {
  await withServers({}, async ({ bridge }) => {
    const response = await rawRequest(bridge.port, { path: "/api/tags", headers: authHeaders() });
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), { models: [{ name: "litt-builder:8k" }] });
  });
});

test("blocks unauthorized endpoints and methods", async () => {
  await withServers({}, async ({ bridge, upstream }) => {
    const pull = await rawRequest(bridge.port, {
      method: "POST",
      path: "/api/pull",
      headers: authHeaders(),
      body: JSON.stringify({ model: "litt-builder:8k" }),
    });
    assert.equal(pull.status, 404);

    const postTags = await rawRequest(bridge.port, {
      method: "POST",
      path: "/api/tags",
      headers: authHeaders(),
      body: "{}",
    });
    assert.equal(postTags.status, 405);

    const getChat = await rawRequest(bridge.port, { path: "/api/chat", headers: authHeaders() });
    assert.equal(getChat.status, 405);
    assert.equal(upstream.state.requests.length, 0, "nothing may reach Ollama");
  });
});

test("rejects path traversal before it reaches the upstream", async () => {
  await withServers({}, async ({ bridge, upstream }) => {
    for (const path of ["/api/%2e%2e/admin", "/api/../api/tags", "/api//tags"]) {
      const response = await rawRequest(bridge.port, { path, headers: authHeaders() });
      assert.equal(response.status, 404, path);
    }
    assert.equal(upstream.state.requests.length, 0);
  });
});

test("rejects an unauthorized model", async () => {
  await withServers({}, async ({ bridge, upstream }) => {
    const response = await rawRequest(bridge.port, {
      method: "POST",
      path: "/api/chat",
      headers: authHeaders(),
      body: chatBody("litt-builder:16k"),
    });
    assert.equal(response.status, 403);
    assert.deepEqual(JSON.parse(response.body), { error: "model_not_allowed" });
    assert.equal(upstream.state.requests.length, 0);
  });
});

test("rejects an oversized request body", async () => {
  await withServers({ bridge: { maxBodyBytes: 1024 } }, async ({ bridge, upstream }) => {
    const response = await rawRequest(bridge.port, {
      method: "POST",
      path: "/api/chat",
      headers: authHeaders(),
      body: chatBody("litt-builder:8k", "x".repeat(2000)),
    });
    assert.equal(response.status, 413);
    assert.equal(upstream.state.requests.length, 0);
  });
});

test("rejects malformed JSON", async () => {
  await withServers({}, async ({ bridge }) => {
    const response = await rawRequest(bridge.port, {
      method: "POST",
      path: "/api/chat",
      headers: authHeaders(),
      body: "{not json",
    });
    assert.equal(response.status, 400);
  });
});

test("duplicate identical inference requests are refused", async () => {
  await withServers({}, async ({ bridge, upstream }) => {
    const body = chatBody("litt-builder:8k", "same prompt");
    const first = await rawRequest(bridge.port, {
      method: "POST",
      path: "/api/chat",
      headers: authHeaders(),
      body,
    });
    const second = await rawRequest(bridge.port, {
      method: "POST",
      path: "/api/chat",
      headers: authHeaders(),
      body,
    });
    assert.equal(first.status, 200);
    assert.equal(second.status, 409);
    assert.equal(upstream.state.requests.length, 1);
  });
});

test("serializes concurrent inference and bounds the queue", async () => {
  await withServers({ upstream: { delay: 150 } }, async ({ bridge }) => {
    const started = Date.now();
    const one = rawRequest(bridge.port, {
      method: "POST",
      path: "/api/chat",
      headers: authHeaders(),
      body: chatBody("litt-builder:8k", "one"),
    });
    const two = rawRequest(bridge.port, {
      method: "POST",
      path: "/api/chat",
      headers: authHeaders(),
      body: chatBody("litt-builder:8k", "two"),
    });
    const [a, b] = await Promise.all([one, two]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.ok(Date.now() - started >= 280, "the second inference must wait for the first");
  });
});

test("returns 429 when the bounded queue is full", async () => {
  await withServers({ upstream: { delay: 250 }, bridge: { maxQueue: 0 } }, async ({ bridge }) => {
    const first = rawRequest(bridge.port, {
      method: "POST",
      path: "/api/chat",
      headers: authHeaders(),
      body: chatBody("litt-builder:8k", "first"),
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const second = await rawRequest(bridge.port, {
      method: "POST",
      path: "/api/chat",
      headers: authHeaders(),
      body: chatBody("litt-builder:8k", "second"),
    });
    assert.equal(second.status, 429);
    assert.deepEqual(JSON.parse(second.body), { error: "busy" });
    assert.equal((await first).status, 200);
  });
});

test("cancels the upstream request when the client disconnects", async () => {
  await withServers({ upstream: { delay: 500 } }, async ({ bridge, upstream }) => {
    const controller = new AbortController();
    const pending = rawRequest(bridge.port, {
      method: "POST",
      path: "/api/chat",
      headers: authHeaders(),
      body: chatBody("litt-builder:8k", "cancel me"),
      signal: controller.signal,
    }).catch(() => "aborted");
    setTimeout(() => controller.abort(), 60);
    assert.equal(await pending, "aborted");
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.ok(upstream.state.aborted >= 1, "upstream connection must be torn down");
    assert.ok(
      bridge.logs.some((entry) => entry.reason === "client_cancelled"),
      JSON.stringify(bridge.logs),
    );

    // The bridge stays healthy after a cancellation.
    const healthy = await rawRequest(bridge.port, { path: "/api/tags", headers: authHeaders() });
    assert.equal(healthy.status, 200);
  });
});

test("passes streaming responses through", async () => {
  await withServers({}, async ({ bridge }) => {
    const response = await rawRequest(bridge.port, {
      method: "POST",
      path: "/api/chat",
      headers: authHeaders(),
      body: JSON.stringify({ model: "litt-builder:8k", stream: true, messages: [{ role: "user", content: "stream" }] }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers["content-type"], "application/x-ndjson");
    assert.match(response.body, /"content":"a"/);
    assert.match(response.body, /"done":true/);
  });
});

test("times out a slow inference with 504", async () => {
  await withServers({ upstream: { delay: 500 }, bridge: { inferenceTimeoutMs: 150 } }, async ({ bridge }) => {
    const response = await rawRequest(bridge.port, {
      method: "POST",
      path: "/api/chat",
      headers: authHeaders(),
      body: chatBody("litt-builder:8k", "slow"),
    });
    assert.equal(response.status, 504);
    assert.deepEqual(JSON.parse(response.body), { error: "inference_timeout" });
  });
});

test("reports an offline brain truthfully with 503", async () => {
  const upstream = await startUpstream();
  const url = upstream.url;
  upstream.server.close();
  const bridge = await startBridge(url);
  try {
    const response = await rawRequest(bridge.port, {
      method: "POST",
      path: "/api/chat",
      headers: authHeaders(),
      body: chatBody("litt-builder:8k", "offline"),
    });
    assert.equal(response.status, 503);
    assert.deepEqual(JSON.parse(response.body), { error: "brain_offline" });
  } finally {
    bridge.server.close();
  }
});

test("opens the circuit after repeated upstream failures", async () => {
  let clock = Date.now();
  const upstream = await startUpstream({ status: 500 });
  const logs = [];
  const server = createBridgeServer(makeConfig({ upstream: upstream.url }), {
    verifyAccess: async () => ({ ok: true }),
    log: (event) => logs.push(event),
    now: () => clock,
  });
  const port = await listen(server);
  try {
    for (let i = 0; i < 3; i += 1) {
      const response = await rawRequest(port, {
        method: "POST",
        path: "/api/chat",
        headers: authHeaders(),
        body: chatBody("litt-builder:8k", `failure-${i}`),
      });
      assert.equal(response.status, 500);
    }
    const blocked = await rawRequest(port, {
      method: "POST",
      path: "/api/chat",
      headers: authHeaders(),
      body: chatBody("litt-builder:8k", "after-failures"),
    });
    assert.equal(blocked.status, 503);
    assert.deepEqual(JSON.parse(blocked.body), { error: "brain_unavailable" });

    clock += 31000;
    upstream.state.status = 200;
    const recovered = await rawRequest(port, {
      method: "POST",
      path: "/api/chat",
      headers: authHeaders(),
      body: chatBody("litt-builder:8k", "recovered"),
    });
    assert.equal(recovered.status, 200);
  } finally {
    server.close();
    upstream.server.close();
  }
});

test("enforces the rate limit", async () => {
  await withServers({ bridge: { rateLimitPerMinute: 2 } }, async ({ bridge }) => {
    assert.equal((await rawRequest(bridge.port, { path: "/api/tags", headers: authHeaders() })).status, 200);
    assert.equal((await rawRequest(bridge.port, { path: "/api/tags", headers: authHeaders() })).status, 200);
    const blocked = await rawRequest(bridge.port, { path: "/api/tags", headers: authHeaders() });
    assert.equal(blocked.status, 429);
    assert.ok(blocked.headers["retry-after"]);
  });
});

test("never logs the shared secret or prompt content", async () => {
  await withServers({}, async ({ bridge }) => {
    await rawRequest(bridge.port, {
      method: "POST",
      path: "/api/chat",
      headers: authHeaders(),
      body: chatBody("litt-builder:8k", "PROMPT-CANARY-9137"),
    });
    await rawRequest(bridge.port, {
      method: "POST",
      path: "/api/chat",
      headers: { "x-litt-bridge-secret": "bad".repeat(16), "cf-access-jwt-assertion": "good" },
      body: chatBody("litt-builder:8k", "PROMPT-CANARY-9137"),
    });
    const serialized = JSON.stringify(bridge.logs);
    assert.equal(serialized.includes(SECRET), false, "secret leaked into logs");
    assert.equal(serialized.includes("PROMPT-CANARY-9137"), false, "prompt leaked into logs");
    assert.ok(bridge.logs.length >= 2);
  });
});
