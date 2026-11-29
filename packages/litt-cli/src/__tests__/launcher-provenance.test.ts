import { describe, expect, it } from "vitest";
import { join } from "node:path";

import {
  assessLauncherProvenance,
  parseLauncherShimTarget,
} from "../lib/launcher-provenance.js";

describe("launcher provenance", () => {
  const packageDir = "C:\\LiTT\\Canonical-2026\\packages\\litt-cli";
  const expectedEntry = join(packageDir, "dist", "index.js");

  it("resolves pnpm Windows, PowerShell, and POSIX shims to one canonical entry", () => {
    const shimDir = "C:\\Users\\person\\AppData\\Local\\pnpm";
    const relative = "../../../../../LiTT/Canonical-2026/packages/litt-cli/dist/index.js";

    expect(parseLauncherShimTarget(join(shimDir, "litt.CMD"), `node  "%~dp0\\..\\..\\..\\..\\..\\LiTT\\Canonical-2026\\packages\\litt-cli\\dist\\index.js" %*`))
      .toBe(expectedEntry);
    expect(parseLauncherShimTarget(join(shimDir, "litt.ps1"), `& "node.exe"  "$basedir/${relative}" $args`))
      .toBe(expectedEntry);
    expect(parseLauncherShimTarget(join(shimDir, "litt"), `exec node  "$basedir/${relative}" "$@"`))
      .toBe(expectedEntry);
  });

  it("reports a clean canonical runtime when every launcher executes the same entry", () => {
    const report = assessLauncherProvenance({
      packageDir,
      runningEntry: expectedEntry,
      candidates: [
        { path: "C:\\tools\\litt.ps1", target: expectedEntry },
        { path: "C:\\tools\\litt.CMD", target: expectedEntry },
      ],
    });

    expect(report.authoritativeEntry).toBe(expectedEntry);
    expect(report.status).toBe("canonical");
    expect(report.conflicts).toEqual([]);
  });

  it("fails when a shell wrapper executes a different compiled CLI", () => {
    const staleEntry = "C:\\retired\\litt-cli\\dist\\index.js";
    const report = assessLauncherProvenance({
      packageDir,
      runningEntry: staleEntry,
      candidates: [{ path: "Function:litt", target: staleEntry, kind: "function" }],
    });

    expect(report.status).toBe("conflict");
    expect(report.conflicts).toContain(`running entry differs: ${staleEntry}`);
  });

  it("fails when any file-backed launcher targets another CLI checkout", () => {
    const retiredEntry = "C:\\LiTT\\Retired\\packages\\litt-cli\\dist\\index.js";
    const report = assessLauncherProvenance({
      packageDir,
      runningEntry: expectedEntry,
      candidates: [
        { path: "C:\\tools\\litt.ps1", target: expectedEntry },
        { path: "C:\\old-tools\\litt.CMD", target: retiredEntry },
      ],
    });

    expect(report.status).toBe("conflict");
    expect(report.conflicts).toContain(`launcher targets another entry: ${retiredEntry}`);
  });
});
