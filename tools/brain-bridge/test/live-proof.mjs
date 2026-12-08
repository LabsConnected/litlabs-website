/**
 * Live end-to-end proof for the Brain Bridge.
 *
 *   node tools/brain-bridge/test/live-proof.mjs
 *
 * Runs the real proxy on 127.0.0.1:11435 against the real Ollama daemon
 * (127.0.0.1:11434) with real RS256 Access assertions minted from a throwaway
 * key and served from a local certs endpoint. Nothing is mocked: every PASS is
 * a real HTTP round trip through both auth layers to litt-builder:8k.
 */

import http from "node:http";
import { randomBytes, generateKeyPairSync, sign } from "node:crypto";
import { startBridge } from "../server.mjs";

const PORT = Number(process.env.PROOF_PORT || 11435);
const TEAM = "bridge-proof.local";
const AUD = "proof-aud";
const SECRET = randomBytes(32).toString("hex");

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

function b64url(value) {
  return Buffer.from(value).toString("base64url");
}

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const kid = "proof-kid";
const jwks = {
  keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }],
};

function mintJwt(overrides = {}, key = privateKey, keyId = kid) {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    aud: AUD,
    iss: `https://${TEAM}`,
    sub: "proof-service-token",
    iat: now,
    nbf: now,
    exp: now + 600,
    jti: randomBytes(12).toString("hex"),
    ...overrides,
  };
  const header = b64url(JSON.stringify({ alg: "RS256", kid: keyId, typ: "JWT" }));
  const payload = b64url(JSON.stringify(claims));
  const signature = sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), key);
  return `${header}.${payload}.${signature.toString("base64url")}`;
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

function request({ method = "GET", path = "/", headers = {}, body = null, signal } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const req = http.request(
      { host: "127.0.0.1", port: PORT, method, path, headers },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
            ms: Date.now() - started,
          }),
        );
      },
    );
    req.on("error", reject);
    if (signal) signal.addEventListener("abort", () => req.destroy(new Error("aborted")), { once: true });
    if (body !== null) req.write(body);
    req.end();
  });
}

function directChat(content, numPredict = 4) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const payload = JSON.stringify({
      model: "litt-builder:8k",
      stream: false,
      options: { num_predict: numPredict },
      messages: [{ role: "user", content }],
    });
    const req = http.request(
      {
        host: "127.0.0.1",
        port: 11434,
        method: "POST",
        path: "/api/chat",
        headers: { "content-type": "application/json" },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode, ms: Date.now() - started, text: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

const auth = () => ({
  "x-litt-bridge-secret": SECRET,
  "cf-access-jwt-assertion": mintJwt(),
  "content-type": "application/json",
});

const chat = (content, overrides = {}) =>
  JSON.stringify({
    model: "litt-builder:8k",
    stream: false,
    options: { num_predict: 12, temperature: 0 },
    messages: [{ role: "user", content }],
    ...overrides,
  });

async function main() {
  const jwksServer = http.createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(jwks));
  });
  const jwksPort = await listen(jwksServer);

  const { server } = await startBridge(
    {
      BRIDGE_SECRET: SECRET,
      ACCESS_TEAM_DOMAIN: TEAM,
      ACCESS_AUD: AUD,
      ACCESS_CERTS_URL: `http://127.0.0.1:${jwksPort}/certs`,
      UPSTREAM_URL: "http://127.0.0.1:11434",
      BRIDGE_BIND_PORT: String(PORT),
      BRIDGE_MAX_QUEUE: "2",
      BRIDGE_DUPLICATE_WINDOW_MS: "0",
      BRIDGE_RATE_LIMIT_PER_MIN: "600",
      BRIDGE_INFERENCE_TIMEOUT_MS: "240000",
    },
    { log: () => {} },
  );

  try {
    // ── Auth: both layers enforced ────────────────────────────────
    const noSecret = await request({ path: "/api/tags" });
    record("missing shared secret rejected", noSecret.status === 401, `status ${noSecret.status}`);

    const badSecret = await request({
      path: "/api/tags",
      headers: { "x-litt-bridge-secret": "not-the-secret".padEnd(48, "x") },
    });
    record("invalid shared secret rejected", badSecret.status === 401, `status ${badSecret.status}`);

    const noJwt = await request({
      path: "/api/tags",
      headers: { "x-litt-bridge-secret": SECRET },
    });
    record("missing Access assertion rejected", noJwt.status === 401, `status ${noJwt.status}`);

    const attacker = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const forged = await request({
      path: "/api/tags",
      headers: {
        "x-litt-bridge-secret": SECRET,
        "cf-access-jwt-assertion": mintJwt({}, attacker.privateKey),
      },
    });
    record("forged Access assertion rejected", forged.status === 401, `status ${forged.status}`);

    const expired = await request({
      path: "/api/tags",
      headers: {
        "x-litt-bridge-secret": SECRET,
        "cf-access-jwt-assertion": mintJwt({ exp: Math.floor(Date.now() / 1000) - 30 }),
      },
    });
    record("expired Access assertion rejected", expired.status === 401, `status ${expired.status}`);

    const replayToken = mintJwt();
    const replayFirst = await request({
      path: "/api/tags",
      headers: { "x-litt-bridge-secret": SECRET, "cf-access-jwt-assertion": replayToken },
    });
    const replaySecond = await request({
      path: "/api/tags",
      headers: { "x-litt-bridge-secret": SECRET, "cf-access-jwt-assertion": replayToken },
    });
    record(
      "replayed Access assertion rejected",
      replayFirst.status === 200 && replaySecond.status === 401,
      `first=${replayFirst.status} replay=${replaySecond.status}`,
    );

    // ── Model discovery ───────────────────────────────────────────
    const tags = await request({ path: "/api/tags", headers: auth() });
    let models = [];
    try {
      models = JSON.parse(tags.text).models?.map((m) => m.name) ?? [];
    } catch {
      models = [];
    }
    record(
      "GET /api/tags through bridge",
      tags.status === 200 && models.includes("litt-builder:8k"),
      `${tags.status}, ${models.length} models, ${tags.ms}ms`,
    );

    // ── Real inference ────────────────────────────────────────────
    const chatResponse = await request({
      method: "POST",
      path: "/api/chat",
      headers: auth(),
      body: chat("Reply with exactly the word: pong"),
    });
    let chatJson = null;
    try {
      chatJson = JSON.parse(chatResponse.text);
    } catch {
      chatJson = null;
    }
    const content = chatJson?.message?.content ?? "";
    record(
      "real litt-builder:8k inference",
      chatResponse.status === 200 && content.trim().length > 0,
      `${chatResponse.status}, ${chatResponse.ms}ms, chars=${content.length}, sample=${JSON.stringify(content.slice(0, 60))}`,
    );

    const generateResponse = await request({
      method: "POST",
      path: "/api/generate",
      headers: auth(),
      body: JSON.stringify({
        model: "litt-builder:8k",
        prompt: "Say OK",
        stream: false,
        options: { num_predict: 8 },
      }),
    });
    let generateJson = null;
    try {
      generateJson = JSON.parse(generateResponse.text);
    } catch {
      generateJson = null;
    }
    record(
      "real /api/generate inference",
      generateResponse.status === 200 && (generateJson?.response ?? "").trim().length > 0,
      `${generateResponse.status}, ${generateResponse.ms}ms`,
    );

    // ── Policy rejections at the live edge ────────────────────────
    const wrongModel = await request({
      method: "POST",
      path: "/api/chat",
      headers: auth(),
      body: chat("hi", { model: "litt-builder:16k" }),
    });
    record("unauthorized model blocked", wrongModel.status === 403, `status ${wrongModel.status}`);

    const pull = await request({
      method: "POST",
      path: "/api/pull",
      headers: auth(),
      body: JSON.stringify({ model: "litt-builder:8k" }),
    });
    record("model mutation endpoint blocked", pull.status === 404, `status ${pull.status}`);

    const traversal = await request({ path: "/api/%2e%2e/admin", headers: auth() });
    record("path traversal blocked", traversal.status === 404, `status ${traversal.status}`);

    const oversized = await request({
      method: "POST",
      path: "/api/chat",
      headers: auth(),
      body: chat("x".repeat(300000)),
    });
    record("oversized request rejected", oversized.status === 413, `status ${oversized.status}`);

    // ── Streaming ─────────────────────────────────────────────────
    const streamed = await request({
      method: "POST",
      path: "/api/chat",
      headers: auth(),
      body: chat("Count: one", { stream: true, options: { num_predict: 10 } }),
    });
    const lines = streamed.text.split("\n").filter(Boolean);
    const streamedContent = lines.some((line) => {
      try {
        return (JSON.parse(line)?.message?.content ?? "").length > 0;
      } catch {
        return false;
      }
    });
    record(
      "streaming passthrough",
      streamed.status === 200 && streamedContent,
      `${streamed.status}, ${lines.length} NDJSON lines`,
    );

    // ── Concurrency: bounded to one ───────────────────────────────
    const started = Date.now();
    const [first, second] = await Promise.all([
      request({ method: "POST", path: "/api/chat", headers: auth(), body: chat("Say A") }),
      request({ method: "POST", path: "/api/chat", headers: auth(), body: chat("Say B") }),
    ]);
    const elapsed = Date.now() - started;
    // The second request's own duration includes the wait for the single slot,
    // so it must be clearly longer than the first while wall time stays near it.
    const serialized = second.ms - first.ms >= 500;
    record(
      "concurrent inference serialized",
      first.status === 200 && second.status === 200 && serialized,
      `elapsed=${elapsed}ms first=${first.ms}ms second=${second.ms}ms (waited ${second.ms - first.ms}ms)`,
    );

    // ── Cancellation and recovery ─────────────────────────────────
    const controller = new AbortController();
    const cancelPending = request({
      method: "POST",
      path: "/api/chat",
      headers: auth(),
      body: chat("Write a long paragraph about the sea", { options: { num_predict: 400 } }),
      signal: controller.signal,
    }).catch(() => "aborted");
    setTimeout(() => controller.abort(), 300);
    const cancelOutcome = await cancelPending;
    const afterCancel = await request({ path: "/api/tags", headers: auth() });
    record(
      "client cancellation leaves bridge healthy",
      cancelOutcome === "aborted" && afterCancel.status === 200,
      `cancel=${cancelOutcome} next=${afterCancel.status}`,
    );

    // ── Direct local client (Android/CLI path) + bridge together ──
    const bridgeSimultaneous = request({
      method: "POST",
      path: "/api/chat",
      headers: auth(),
      body: chat("Say bridge"),
    });
    const [localResult, bridgeResult] = await Promise.all([directChat("Say local"), bridgeSimultaneous]);
    record(
      "direct local client and bridge inference coexist",
      localResult.status === 200 && bridgeResult.status === 200,
      `local=${localResult.status} bridge=${bridgeResult.status}`,
    );

    // ── Three-way contention: Windows/CLI + Android path + two bridge jobs ──
    const [bridgeA, bridgeB, localC] = await Promise.all([
      request({ method: "POST", path: "/api/chat", headers: auth(), body: chat("Say alpha") }),
      request({ method: "POST", path: "/api/chat", headers: auth(), body: chat("Say beta") }),
      directChat("Say gamma"),
    ]);
    const queued = Math.abs(bridgeA.ms - bridgeB.ms) >= 300;
    record(
      "three-way contention bounded (2 bridge + 1 local)",
      bridgeA.status === 200 && bridgeB.status === 200 && localC.status === 200 && queued,
      `bridgeA=${bridgeA.ms}ms bridgeB=${bridgeB.ms}ms local=${localC.ms}ms queued=${queued}`,
    );
  } finally {
    server.close();
    jwksServer.close();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} live checks passed`);
  if (failed.length > 0) {
    console.log(failed.map((f) => `FAILED: ${f.name}`).join("\n"));
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`live proof crashed: ${error.stack ?? error.message}`);
  process.exit(1);
});
