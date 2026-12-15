import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  AccessUnavailable,
  createAccessVerifier,
  secretMatches,
} from "../lib/auth.mjs";

const TEAM = "bridge-proof.cloudflareaccess.com";
const AUD = "aud-123";

function b64url(value) {
  return Buffer.from(value).toString("base64url");
}

function makeKey(kid) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" };
  return { privateKey, jwk };
}

function mintJwt({ privateKey, kid, claims, alg = "RS256" }) {
  const header = b64url(JSON.stringify({ alg, kid, typ: "JWT" }));
  const payload = b64url(JSON.stringify(claims));
  const signingInput = `${header}.${payload}`;
  if (alg !== "RS256") return `${signingInput}.${b64url("unsigned")}`;
  const signature = sign("RSA-SHA256", Buffer.from(signingInput), privateKey);
  return `${signingInput}.${signature.toString("base64url")}`;
}

async function startJwks(keys) {
  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ keys }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

const nowSeconds = () => Math.floor(Date.now() / 1000);
const baseClaims = () => ({
  aud: AUD,
  iss: `https://${TEAM}`,
  sub: "service-token",
  iat: nowSeconds(),
  nbf: nowSeconds(),
  exp: nowSeconds() + 600,
});

test("constant-time secret comparison accepts only an exact match", () => {
  const secret = "a".repeat(48);
  assert.equal(secretMatches(secret, secret), true);
  assert.equal(secretMatches("b".repeat(48), secret), false);
  assert.equal(secretMatches("a".repeat(47), secret), false);
  assert.equal(secretMatches("", secret), false);
  assert.equal(secretMatches(undefined, secret), false);
});

test("verifies a valid Cloudflare Access assertion", async () => {
  const { privateKey, jwk } = makeKey("kid-1");
  const jwks = await startJwks([jwk]);
  try {
    const verify = createAccessVerifier({ teamDomain: TEAM, aud: AUD, certsUrl: jwks.url });
    const token = mintJwt({ privateKey, kid: "kid-1", claims: baseClaims() });
    const result = await verify(token);
    assert.equal(result.ok, true, JSON.stringify(result));
  } finally {
    jwks.server.close();
  }
});

test("rejects a missing, malformed or unsigned token", async () => {
  const { jwk } = makeKey("kid-1");
  const jwks = await startJwks([jwk]);
  try {
    const verify = createAccessVerifier({ teamDomain: TEAM, aud: AUD, certsUrl: jwks.url });
    assert.equal((await verify(undefined)).code, "access_missing");
    assert.equal((await verify("not-a-jwt")).code, "access_malformed");
    const unsigned = `${b64url(JSON.stringify({ alg: "none", kid: "kid-1" }))}.${b64url(
      JSON.stringify(baseClaims()),
    )}.`;
    assert.equal((await verify(unsigned)).code, "access_bad_alg");
  } finally {
    jwks.server.close();
  }
});

test("rejects a token signed by a different key", async () => {
  const trusted = makeKey("kid-1");
  const attacker = makeKey("kid-1");
  const jwks = await startJwks([trusted.jwk]);
  try {
    const verify = createAccessVerifier({ teamDomain: TEAM, aud: AUD, certsUrl: jwks.url });
    const forged = mintJwt({ privateKey: attacker.privateKey, kid: "kid-1", claims: baseClaims() });
    assert.equal((await verify(forged)).code, "access_bad_signature");
  } finally {
    jwks.server.close();
  }
});

test("rejects expired, wrong-audience, wrong-issuer and future tokens", async () => {
  const { privateKey, jwk } = makeKey("kid-1");
  const jwks = await startJwks([jwk]);
  try {
    const verify = createAccessVerifier({ teamDomain: TEAM, aud: AUD, certsUrl: jwks.url });
    const mint = (over) =>
      mintJwt({ privateKey, kid: "kid-1", claims: { ...baseClaims(), ...over } });

    assert.equal((await verify(mint({ exp: nowSeconds() - 5 }))).code, "access_expired");
    assert.equal((await verify(mint({ aud: "someone-else" }))).code, "access_bad_audience");
    assert.equal((await verify(mint({ iss: "https://evil.cloudflareaccess.com" }))).code, "access_bad_issuer");
    assert.equal((await verify(mint({ nbf: nowSeconds() + 600 }))).code, "access_not_yet_valid");
  } finally {
    jwks.server.close();
  }
});

test("rejects a token whose kid is not in the certificate set", async () => {
  const { privateKey, jwk } = makeKey("kid-1");
  const jwks = await startJwks([jwk]);
  try {
    const verify = createAccessVerifier({ teamDomain: TEAM, aud: AUD, certsUrl: jwks.url });
    const token = mintJwt({ privateKey, kid: "kid-2", claims: baseClaims() });
    assert.equal((await verify(token)).code, "access_unknown_key");
  } finally {
    jwks.server.close();
  }
});

test("fails closed when the certificate endpoint is unreachable", async () => {
  const verify = createAccessVerifier({
    teamDomain: TEAM,
    aud: AUD,
    certsUrl: "http://127.0.0.1:1/certs",
  });
  const { privateKey } = makeKey("kid-1");
  const token = mintJwt({ privateKey, kid: "kid-1", claims: baseClaims() });
  await assert.rejects(() => verify(token), AccessUnavailable);
});

test("fails closed when the certificate endpoint returns no keys", async () => {
  const jwks = await startJwks([]);
  try {
    const verify = createAccessVerifier({ teamDomain: TEAM, aud: AUD, certsUrl: jwks.url });
    const { privateKey } = makeKey("kid-1");
    const token = mintJwt({ privateKey, kid: "kid-1", claims: baseClaims() });
    await assert.rejects(() => verify(token), AccessUnavailable);
  } finally {
    jwks.server.close();
  }
});
