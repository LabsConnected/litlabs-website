import { describe, it, expect } from "vitest";
import { filterSecretEntries, isSecretFileName, isSecretFilePath } from "./secret-files";

/**
 * Secret-pattern definitions (2026-12-19): the single list every file
 * surface uses to keep credential material out of the Studio Files
 * window — hidden from listings, refused on actions.
 */

describe("isSecretFileName", () => {
  it.each([
    ".env",
    ".env.local",
    ".env.production",
    ".env.development.local",
    "credentials",
    "credentials.json",
    "id_rsa",
    "id_ed25519",
    "server.pem",
    "private.key",
    "KEY.PEM",
  ])("flags %s", (name) => {
    expect(isSecretFileName(name)).toBe(true);
  });

  it.each([
    ".env.example",
    ".env.sample",
    ".env.template",
    "id_rsa.pub",
    "cert.crt",
    "index.html",
    "env.ts",
    "environment.ts",
    ".envrc",
    "keyboard.tsx",
    "monkey.png",
  ])("allows %s", (name) => {
    expect(isSecretFileName(name)).toBe(false);
  });
});

describe("isSecretFilePath", () => {
  it("flags nested env files and anything under .ssh", () => {
    expect(isSecretFilePath("config/.env.production")).toBe(true);
    expect(isSecretFilePath(".ssh/id_rsa")).toBe(true);
    expect(isSecretFilePath(".ssh/config")).toBe(true);
    expect(isSecretFilePath("a/b/.ssh/known_hosts")).toBe(true);
  });

  it("allows ordinary nested files", () => {
    expect(isSecretFilePath("src/components/Button.tsx")).toBe(false);
    expect(isSecretFilePath("public/assets/images/hero.jpg")).toBe(false);
    expect(isSecretFilePath(".env.example")).toBe(false);
  });
});

describe("filterSecretEntries", () => {
  it("drops secret files, keeps folders and normal files, preserves other fields", () => {
    const listing = {
      entries: [
        { name: ".env", type: "file" },
        { name: "src", type: "folder" },
        { name: "index.html", type: "file" },
        { name: "id_ed25519", type: "file" },
      ],
      workspaceId: "ws-1",
    };
    const filtered = filterSecretEntries(listing);
    expect(filtered.workspaceId).toBe("ws-1");
    expect(filtered.entries.map((e) => e.name)).toEqual(["src", "index.html"]);
  });

  it("returns the same reference when nothing is filtered", () => {
    const listing = { entries: [{ name: "a.txt", type: "file" }] };
    expect(filterSecretEntries(listing)).toBe(listing);
  });

  it("passes through non-listing shapes untouched", () => {
    expect(filterSecretEntries(null)).toBeNull();
    expect(filterSecretEntries("nope")).toBe("nope");
    expect(filterSecretEntries({ noEntries: true })).toEqual({ noEntries: true });
  });
});
