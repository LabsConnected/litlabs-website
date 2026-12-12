import { describe, it, expect } from "vitest";
import { isRemoteOllamaEndpoint } from "../lib/services/manager.js";

describe("remote Ollama detection", () => {
  it("treats loopback and unset endpoints as local", () => {
    expect(isRemoteOllamaEndpoint({})).toBe(false);
    expect(isRemoteOllamaEndpoint({ LITT_OLLAMA_URL: "http://127.0.0.1:11434" })).toBe(false);
    expect(isRemoteOllamaEndpoint({ LITT_OLLAMA_URL: "http://localhost:11434" })).toBe(false);
    expect(isRemoteOllamaEndpoint({ OLLAMA_HOST: "127.0.0.1:11434" })).toBe(false);
    expect(isRemoteOllamaEndpoint({ OLLAMA_HOST: "[::1]:11434" })).toBe(false);
  });

  it("detects Tailscale/LAN endpoints from any canonical variable", () => {
    expect(isRemoteOllamaEndpoint({ LITT_OLLAMA_URL: "http://100.107.123.73:11434" })).toBe(true);
    expect(isRemoteOllamaEndpoint({ OLLAMA_HOST_PC: "100.107.123.73:11434" })).toBe(true);
    expect(isRemoteOllamaEndpoint({ OLLAMA_BASE_URL: "https://box.example:11434" })).toBe(true);
    expect(isRemoteOllamaEndpoint({ OLLAMA_HOST: "192.168.0.77:11434" })).toBe(true);
  });
});
