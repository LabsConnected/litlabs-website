/**
 * Cross-device lane — P0 acceptance 2026-12-11.
 *
 * These are the seven acceptance requests, expressed as routing tests:
 *   1. Check my PC health.                 → Windows PC, Windows commands
 *   2. Check my phone health.              → phone, POSIX commands
 *   3. Inspect my Windows canonical repo.  → PC workspace, no local root
 *   4. Inspect my Android workspace.       → phone workspace
 *   5. Identify the loaded PC AI model.    → inference only, no commands
 *   6. Execution location is always known  → plan.device is explicit
 *   7. (interaction) covered by android-input-focus tests
 */

import { describe, it, expect } from "vitest";
import { loadDeviceRegistry } from "../lib/device-registry.js";
import {
  matchDevicePlan,
  detectDeviceTarget,
  diagnosticCommands,
  workspaceCommands,
  formatDeviceResult,
  formatExecutionFooter,
  formatModelAnswer,
  formatDeviceHealth,
} from "../lib/cross-device-lane.js";
import type { DeviceRunResult } from "../lib/device-bridge.js";

const onPhone = loadDeviceRegistry({ TERMUX_VERSION: "0.118.3" }, "android");
const onPc = loadDeviceRegistry({}, "win32");

describe("acceptance 1: check my PC health (from the phone)", () => {
  const plan = matchDevicePlan("Check my PC health.", onPhone)!;

  it("targets the PC, not the machine running the request", () => {
    expect(plan).not.toBeNull();
    expect(plan.device).toBe("pc");
    expect(plan.purpose).toBe("health");
  });

  it("uses Windows diagnostics", () => {
    expect(plan.commands.map((c) => c.command)).toEqual(["systeminfo", "tasklist"]);
  });

  it("carries a summary naming the PC", () => {
    expect(plan.summary).toContain("Windows PC");
  });
});

describe("acceptance 2: check my phone health", () => {
  it("targets the phone with POSIX diagnostics", () => {
    const plan = matchDevicePlan("Check my phone health", onPhone)!;
    expect(plan.device).toBe("phone");
    expect(plan.commands.map((c) => c.command)).toEqual(["uname", "df", "ps"]);
  });

  it("resolves the same request from the PC to the phone over the bridge", () => {
    const plan = matchDevicePlan("check my phone health", onPc)!;
    expect(plan.device).toBe("phone");
    expect(plan.commands.map((c) => c.command)).toEqual(["uname", "df", "ps"]);
  });
});

describe("acceptance 3: inspect my Windows canonical repository", () => {
  const plan = matchDevicePlan("Inspect my Windows canonical repository.", onPhone)!;

  it("inspects the PC's registered workspace, not a local project root", () => {
    expect(plan.device).toBe("pc");
    expect(plan.purpose).toBe("workspace");
    expect(plan.commands[0]!.args).toEqual(["-C", "C:/LiTT/Canonical-2026", "rev-parse", "--show-toplevel"]);
  });

  it("is entirely read-only", () => {
    for (const cmd of plan.commands) {
      expect(cmd.command).toBe("git");
      expect(["rev-parse", "status", "log"]).toContain(cmd.args[2]);
    }
  });

  it("refuses explicitly when the device has no workspace registered", () => {
    const reg = loadDeviceRegistry({ LITT_PC_WORKSPACE: "" }, "android");
    const none = matchDevicePlan("inspect my PC repository", reg)!;
    expect(none.missingWorkspace).toBe(true);
    expect(none.commands).toHaveLength(0);
  });
});

describe("acceptance 4: inspect my Android workspace", () => {
  it("uses the phone's own canonical workspace without a project root", () => {
    const plan = matchDevicePlan("Inspect my Android workspace", onPhone)!;
    expect(plan.device).toBe("phone");
    expect(plan.commands[0]!.args[1]).toContain("litt-canonical");
  });
});

describe("acceptance 5: identify the currently loaded PC AI model", () => {
  it("is an inference question with NO commands", () => {
    const plan = matchDevicePlan("Identify the currently loaded PC AI model.", onPhone)!;
    expect(plan.device).toBe("pc");
    expect(plan.purpose).toBe("model");
    expect(plan.commands).toHaveLength(0);
  });

  it("never implies filesystem access in the answer", () => {
    const device = { id: "pc" as const, os: "windows" as const, label: "Windows PC", transport: { kind: "local" as const }, workspace: "C:/x", inferenceEndpoint: "http://x" };
    const text = formatModelAnswer(device, {
      reachable: true, endpoint: "http://x", models: ["litt-builder:8k"],
      detail: "serving litt-builder:8k",
    });
    expect(text).toContain("litt-builder:8k");
    expect(text).toContain("not a claim about the PC's filesystem");
  });

  it("reports an unreachable endpoint honestly", () => {
    const device = { id: "pc" as const, os: "windows" as const, label: "Windows PC", transport: { kind: "local" as const }, workspace: null, inferenceEndpoint: "http://x" };
    const text = formatModelAnswer(device, {
      reachable: false, endpoint: "http://x", models: [], detail: "ETIMEDOUT",
    });
    expect(text).toContain("unavailable");
    expect(text).toContain("no files were read");
  });
});

describe("acceptance 6: execution location is always explicit", () => {
  it("names the device on every remote plan", () => {
    for (const request of [
      "check my pc health",
      "check my phone health",
      "inspect my pc repository",
      "check my pc performance",
    ]) {
      const plan = matchDevicePlan(request, onPhone);
      expect(plan?.device, request).toBeTruthy();
    }
  });

  it("formats every result line with the device that ran it", () => {
    const res: DeviceRunResult = {
      deviceId: "pc", deviceLabel: "Windows PC", transport: "ssh",
      command: { command: "systeminfo", args: [], raw: "systeminfo" },
      executed: "systeminfo", success: true, exitCode: 0,
      stdout: "Host Name: NITRO", stderr: "", ms: 912, refused: null, timedOut: false,
    };
    expect(formatDeviceResult(res)).toMatch(/^PC · systeminfo — exit 0 \(912ms\)/);
  });

  it("names the execution device and workspace in the footer", () => {
    const pc = { id: "pc" as const, os: "windows" as const, label: "Windows PC", transport: { kind: "ssh" as const, host: "h", port: 2222, user: "u", keyPath: null }, workspace: "C:/w", inferenceEndpoint: null };
    const footer = formatExecutionFooter(pc);
    expect(footer).toContain("Windows PC");
    expect(footer).toContain("C:/w");
    expect(footer).toContain("Tailscale bridge");
  });
});

describe("never silently execute on the wrong device", () => {
  it("does not match a mutation — it belongs on the mission path", () => {
    expect(matchDevicePlan("fix my slow PC", onPhone)).toBeNull();
    expect(matchDevicePlan("delete my phone workspace", onPhone)).toBeNull();
  });

  it("does not match unrelated questions", () => {
    expect(matchDevicePlan("what is a CPU", onPhone)).toBeNull();
    expect(matchDevicePlan("Explain React hooks", onPhone)).toBeNull();
  });

  it("does not turn a definitional question into a repo inspection", () => {
    expect(matchDevicePlan("explain the Windows file system", onPhone)).toBeNull();
    expect(matchDevicePlan("what is a phone workspace", onPhone)).toBeNull();
    // …but a real self-referencing question still routes.
    expect(matchDevicePlan("why is my PC slow", onPhone)?.purpose).toBe("health");
  });

  it("maps 'this machine' to the local device", () => {
    expect(detectDeviceTarget("check this machine's health", onPhone)).toBe("phone");
    expect(detectDeviceTarget("check this machine's health", onPc)).toBe("pc");
  });
});

describe("explicit device commands", () => {
  it("parses /pc and /phone multi-line command lists", () => {
    const pc = matchDevicePlan("/pc systeminfo\ntasklist", onPhone)!;
    expect(pc.device).toBe("pc");
    expect(pc.purpose).toBe("explicit");
    expect(pc.commands).toHaveLength(2);
    const phone = matchDevicePlan("/phone uname -a", onPhone)!;
    expect(phone.device).toBe("phone");
    expect(phone.commands[0]).toMatchObject({ command: "uname", args: ["-a"] });
  });

  it("returns null for an empty explicit command", () => {
    expect(matchDevicePlan("/pc", onPhone)).toBeNull();
    expect(matchDevicePlan("/phone   ", onPhone)).toBeNull();
  });
});

describe("diagnostics never need a project root", () => {
  it("builds commands that address the workspace by absolute path", () => {
    for (const cmd of workspaceCommands("C:/LiTT/Canonical-2026")) {
      expect(cmd.args[0]).toBe("-C");
      expect(cmd.args[1]).toBe("C:/LiTT/Canonical-2026");
    }
  });

  it("builds diagnostics with no path argument at all", () => {
    for (const cmd of diagnosticCommands("windows")) {
      expect(cmd.args).toHaveLength(0);
    }
  });
});

describe("health formatting keeps the four axes apart", () => {
  it("reports inference separately from filesystem", () => {
    const text = formatDeviceHealth({
      deviceId: "pc", label: "Windows PC", os: "windows", local: false,
      transportDetail: "u@h:2222",
      connection: { ok: true, detail: "ssh round trip ok", ms: 120 },
      execution: { ok: true, detail: "command execution permitted", ms: 120 },
      filesystem: { ok: false, detail: "permission denied", ms: 90, workspace: "C:/w", toplevel: null },
      inference: { reachable: true, endpoint: "http://h", models: ["m"], detail: "serving m" },
    });
    const lines = text.split("\n");
    expect(lines.some((l) => l.includes("connection") && l.includes("ok"))).toBe(true);
    expect(lines.some((l) => l.includes("filesystem") && l.includes("FAILED"))).toBe(true);
    expect(lines.some((l) => l.includes("inference") && l.includes("ok"))).toBe(true);
  });
});

describe("P0 2026-12-11: does not hijack a compound research request", () => {
  // Live-reproduced via the REAL interactive cockpit: the owner's reported
  // prompt names "active model" + "execution provider" inside a much larger
  // compound request, which MODEL_RE+MODEL_QUERY_RE alone matched (any
  // sentence containing the word "is" satisfies MODEL_QUERY_RE), returning
  // a zero-command "inference model identity" plan and completing in 0.1s
  // with no research, no CPU/RAM data and no synthesized answer. This is
  // the SAME failure class machine-lane.ts's isSystemDiagnosticRequest was
  // fixed for, in a different, independent classifier the cockpit also
  // calls — matchMachineLane() being correct does not cover this path.
  const compound =
    "Act as my personal AI systems engineer. Inspect my current CPU, RAM, " +
    "GPU and storage usage. Identify your active model, execution provider " +
    "and available tools. Research current Ollama performance optimization " +
    "techniques relevant to my hardware. Open three credible sources, " +
    "compare findings against my system, recommend five improvements and " +
    "provide verified citations. Do not modify anything.";

  it("falls through to the normal mission/model path instead of a bare model-identity plan", () => {
    expect(matchDevicePlan(compound, onPc)).toBeNull();
    expect(
      matchDevicePlan(
        "Identify your active model and execution provider, then research how to speed up Ollama and give me three sources.",
        onPc,
      ),
    ).toBeNull();
    expect(
      matchDevicePlan(
        "Check my CPU and RAM, then look into ways to speed up Ollama and find documentation on it.",
        onPc,
      ),
    ).toBeNull();
  });

  it("plain single-intent model/health/workspace requests are unaffected", () => {
    expect(matchDevicePlan("Identify the currently loaded PC AI model.", onPhone)!.purpose).toBe("model");
    expect(matchDevicePlan("Check my PC health.", onPhone)!.purpose).toBe("health");
    expect(matchDevicePlan("Inspect my Windows canonical repository.", onPhone)!.purpose).toBe("workspace");
  });
});
