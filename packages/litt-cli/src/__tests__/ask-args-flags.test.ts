/**
 * `litt ask "<question>" --yes` — trailing flags.
 *
 * Regression: flags were only recognised in a leading run, so a trailing
 * `--yes` stayed inside the question string. That (a) broke deterministic
 * routing (the direct-ops planner saw "... --yes" and returned null, sending
 * a 0-model edit through a 12s model loop), (b) reached the model as prompt
 * text, and (c) made the headless approval flag useless when written after
 * the prompt.
 */

import { describe, expect, it } from "vitest";
import { parseAskArgs } from "../commands/ask.js";
import { parseAskArgs as parseOutputArgs } from "../lib/ask-output.js";

describe("litt ask argument parsing", () => {
  it("strips --yes after the question", () => {
    const parsed = parseAskArgs(["append hello to notes.md", "--yes"]);
    expect(parsed.question).toBe("append hello to notes.md");
    expect(parsed.yes).toBe(true);
  });

  it("strips -y and --jsonl after the question", () => {
    const parsed = parseAskArgs(["what package is this", "-y", "--jsonl"]);
    expect(parsed.question).toBe("what package is this");
    expect(parsed.yes).toBe(true);
    expect(parsed.format).toBe("jsonl");
  });

  it("reads execution mode flags after the question", () => {
    expect(parseAskArgs(["explain this", "--agent"]).execMode).toBe("agent");
    expect(parseAskArgs(["explain this", "--chat"]).execMode).toBe("chat");
    expect(parseAskArgs(["explain this", "--exec", "code"]).execMode).toBe("code");
  });

  it("reads valueless-valued flags after the question without leaking values", () => {
    const parsed = parseAskArgs(["resume work", "--session", "abc123"]);
    expect(parsed.question).toBe("resume work");
    expect(parsed.session).toBe("abc123");
  });

  it("keeps everything after a bare -- as literal question text", () => {
    const parsed = parseAskArgs(["what does", "--", "--yes", "mean"]);
    expect(parsed.question).toBe("what does --yes mean");
    expect(parsed.yes).toBe(false);
  });

  it("agrees with the early-dispatch parser used by the CLI entrypoint", () => {
    const args = ["append hello to notes.md", "--yes"];
    expect(parseOutputArgs(args).question).toBe(parseAskArgs(args).question);
    expect(parseOutputArgs(["what is this", "--jsonl"]).question).toBe("what is this");
    expect(parseOutputArgs(["a", "--", "b"]).question).toBe("a b");
  });
});
