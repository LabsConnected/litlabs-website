import { describe, it, expect } from "vitest";
import {
  PROJECT_FILES_ROOT,
  directorySegments,
  fileFromProjectReadPayload,
  parentDirectoryOf,
  parseProjectFileEntries,
  projectFileMimeType,
} from "./project-file-picker";

/**
 * Project file picker helpers — the listing contract mirrors the
 * workspace files API the Files panel parses (payload.entries[] of
 * { name, type, size? }), and the read contract mirrors the same
 * route's POST read (base64 content on request, utf-8 otherwise).
 */

describe("parseProjectFileEntries", () => {
  it("parses a root listing, folders first, paths without the root prefix", () => {
    const entries = parseProjectFileEntries(
      {
        entries: [
          { name: "index.html", type: "file", size: 1200 },
          { name: "assets", type: "folder" },
          { name: "about.html", type: "file", size: 800 },
        ],
      },
      PROJECT_FILES_ROOT,
    );
    expect(entries).toEqual([
      { name: "assets", type: "folder", size: undefined, path: "assets" },
      { name: "about.html", type: "file", size: 800, path: "about.html" },
      { name: "index.html", type: "file", size: 1200, path: "index.html" },
    ]);
  });

  it("builds nested paths from the listed directory", () => {
    const entries = parseProjectFileEntries(
      { entries: [{ name: "hero.png", type: "file", size: 42 }] },
      "assets/images",
    );
    expect(entries?.[0]?.path).toBe("assets/images/hero.png");
  });

  it("drops malformed entries instead of failing the listing", () => {
    const entries = parseProjectFileEntries(
      {
        entries: [
          { name: "ok.txt", type: "file" },
          { type: "file" },
          { name: "weird", type: "symlink" },
          "nope",
          null,
        ],
      },
      PROJECT_FILES_ROOT,
    );
    expect(entries).toEqual([
      { name: "ok.txt", type: "file", size: undefined, path: "ok.txt" },
    ]);
  });

  it("returns null for a payload without an entries array", () => {
    expect(parseProjectFileEntries(null, PROJECT_FILES_ROOT)).toBeNull();
    expect(parseProjectFileEntries({}, PROJECT_FILES_ROOT)).toBeNull();
    expect(parseProjectFileEntries({ entries: "x" }, PROJECT_FILES_ROOT)).toBeNull();
  });
});

describe("directory helpers", () => {
  it("parentDirectoryOf climbs to the root and stays there", () => {
    expect(parentDirectoryOf("assets/images")).toBe("assets");
    expect(parentDirectoryOf("assets")).toBe(PROJECT_FILES_ROOT);
    expect(parentDirectoryOf(PROJECT_FILES_ROOT)).toBe(PROJECT_FILES_ROOT);
  });

  it("directorySegments is empty at the root", () => {
    expect(directorySegments(PROJECT_FILES_ROOT)).toEqual([]);
    expect(directorySegments("assets/images")).toEqual(["assets", "images"]);
  });
});

describe("projectFileMimeType", () => {
  it("maps media, code and document extensions", () => {
    expect(projectFileMimeType("hero.png")).toBe("image/png");
    expect(projectFileMimeType("clip.mov")).toBe("video/quicktime");
    expect(projectFileMimeType("main.tsx")).toBe("text/tsx");
    expect(projectFileMimeType("notes.md")).toBe("text/markdown");
    expect(projectFileMimeType("data.json")).toBe("application/json");
  });

  it("falls back to octet-stream for unknown extensions", () => {
    expect(projectFileMimeType("mystery.zzz")).toBe("application/octet-stream");
    expect(projectFileMimeType("noextension")).toBe("application/octet-stream");
  });
});

// jsdom's Blob lacks .arrayBuffer()/.text() in this environment (the
// same limitation that fails export-project's zip checks on pristine
// main) — read back through FileReader, which jsdom implements.
function readFileBytes(file: File): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(file);
  });
}

function readFileText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

describe("fileFromProjectReadPayload", () => {
  it("decodes a base64 read into a File with the real bytes", async () => {
    const bytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
    const base64 = Buffer.from(bytes).toString("base64");
    const file = fileFromProjectReadPayload("hero.png", {
      content: base64,
      encoding: "base64",
    });
    expect(file).not.toBeNull();
    expect(file?.name).toBe("hero.png");
    expect(file?.type).toBe("image/png");
    expect(file?.size).toBe(bytes.length);
    expect([...(await readFileBytes(file!))]).toEqual([...bytes]);
  });

  it("treats a utf-8 read as text bytes", async () => {
    const file = fileFromProjectReadPayload("notes.md", {
      content: "# Hello",
      encoding: "utf-8",
    });
    expect(file?.type).toBe("text/markdown");
    expect(await readFileText(file!)).toBe("# Hello");
  });

  it("returns null when the payload carries no string content", () => {
    expect(fileFromProjectReadPayload("x.txt", null)).toBeNull();
    expect(fileFromProjectReadPayload("x.txt", {})).toBeNull();
    expect(fileFromProjectReadPayload("x.txt", { content: 42 })).toBeNull();
  });
});
