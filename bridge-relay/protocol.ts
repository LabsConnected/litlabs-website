/**
 * LiTT Cloud Bridge — relay protocol (shared by relay server, bridge
 * agent, and tests).
 *
 * Transport model:
 *   - The PC-side bridge agent opens ONE outbound WebSocket to the relay
 *     (`/agent`). No inbound ports, no router changes, works behind NAT.
 *   - The agent authenticates with the device's persistent Ed25519
 *     keypair (same identity as terminal-server/device-identity.ts):
 *     relay issues a nonce, agent signs it, relay verifies the
 *     signature AND that fingerprint === sha256("litt-local-device:" +
 *     publicKeyPem). A stolen pairing code or URL cannot impersonate a
 *     device — the private key never leaves the PC.
 *   - Studio/Next.js reaches the device through two relay surfaces:
 *       POST /call/:fingerprint        — service-authenticated JSON
 *                                        request/response envelope
 *                                        (internal API calls).
 *       /d/:fingerprint/*              — transparent HTTP reverse proxy
 *                                        plus WS upgrade bridging for
 *                                        Socket.IO/PTY and preview
 *                                        assets. End-to-end auth is
 *                                        unchanged: the terminal
 *                                        server still validates the
 *                                        terminal JWT + workspace
 *                                        binding itself.
 *
 * Message envelopes (JSON text frames on the agent WS):
 *   relay → agent  {type:"challenge", nonce}
 *   agent → relay  {type:"auth", publicKey, name, signature, pairingCode?}
 *   relay → agent  {type:"ready", fingerprint}
 *   relay → agent  {type:"call", id, method, path, headers, body}
 *   agent → relay  {type:"call-res", id, status, headers, body}
 *   relay → agent  {type:"stream-open", id, method, path, headers}
 *   agent → relay  {type:"stream-opened", id} | {type:"stream-error", id, error}
 *   both           {type:"stream-data", id, data:<base64>}
 *   both           {type:"stream-end", id}
 *   agent → relay  {type:"ping"} / relay → agent {type:"pong"}
 */

import { createHash, verify as cryptoVerify } from "node:crypto";

export const PROTOCOL_VERSION = 1;
export const AGENT_WS_PATH = "/agent";
export const DEVICE_HTTP_PREFIX = "/d/";
export const CALL_BODY_LIMIT_BYTES = 64 * 1024 * 1024;
export const STREAM_BUFFER_LIMIT_BYTES = 1024 * 1024;

export function fingerprintForPublicKey(publicKeyPem: string): string {
  return createHash("sha256")
    .update(`litt-local-device:${publicKeyPem}`)
    .digest("hex");
}

export interface AgentAuthMessage {
  type: "auth";
  publicKey: string;
  name: string;
  signature: string; // base64 Ed25519 signature over the challenge nonce (utf-8)
  pairingCode?: string;
}

export interface CallRequestMessage {
  type: "call";
  id: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string; // base64
}

export interface CallResponseMessage {
  type: "call-res";
  id: string;
  status: number;
  headers: Record<string, string>;
  body?: string; // base64
}

export interface StreamOpenMessage {
  type: "stream-open";
  id: string;
  method: string;
  path: string;
  headers: Record<string, string>;
}

export interface StreamDataMessage {
  type: "stream-data";
  id: string;
  data: string; // base64
}

export interface StreamControlMessage {
  type: "stream-opened" | "stream-error" | "stream-end";
  id: string;
  error?: string;
}

/** Verify an agent auth message: signature over nonce + fingerprint consistency. */
export function verifyAgentAuth(
  msg: AgentAuthMessage,
  nonce: string,
): { ok: true; fingerprint: string } | { ok: false; error: string } {
  if (!msg.publicKey || !msg.signature) {
    return { ok: false, error: "missing publicKey or signature" };
  }
  let valid = false;
  try {
    valid = cryptoVerify(
      null,
      Buffer.from(nonce, "utf-8"),
      msg.publicKey,
      Buffer.from(msg.signature, "base64"),
    );
  } catch {
    return { ok: false, error: "invalid public key or signature encoding" };
  }
  if (!valid) return { ok: false, error: "signature verification failed" };
  const fingerprint = fingerprintForPublicKey(msg.publicKey);
  return { ok: true, fingerprint };
}

/** Unambiguous alphabet for human-transcribed pairing codes. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function generatePairingCode(length = 8): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return out;
}
