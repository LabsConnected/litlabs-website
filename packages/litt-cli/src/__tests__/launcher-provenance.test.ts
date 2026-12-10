import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";

import {
  assessLauncherProvenance,
  parseLauncherShimTarget,
} from "../lib/launcher-provenance.js";

describe("launcher provenance", () => {
  const packageDir = "C:\\LiTT\\Canonical-2026\\packages\\litt-cli";
  const expectedEntry = win32.join(packageDir, "dist", "index.js");

  it("resolves pnpm Windows, PowerShell, and POSIX shims to one canonical entry", () => {
    const shimDir = "C:\\Users\\person\\AppData\\Local\\pnpm";
    const relative = "../../../../../LiTT/Canonical-2026/packages/litt-cli/dist/index.js";

    expect(parseLauncherShimTarget(win32.join(shimDir, "litt.CMD"), `node  "%~dp0\\..\\..\\..\\..\\..\\LiTT\\Canonical-2026\\packages\\litt-cli\\dist\\index.js" %*`))
      .toBe(expectedEntry);
    expect(parseLauncherShimTarget(win32.join(shimDir, "litt.ps1"), `& "node.exe"  "$basedir/${relative}" $args`))
      .toBe(expectedEntry);
    expect(parseLauncherShimTarget(win32.join(shimDir, "litt"), `exec node  "$basedir/${relative}" "$@"`))
      .toBe(expectedEntry);
  });

  it("resolves npm's find_dp0 Windows shim without treating dp0 as a directory", () => {
    const shim = "C:\\nvm4w\\nodejs\\litt.cmd";
    const content = `SET dp0=%~dp0\n"%_prog%"  "%dp0%\\node_modules\\@litlabs1\\litt-cli\\dist\\index.js" %*`;

    expect(parseLauncherShimTarget(shim, content)).toBe(
      "C:\\nvm4w\\nodejs\\node_modules\\@litlabs1\\litt-cli\\dist\\index.js",
    );
  });

  it("resolves the Termux dispatcher's unquoted assignment", () => {
    const shim = "/data/data/com.termux/files/home/bin/litt";
    const content = [
      "#!/data/data/com.termux/files/usr/bin/bash",
      "REAL_LITT=/data/data/com.termux/files/home/litt-e4485c113/packages/litt-cli/dist/index.js",
      'exec "$REAL_LITT" "$@"',
    ].join("\n");

    expect(parseLauncherShimTarget(shim, content)).toBe(
      "/data/data/com.termux/files/home/litt-e4485c113/packages/litt-cli/dist/index.js",
    );
  });

  it("treats a junction alias of the package entry as the same runtime", () => {
    const root = mkdtempSync(join(tmpdir(), "litt-link-"));
    const installed = join(root, "litt-cli");
    mkdirSync(join(installed, "dist"), { recursive: true });
    writeFileSync(join(installed, "dist", "index.js"), "// cli\n");
    const alias = join(root, "node_modules-alias");
    try {
      symlinkSync(installed, alias, process.platform === "win32" ? "junction" : "dir");
    } catch {
      // Some CI sandboxes forbid links; the string comparison is covered above.
      return;
    }

    const report = assessLauncherProvenance({
      packageDir: installed,
      runningEntry: join(alias, "dist", "index.js"),
      candidates: [{ path: join(root, "bin", "litt"), target: join(alias, "dist", "index.js") }],
    });

    expect(report.status).toBe("canonical");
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

  it("reports a dev build running directly as 'dev', not 'conflict'", () => {
    const installedEntry = "C:\\LiTT\\Install\\litt\\packages\\litt-cli\\dist\\index.js";
    const report = assessLauncherProvenance({
      packageDir,
      runningEntry: expectedEntry,
      devBuild: true,
      candidates: [
        { path: "C:\\nvm4w\\nodejs\\litt.cmd", target: installedEntry },
        { path: "C:\\nvm4w\\nodejs\\litt", target: installedEntry },
      ],
    });

    expect(report.status).toBe("dev");
    expect(report.conflicts).toEqual([]);
    expect(report.notes).toContain(`launcher targets another entry: ${installedEntry}`);
  });

  it("still reports a conflict in a dev build when the running entry is wrong", () => {
    const otherEntry = "C:\\elsewhere\\litt-cli\\dist\\index.js";
    const report = assessLauncherProvenance({
      packageDir,
      runningEntry: otherEntry,
      devBuild: true,
      candidates: [{ path: "C:\\nvm4w\\nodejs\\litt.cmd", target: expectedEntry }],
    });

    expect(report.status).toBe("conflict");
    expect(report.conflicts).toContain(`running entry differs: ${otherEntry}`);
  });

  it("stays canonical in a dev build when every launcher already matches", () => {
    const report = assessLauncherProvenance({
      packageDir,
      runningEntry: expectedEntry,
      devBuild: true,
      candidates: [{ path: "C:\\nvm4w\\nodejs\\litt.cmd", target: expectedEntry }],
    });

    expect(report.status).toBe("canonical");
    expect(report.notes).toEqual([]);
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
