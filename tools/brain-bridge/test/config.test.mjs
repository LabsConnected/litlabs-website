import test from "node:test";
import assert from "node:assert/strict";
import { ConfigError, isLoopbackHost, loadConfig } from "../lib/config.mjs";

const BASE = {
  BRIDGE_SECRET: "x".repeat(48),
  ACCESS_TEAM_DOMAIN: "master-lit.cloudflareaccess.com",
  ACCESS_AUD: "aud-tag-123",
};

test("refuses to load without a shared secret", () => {
  assert.throws(() => loadConfig({ ...BASE, BRIDGE_SECRET: "" }), ConfigError);
});

test("refuses a short shared secret", () => {
  assert.throws(() => loadConfig({ ...BASE, BRIDGE_SECRET: "short" }), ConfigError);
});

test("refuses to load without Cloudflare Access configuration", () => {
  assert.throws(() => loadConfig({ ...BASE, ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "" }), ConfigError);
});

test("refuses a non-loopback upstream", () => {
  assert.throws(
    () => loadConfig({ ...BASE, UPSTREAM_URL: "http://192.168.0.112:11434" }),
    ConfigError,
  );
});

test("refuses a non-loopback bind address", () => {
  assert.throws(() => loadConfig({ ...BASE, BRIDGE_BIND_HOST: "0.0.0.0" }), ConfigError);
});

test("refuses a wildcard model allowlist", () => {
  assert.throws(() => loadConfig({ ...BASE, BRIDGE_ALLOWED_MODELS: "*" }), ConfigError);
});

test("defaults: loopback bind, 11435, litt-builder:8k only", () => {
  const config = loadConfig(BASE);
  assert.equal(config.bindHost, "127.0.0.1");
  assert.equal(config.bindPort, 11435);
  assert.deepEqual(config.allowedModels, ["litt-builder:8k"]);
  assert.equal(config.upstream, "http://127.0.0.1:11434");
  assert.equal(config.accessCertsUrl, "https://master-lit.cloudflareaccess.com/cdn-cgi/access/certs");
  assert.equal(config.maxConcurrentInference, 1);
});

test("loopback detection covers v4, localhost and v6", () => {
  for (const host of ["127.0.0.1", "127.5.5.5", "localhost", "[::1]", "::1"]) {
    assert.equal(isLoopbackHost(host), true, host);
  }
  for (const host of ["192.168.0.112", "0.0.0.0", "100.107.123.73", "example.com"]) {
    assert.equal(isLoopbackHost(host), false, host);
  }
});
