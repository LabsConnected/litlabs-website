/**
 * Deterministic direct-ops planner — only fully-parameterized requests
 * become ops; anything ambiguous returns null for the model path.
 */
import { describe, expect, it } from "vitest";
import { planDirectOps, parseCommandArgv } from "../lib/direct-ops.js";

describe("planDirectOps", () => {
  it("plans file creation with quoted and bare content", () => {
    expect(planDirectOps("create a file called hello.txt containing the word hi")).toEqual([
      { kind: "tool", toolId: "project.write_file", args: { path: "hello.txt", content: "hi" }, label: "Writing file hello.txt" },
    ]);
    expect(planDirectOps("write notes.md with 'hello world'")).toEqual([
      { kind: "tool", toolId: "project.write_file", args: { path: "notes.md", content: "hello world" }, label: "Writing file notes.md" },
    ]);
  });

  it("does not let the 'note' noun eat a notes.* filename", () => {
    const ops = planDirectOps("create notes.txt containing hi");
    expect(ops?.[0]).toMatchObject({ args: { path: "notes.txt" } });
  });

  it("plans multi-step create/run/report chains", () => {
    const ops = planDirectOps("create a.txt then run echo done then tell me what it printed");
    expect(ops?.map((o) => o.kind)).toEqual(["tool", "tool", "report"]);
    expect(ops?.[1]).toMatchObject({ toolId: "project.run", args: { command: "echo", args: ["done"] } });
  });

  it("resolves anaphora to the file written earlier in the same request", () => {
    const ops = planDirectOps("create hello.txt containing hi then print its contents");
    expect(ops).toHaveLength(2);
    expect(ops?.[1]).toMatchObject({ toolId: "project.read_file", args: { path: "hello.txt" } });
  });

  it("refuses anaphora with no prior write in the request", () => {
    expect(planDirectOps("print its contents")).toBeNull();
  });

  it("plans a named-file read whose tail only asks about the contents", () => {
    // Live Android qualification failure: "read fixture.txt and tell me what
    // the seed line is" reached litt-coder:16k instead of opening the file,
    // so the fixture's "seed line" never appeared in the answer. The read is
    // deterministic; the trailing question is answered by the real content.
    expect(planDirectOps("read fixture.txt and tell me what the seed line is"))
      .toMatchObject([{ toolId: "project.read_file", args: { path: "fixture.txt" } }]);
    expect(planDirectOps("read the file fixture.txt and report the seed line"))
      .toMatchObject([{ toolId: "project.read_file", args: { path: "fixture.txt" } }]);
    expect(planDirectOps("Read `fixture.txt` and tell me what it says."))
      .toMatchObject([{ toolId: "project.read_file", args: { path: "fixture.txt" } }]);
  });

  it("plans direct content questions about one named file", () => {
    expect(planDirectOps("what's in fixture.txt?"))
      .toMatchObject([{ toolId: "project.read_file", args: { path: "fixture.txt" } }]);
    expect(planDirectOps("what does fixture.txt contain?"))
      .toMatchObject([{ toolId: "project.read_file", args: { path: "fixture.txt" } }]);
  });

  it("refuses a read whose tail introduces new work", () => {
    expect(planDirectOps("read fixture.txt and then create out.txt")).toBeNull();
    expect(planDirectOps("read fixture.txt and run rm -rf .")).toBeNull();
  });

  it("plans read, list, git, and literal run ops", () => {
    expect(planDirectOps("read hello.txt")).toMatchObject([{ toolId: "project.read_file" }]);
    expect(planDirectOps("list files in src")).toMatchObject([{ toolId: "project.list_files", args: { path: "src" } }]);
    expect(planDirectOps("git status")).toMatchObject([{ toolId: "project.status" }]);
    expect(planDirectOps("run cat hello.txt")).toMatchObject([{ toolId: "project.run", args: { command: "cat", args: ["hello.txt"] } }]);
  });

  it("plans text replacement as a read+write pair", () => {
    const ops = planDirectOps("replace foo with bar in file hello.txt");
    expect(ops).toEqual([
      { kind: "file_replace", path: "hello.txt", find: "foo", replace: "bar", label: "Editing hello.txt" },
    ]);
    expect(planDirectOps("in hello.txt replace foo with bar")).toEqual(ops);
  });

  it("keeps 'by'/'with' inside the find text from misparsing the separator", () => {
    // Regression: the lazy (.+?) find stopped at the first " by "/" with ",
    // so "replace Built by litt ask with X in f" planned find="Built",
    // replace="litt ask with X by litt ask"-style corruption on disk.
    expect(planDirectOps("replace Built by litt ask with Edited in real.html")).toEqual([
      { kind: "file_replace", path: "real.html", find: "Built by litt ask", replace: "Edited", label: "Editing real.html" },
    ]);
    expect(planDirectOps("in real.html replace Built by litt ask with Edited")).toEqual([
      { kind: "file_replace", path: "real.html", find: "Built by litt ask", replace: "Edited", label: "Editing real.html" },
    ]);
    // "by" as the actual separator still works when "with" is absent.
    expect(planDirectOps("replace foo by bar in hello.txt")).toEqual([
      { kind: "file_replace", path: "hello.txt", find: "foo", replace: "bar", label: "Editing hello.txt" },
    ]);
  });

  it("rejects shell metacharacters and interpreter commands", () => {
    expect(planDirectOps("run echo hi && rm -rf /")).toBeNull();
    expect(planDirectOps("run cat a.txt | grep foo")).toBeNull();
    expect(planDirectOps("run bash script.sh")).toBeNull();
  });

  it("executes an explicitly delimited command and refuses prose-derived argv", () => {
    // W2e/W2c live regressions: a delimited command is literal; an
    // undelimited sentence must never become argv.
    expect(planDirectOps("Run `node --version` and report the output.")).toEqual([
      { kind: "tool", toolId: "project.run", args: { command: "node", args: ["--version"] }, label: "Running node" },
    ]);
    expect(planDirectOps("Run node --version in the project and report the exact version string.")).toBeNull();
    expect(planDirectOps("Execute the existing script runme.js with node and report exactly what it prints.")).toBeNull();
    expect(planDirectOps("run cat hello.txt")).toMatchObject([{ toolId: "project.run" }]);
    expect(planDirectOps("run powershell -c Get-ChildItem")).toBeNull();
  });

  it("rejects non-literal 'run a command that…' phrasing for the model path", () => {
    expect(planDirectOps("run a command that prints its contents")).toBeNull();
  });

  it("plans create-then-replace without swallowing the second clause", () => {
    // Regression: "replace" was not a decomposition verb, so the whole
    // prompt became one write clause whose content captured the
    // replace instruction verbatim.
    const ops = planDirectOps(
      "create a file called f.txt containing foo bar, then replace foo with baz in file f.txt",
    );
    expect(ops).toEqual([
      { kind: "tool", toolId: "project.write_file", args: { path: "f.txt", content: "foo bar" }, label: "Writing file f.txt" },
      { kind: "file_replace", path: "f.txt", find: "foo", replace: "baz", label: "Editing f.txt" },
    ]);
  });

  it("returns null for report-only and ambiguous prompts", () => {
    expect(planDirectOps("explain this code")).toBeNull();
    expect(planDirectOps("what is the weather in 49456")).toBeNull();
    expect(planDirectOps("tell me a joke")).toBeNull();
  });

  it("returns null when any clause is unplannable", () => {
    expect(planDirectOps("create a.txt then explain the architecture")).toBeNull();
  });

  it("returns null for oversized input", () => {
    expect(planDirectOps("x".repeat(2001))).toBeNull();
  });
});

describe("parseCommandArgv", () => {
  it("splits on whitespace honoring quotes", () => {
    expect(parseCommandArgv('echo "a b" c')).toEqual(["echo", "a b", "c"]);
    expect(parseCommandArgv("git commit -m 'two words'")).toEqual(["git", "commit", "-m", "two words"]);
  });
  it("returns null on unterminated quotes and empty input", () => {
    expect(parseCommandArgv('echo "unterminated')).toBeNull();
    expect(parseCommandArgv("   ")).toBeNull();
  });
});

describe("pronoun follow-ups", () => {
  it("does not plan a project.run of the literal command \"it\"", () => {
    // Measured: this prompt planned `project.run` with command "it",
    // created no file, and reported a bogus exit -1. The write clause is
    // descriptive (no literal content), so the whole request still stays
    // off the direct path — the sequential runner resolves "run it".
    expect(planDirectOps("Create calc.js that adds 2 + 3 and prints the result, then run it.")).toBeNull();
  });
  it("still plans an explicitly delimited command", () => {
    const ops = planDirectOps("Run `node --version` and report the output.");
    expect(ops?.[0]).toMatchObject({ kind: "tool", toolId: "project.run", args: { command: "node" } });
  });
  it("plans create-then-run for a literal file with a known runtime", () => {
    expect(planDirectOps("create hello.js containing console.log(40 + 2) then run it")).toEqual([
      { kind: "tool", toolId: "project.write_file", args: { path: "hello.js", content: "console.log(40 + 2)" }, label: "Writing file hello.js" },
      { kind: "run_file", path: "hello.js", runtimes: [["node"]], label: "Running hello.js" },
    ]);
  });
  it("plans python and shell runtimes by extension", () => {
    const py = planDirectOps("create calc.py containing print(6 * 7) then execute it");
    expect(py?.[1]).toMatchObject({ kind: "run_file", path: "calc.py" });
    const sh = planDirectOps("create run.sh containing echo hi then run it");
    if (process.platform === "win32") {
      expect(sh).toBeNull();
    } else {
      expect(sh?.[1]).toMatchObject({ kind: "run_file", path: "run.sh", runtimes: [["sh"]] });
    }
  });
  it("returns null when the written file has no known runtime", () => {
    expect(planDirectOps("create notes.txt containing hi then run it")).toBeNull();
  });
  it("returns null for a pronoun run with no prior write in the request", () => {
    expect(planDirectOps("run it")).toBeNull();
    expect(planDirectOps("create a.txt then run it then run it")).toBeNull();
  });
});
