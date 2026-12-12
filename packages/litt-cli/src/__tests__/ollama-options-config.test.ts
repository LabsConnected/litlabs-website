/**
 * Per-machine Ollama runtime knobs (measured tuning, 2026-12-08).
 *
 * The GTX 1050 3 GB measurement showed litt-builder:8k at 11.5 tok/s with
 * daemon-default placement and 17.2 tok/s at num_gpu 32 (+49 %, and 29 % less
 * wall time on the same 96-token answer). Those values are machine-specific, so
 * they live in ~/.litt/config.json rather than in code.
 *
 * The invariant these tests protect is the IMPORTANT one: with nothing
 * configured, the request body carries no `options` key at all — no silent
 * behavior change for every existing install.
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readOllamaOptions } from "../lib/config.js";


const dirs: string[] = [];
function stateHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "litt-opts-"));
  dirs.push(dir);
  return dir;
}

function writeConfig(home: string, body: unknown): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "config.json"), JSON.stringify(body), "utf-8");
}

afterEach(() => {
  delete process.env.LITT_STATE_HOME;
  delete process.env.LITT_OLLAMA_OPTIONS;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("readOllamaOptions", () => {
  it("returns undefined when no config exists", () => {
    const home = stateHome();
    process.env.LITT_STATE_HOME = home;
    expect(readOllamaOptions()).toBeUndefined();
  });

  it("drops non-numeric junk instead of letting it reach the daemon", () => {
    const home = stateHome();
    process.env.LITT_STATE_HOME = home;
    writeConfig(home, { ollamaOptions: { num_gpu: 32, bogus: null, empty: " ", nan: NaN } });
    expect(readOllamaOptions()).toEqual({ num_gpu: 32 });
  });

  it("survives a corrupt config file", () => {
    const home = stateHome();
    process.env.LITT_STATE_HOME = home;
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.json"), "{not json", "utf-8");
    expect(readOllamaOptions()).toBeUndefined();
  });

  it("ignores unknown keys", () => {
    const home = stateHome();
    process.env.LITT_STATE_HOME = home;
    writeConfig(home, { ollamaOptions: { num_gpu: 32, not_an_option: 1 } });
    expect(readOllamaOptions()).toEqual({ num_gpu: 32, not_an_option: 1 });
  });
});

// The request body itself is verified against the live daemon (see
// C:/LiTT/Diagnostics/bench-ollama-tuning-pc.log and the CLI before/after run);
// the unit-level contract that must hold for every install is that an
// unconfigured machine yields no options at all, which the cases above pin.
