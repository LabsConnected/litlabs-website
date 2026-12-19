import "server-only";
import { createHash, randomUUID } from "node:crypto";
import WebSocket from "ws";
import { VOICE_PRESETS, type VoicePresetId } from "./browser-voice";

/**
 * Free Microsoft Edge neural TTS (Read Aloud), server-side only.
 * Larry, 2026-12-16: the men's presets must be real men's voices.
 * Browser fallback gave him a woman's voice, so named neural presets
 * synthesize here (en-US-AndrewNeural etc.) at $0 — no paid provider,
 * no slept service. Preset set per Larry's 2026-12-18 ruling (see
 * browser-voice.ts): Aria / Sonia / Natasha / Andrew / Christopher /
 * Ryan, every one routed here when no exact browser voice is installed.
 */
const TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const CHROMIUM_FULL_VERSION = "155.0.4283.45";
const CHROMIUM_MAJOR = "155";
const WSS_URL = "wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1";
/** Spoken replies are chunked client-side well under this cap. */
export const EDGE_TTS_MAX_CHARS = 1200;

export function edgeVoiceForPreset(id: string | null | undefined): string | null {
  return VOICE_PRESETS.find((p) => p.id === id)?.edgeVoice ?? null;
}

export function isEdgePresetId(id: unknown): id is VoicePresetId {
  return typeof id === "string" && edgeVoiceForPreset(id) !== null;
}

/** Sec-MS-GEC: SHA-256 of 5-minute-floored Windows ticks + token. */
export function generateSecMsGec(nowMs: number = Date.now()): string {
  let ticks = BigInt(Math.floor(nowMs / 1000)) + BigInt(11644473600);
  ticks -= ticks % BigInt(300);
  ticks *= BigInt(10000000);
  return createHash("sha256")
    .update(`${ticks.toString()}${TRUSTED_CLIENT_TOKEN}`, "ascii")
    .digest("hex")
    .toUpperCase();
}

export function escapeSsml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function buildEdgeSsml(text: string, edgeVoice: string): string {
  const lang = edgeVoice.slice(0, 5);
  return `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${lang}'><voice name='${edgeVoice}'><prosody pitch='+0Hz' rate='+0%' volume='+0%'>${escapeSsml(text)}</prosody></voice></speak>`;
}

/** Binary frame: 2-byte BE header length, headers, then MP3 payload. */
export function parseEdgeAudioFrame(data: Buffer): Buffer | null {
  if (data.length < 2) return null;
  const headerLength = data.readUInt16BE(0);
  const header = data.subarray(2, 2 + headerLength).toString("utf8");
  if (!header.includes("Path:audio")) return null;
  const payload = data.subarray(2 + headerLength);
  return payload.length > 0 ? Buffer.from(payload) : null;
}

export interface EdgeSocket {
  on(event: string, listener: (...args: never[]) => void): void;
  send(data: string): void;
  close(): void;
}
export type EdgeSocketFactory = (url: string, headers: Record<string, string>) => EdgeSocket;

const defaultFactory: EdgeSocketFactory = (url, headers) =>
  new WebSocket(url, { headers }) as unknown as EdgeSocket;

export async function synthesizeEdgeNeural(
  text: string,
  presetId: VoicePresetId,
  factory: EdgeSocketFactory = defaultFactory,
  timeoutMs = 20000,
): Promise<Buffer> {
  const edgeVoice = edgeVoiceForPreset(presetId);
  if (!edgeVoice) throw new Error(`Preset ${presetId} has no Edge neural voice`);
  const trimmed = text.trim().slice(0, EDGE_TTS_MAX_CHARS);
  if (!trimmed) throw new Error("Text required");
  const connectionId = randomUUID().replaceAll("-", "");
  const url =
    `${WSS_URL}?Ocp-Apim-Subscription-Key=${TRUSTED_CLIENT_TOKEN}` +
    `&Sec-MS-GEC=${generateSecMsGec()}` +
    `&Sec-MS-GEC-Version=1-${CHROMIUM_FULL_VERSION}` +
    `&ConnectionId=${connectionId}`;
  const headers = {
    "User-Agent": `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_MAJOR}.0.0.0 Safari/537.36 Edg/${CHROMIUM_MAJOR}.0.0.0`,
    Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
    Pragma: "no-cache",
    "Cache-Control": "no-cache",
    "Accept-Language": "en-US,en;q=0.9",
    "Sec-WebSocket-Protocol": "synthesize",
    Cookie: `muid=${randomUUID().replaceAll("-", "").toUpperCase()};`,
  };
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const socket = factory(url, headers);
    const timer = setTimeout(() => finish(new Error("Edge neural voice timed out")), timeoutMs);
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* already closed */ }
      if (error) reject(error);
      else if (chunks.length === 0) reject(new Error("Edge neural voice returned no audio"));
      else resolve(Buffer.concat(chunks));
    };
    socket.on("open", (() => {
      socket.send(
        `X-Timestamp:${new Date().toISOString()}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
          `{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}`,
      );
      socket.send(
        `X-RequestId:${connectionId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${new Date().toISOString()}Z\r\nPath:ssml\r\n\r\n` +
          buildEdgeSsml(trimmed, edgeVoice),
      );
    }) as never);
    socket.on("message", ((data: Buffer, isBinary: boolean) => {
      if (isBinary) {
        const audio = parseEdgeAudioFrame(Buffer.from(data));
        if (audio) chunks.push(audio);
      } else if (data.toString("utf8").includes("Path:turn.end")) {
        finish();
      }
    }) as never);
    socket.on("error", ((error: Error) => finish(error)) as never);
    socket.on("close", (() => {
      if (chunks.length > 0) finish();
      else finish(new Error("Edge neural voice closed without audio"));
    }) as never);
  });
}
