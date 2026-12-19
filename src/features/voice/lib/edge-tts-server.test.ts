import { describe, expect, it } from "vitest";
import {
  buildEdgeSsml,
  edgeVoiceForPreset,
  escapeSsml,
  generateSecMsGec,
  isEdgePresetId,
  parseEdgeAudioFrame,
  synthesizeEdgeNeural,
  type EdgeSocket,
} from "./edge-tts-server";

describe("Edge neural voice route helpers", () => {
  it("maps the current presets to their neural voices and keeps removed voices off Edge", () => {
    // Preset set per Larry's 2026-12-18 ruling: Woman and Guy are
    // removed; the men's column is Andrew, Christopher, Ryan.
    expect(edgeVoiceForPreset("andrew")).toBe("en-US-AndrewNeural");
    expect(edgeVoiceForPreset("christopher")).toBe("en-US-ChristopherNeural");
    expect(edgeVoiceForPreset("ryan")).toBe("en-GB-RyanNeural");
    expect(edgeVoiceForPreset("aria")).toBe("en-US-AriaNeural");
    expect(edgeVoiceForPreset("sonia")).toBe("en-GB-SoniaNeural");
    expect(edgeVoiceForPreset("natasha")).toBe("en-AU-NatashaNeural");
    expect(edgeVoiceForPreset("woman")).toBeNull();
    expect(edgeVoiceForPreset("guy")).toBeNull();
    expect(isEdgePresetId("andrew")).toBe(true);
    expect(isEdgePresetId("woman")).toBe(false);
    expect(isEdgePresetId("guy")).toBe(false);
    expect(isEdgePresetId("david")).toBe(false);
  });

  it("escapes SSML and builds the exact Andrew voice element", () => {
    expect(escapeSsml(`a<b>&"'`)).toBe("a&lt;b&gt;&amp;&quot;&apos;");
    expect(buildEdgeSsml("Hi <Larry>", "en-US-AndrewNeural")).toContain(
      "<voice name='en-US-AndrewNeural'>",
    );
    expect(buildEdgeSsml("Hi <Larry>", "en-US-AndrewNeural")).toContain("Hi &lt;Larry&gt;");
  });

  it("generates a stable 5-minute Sec-MS-GEC token", () => {
    const token = generateSecMsGec(1765930000000);
    expect(token).toMatch(/^[0-9A-F]{64}$/);
    expect(generateSecMsGec(1765930000000 + 60000)).toBe(token);
  });

  it("parses only audio binary frames", () => {
    const header = Buffer.from("Path:audio\r\nContent-Type:audio/mpeg");
    const frame = Buffer.concat([
      Buffer.from([0, header.length]),
      header,
      Buffer.from([1, 2, 3]),
    ]);
    expect(parseEdgeAudioFrame(frame)).toEqual(Buffer.from([1, 2, 3]));
    const other = Buffer.from("Path:response");
    expect(
      parseEdgeAudioFrame(Buffer.concat([Buffer.from([0, other.length]), other, Buffer.from([9])])),
    ).toBeNull();
  });

  it("synthesizes through the socket protocol and returns MP3 bytes", async () => {
    const sent: string[] = [];
    const listeners = new Map<string, (...args: never[]) => void>();
    const socket: EdgeSocket = {
      on: (event, listener) => listeners.set(event, listener),
      send: (data) => {
        sent.push(data);
        if (data.includes("Path:ssml")) {
          const header = Buffer.from("Path:audio\r\n");
          const frame = Buffer.concat([
            Buffer.from([0, header.length]),
            header,
            Buffer.from("mp3-bytes"),
          ]);
          listeners.get("message")?.(frame as never, true as never);
          listeners.get("message")?.(Buffer.from("Path:turn.end") as never, false as never);
        }
      },
      close: () => {},
    };
    const audio = await synthesizeEdgeNeural("Hi Larry", "andrew", (url, headers) => {
      expect(url).toContain("api.msedgeservices.com");
      expect(url).toContain("Sec-MS-GEC=");
      expect(headers["User-Agent"]).toContain("Edg/");
      queueMicrotask(() => listeners.get("open")?.());
      return socket;
    });
    expect(audio.toString()).toBe("mp3-bytes");
    expect(sent.join("\n")).toContain("en-US-AndrewNeural");
  });
});
