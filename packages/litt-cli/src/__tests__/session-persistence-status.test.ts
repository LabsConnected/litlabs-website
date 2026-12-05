import { describe, it, expect } from "vitest";
import { sessionPersistenceFailure } from "../ink/session-persistence-status.js";

describe("sessionPersistenceFailure", () => {
  it("formats a session-save error as a short, expandable activity entry", () => {
    const path = "C:\\Users\\larry\\.litt\\sessions.json";
    const error = new Error(
      `Failed to save session: could not replace ${path} (EPERM: operation not permitted, rename) `
      + `after 3 attempts — current turn was not saved; previously saved sessions were preserved.`,
    );

    const entry = sessionPersistenceFailure(error);

    expect(entry.type).toBe("error");
    expect(entry.tag).toBe("SAVE");
    expect(entry.semantic).toBe("failed");
    expect(entry.text).toContain("not saved");
    expect(entry.text.length).toBeLessThan(80);
    expect(entry.fullText).toContain(path);
    expect(entry.fullText).toContain("EPERM");
    expect(entry.fullText).toContain("previously saved sessions were preserved");
  });

  it("handles a non-Error throw without crashing", () => {
    const entry = sessionPersistenceFailure("plain string failure");

    expect(entry.type).toBe("error");
    expect(entry.fullText).toBe("plain string failure");
  });
});
