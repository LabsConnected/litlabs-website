import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LocalPathError,
  authorizedLocalRoots,
  resolveAuthorizedLocalPath,
} from "./local-paths";

let base: string;
let authorized: string;
let outside: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "litt-local-paths-"));
  authorized = join(base, "authorized");
  outside = join(base, "outside");
  mkdirSync(authorized, { recursive: true });
  mkdirSync(outside, { recursive: true });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const env = () => ({ LITT_LOCAL_PROJECT_ROOTS: authorized } as unknown as NodeJS.ProcessEnv);

describe("authorizedLocalRoots", () => {
  it("returns empty when unset", () => {
    expect(authorizedLocalRoots({} as unknown as NodeJS.ProcessEnv)).toEqual([]);
  });
  it("splits on the platform path delimiter", () => {
    const roots = authorizedLocalRoots({
      LITT_LOCAL_PROJECT_ROOTS: `${authorized};${outside}`,
    } as unknown as NodeJS.ProcessEnv);
    expect(roots).toHaveLength(2);
  });
});

describe("resolveAuthorizedLocalPath", () => {
  it("accepts a directory inside an authorized root and returns its realpath", () => {
    const project = join(authorized, "my-project");
    mkdirSync(project);
    const resolved = resolveAuthorizedLocalPath(project, env());
    expect(resolved).toBeTruthy();
    expect(resolved.toLowerCase()).toContain("my-project".toLowerCase());
  });

  it("accepts the authorized root itself", () => {
    const resolved = resolveAuthorizedLocalPath(authorized, env());
    expect(resolved).toBeTruthy();
  });

  it("rejects relative paths", () => {
    expect(() => resolveAuthorizedLocalPath("some/relative", env())).toThrowError(
      LocalPathError,
    );
    try {
      resolveAuthorizedLocalPath("some/relative", env());
    } catch (err) {
      expect((err as LocalPathError).code).toBe("NOT_ABSOLUTE");
    }
  });

  it("rejects empty input", () => {
    try {
      resolveAuthorizedLocalPath("   ", env());
      expect.unreachable();
    } catch (err) {
      expect((err as LocalPathError).code).toBe("NOT_ABSOLUTE");
    }
  });

  it("rejects nonexistent paths", () => {
    try {
      resolveAuthorizedLocalPath(join(authorized, "nope"), env());
      expect.unreachable();
    } catch (err) {
      expect((err as LocalPathError).code).toBe("NOT_FOUND");
    }
  });

  it("rejects files that are not directories", () => {
    const file = join(authorized, "file.txt");
    writeFileSync(file, "x");
    try {
      resolveAuthorizedLocalPath(file, env());
      expect.unreachable();
    } catch (err) {
      expect((err as LocalPathError).code).toBe("NOT_DIRECTORY");
    }
  });

  it("rejects paths outside authorized roots", () => {
    mkdirSync(join(outside, "project"), { recursive: true });
    try {
      resolveAuthorizedLocalPath(join(outside, "project"), env());
      expect.unreachable();
    } catch (err) {
      expect((err as LocalPathError).code).toBe("OUTSIDE_AUTHORIZED_ROOTS");
    }
  });

  it("rejects traversal that escapes the root", () => {
    mkdirSync(join(outside, "escape"), { recursive: true });
    const sneaky = join(authorized, "..", "outside", "escape");
    try {
      resolveAuthorizedLocalPath(sneaky, env());
      expect.unreachable();
    } catch (err) {
      expect((err as LocalPathError).code).toBe("OUTSIDE_AUTHORIZED_ROOTS");
    }
  });

  it("rejects symlink escapes out of the authorized root", () => {
    const secret = join(outside, "secret");
    mkdirSync(secret, { recursive: true });
    const link = join(authorized, "link-out");
    try {
      symlinkSync(secret, link, "junction");
    } catch {
      // Symlink creation needs privileges on some Windows setups;
      // skip rather than fail the suite.
      return;
    }
    try {
      resolveAuthorizedLocalPath(link, env());
      expect.unreachable();
    } catch (err) {
      expect((err as LocalPathError).code).toBe("OUTSIDE_AUTHORIZED_ROOTS");
    }
  });

  it("fails closed when no authorized roots are configured", () => {
    mkdirSync(join(authorized, "p"), { recursive: true });
    try {
      resolveAuthorizedLocalPath(join(authorized, "p"), {} as unknown as NodeJS.ProcessEnv);
      expect.unreachable();
    } catch (err) {
      expect((err as LocalPathError).code).toBe("NO_AUTHORIZED_ROOTS");
    }
  });
});
