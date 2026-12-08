/**
 * Tests for intent classification — CHAT vs COMMAND vs MISSION.
 *
 * Critical behavior:
 *   - Casual chat does NOT start a mission (no progress bar)
 *   - Slash commands are always "command"
 *   - Action words trigger "mission"
 */

import { describe, it, expect } from "vitest";
import { classifyIntent } from "../lib/intent.js";

describe("classifyIntent", () => {
  describe("command intent", () => {
    it("classifies slash commands as command", () => {
      expect(classifyIntent("/build")).toBe("command");
      expect(classifyIntent("/test")).toBe("command");
      expect(classifyIntent("/help")).toBe("command");
      expect(classifyIntent("/model")).toBe("command");
    });

    it("classifies slash commands with args as command", () => {
      expect(classifyIntent("/run pnpm build")).toBe("command");
      expect(classifyIntent("/route explain")).toBe("command");
    });
  });

  describe("chat intent", () => {
    it("classifies greetings as chat", () => {
      expect(classifyIntent("hi")).toBe("chat");
      expect(classifyIntent("hello")).toBe("chat");
      expect(classifyIntent("hey")).toBe("chat");
      expect(classifyIntent("sup")).toBe("chat");
      expect(classifyIntent("yo")).toBe("chat");
    });

    it("classifies casual phrases as chat", () => {
      expect(classifyIntent("whats up")).toBe("chat");
      expect(classifyIntent("what's up")).toBe("chat");
      expect(classifyIntent("how are you")).toBe("chat");
      expect(classifyIntent("who are you")).toBe("chat");
      expect(classifyIntent("what can you do")).toBe("chat");
    });

    it("classifies acknowledgments as chat", () => {
      expect(classifyIntent("thanks")).toBe("chat");
      expect(classifyIntent("thank you")).toBe("chat");
      expect(classifyIntent("ok")).toBe("chat");
      expect(classifyIntent("okay")).toBe("chat");
      expect(classifyIntent("cool")).toBe("chat");
      expect(classifyIntent("nice")).toBe("chat");
    });

    it("classifies questions as chat (when no action words)", () => {
      expect(classifyIntent("what is the meaning of life?")).toBe("chat");
      expect(classifyIntent("how does this work?")).toBe("chat");
      expect(classifyIntent("why is the sky blue?")).toBe("chat");
    });

    it("classifies short messages as chat", () => {
      expect(classifyIntent("hello there")).toBe("chat");
      expect(classifyIntent("bye")).toBe("chat");
    });
  });

  describe("mission intent", () => {
    it("classifies fix requests as mission", () => {
      expect(classifyIntent("fix the model picker enter key")).toBe("mission");
      expect(classifyIntent("fix the bug in auth")).toBe("mission");
    });

    it("classifies build requests as mission", () => {
      expect(classifyIntent("build the project")).toBe("mission");
      expect(classifyIntent("run the build")).toBe("mission");
    });

    it("classifies test requests as mission", () => {
      expect(classifyIntent("test the new feature")).toBe("mission");
      expect(classifyIntent("run tests")).toBe("mission");
    });

    it("classifies edit/refactor requests as mission", () => {
      expect(classifyIntent("edit the config file")).toBe("mission");
      expect(classifyIntent("refactor the auth module")).toBe("mission");
    });

    it("classifies implement/create requests as mission", () => {
      expect(classifyIntent("implement a new feature")).toBe("mission");
      expect(classifyIntent("create a new component")).toBe("mission");
    });

    it("classifies debug/inspect requests as mission", () => {
      expect(classifyIntent("debug the failing test")).toBe("mission");
      expect(classifyIntent("inspect the project structure")).toBe("mission");
    });

    it("classifies verify/check requests as mission", () => {
      expect(classifyIntent("verify the build works")).toBe("mission");
      expect(classifyIntent("check the type errors")).toBe("mission");
    });

    it("classifies scan/audit/diagnose requests as mission", () => {
      expect(classifyIntent("scan and see whats needed")).toBe("mission");
      expect(classifyIntent("scan the project")).toBe("mission");
      expect(classifyIntent("audit the repo")).toBe("mission");
      expect(classifyIntent("diagnose this project")).toBe("mission");
    });

    it("classifies long requests WITHOUT action words as chat (length is not execution)", () => {
      expect(classifyIntent("I need you to look into this really long request that doesn't have action words")).toBe("chat");
    });
  });

  describe("edge cases", () => {
    it("question with 'fix' is mission (not chat)", () => {
      expect(classifyIntent("can you fix the test?")).toBe("mission");
    });

    it("question with 'build' is mission (not chat)", () => {
      expect(classifyIntent("should we build this?")).toBe("mission");
    });

    it("short message with 'fix' is mission", () => {
      expect(classifyIntent("fix it")).toBe("mission");
    });

    it("short message with 'run' is mission", () => {
      expect(classifyIntent("run it")).toBe("mission");
    });
  });

  // ─── P0: speech acts must NEVER become missions ───────────────────
  // A mission word ("test", "build", "run") appearing inside the
  // content to repeat/say must not hijack a conversational request.
  describe("speech acts (response-only) are chat, not mission", () => {
    it("'Say exactly: LiTT model test successful' is chat", () => {
      expect(classifyIntent("Say exactly: LiTT model test successful")).toBe("chat");
    });

    it("'Reply with exactly: build passed' is chat", () => {
      expect(classifyIntent("Reply with exactly: build passed")).toBe("chat");
    });

    it("'Repeat: run tests' is chat", () => {
      expect(classifyIntent("Repeat: run tests")).toBe("chat");
    });

    it("'say hello world' is chat", () => {
      expect(classifyIntent("say hello world")).toBe("chat");
    });

    it("'reply OK' is chat", () => {
      expect(classifyIntent("Reply OK")).toBe("chat");
    });

    it("'respond with: deploy succeeded' is chat", () => {
      expect(classifyIntent("respond with: deploy succeeded")).toBe("chat");
    });

    it("'echo: run the build now' is chat", () => {
      expect(classifyIntent("echo: run the build now")).toBe("chat");
    });

    it("'answer with: test passed' is chat", () => {
      expect(classifyIntent("answer with: test passed")).toBe("chat");
    });

    it("politeness-wrapped speech act ('can you say: build ok') is chat", () => {
      expect(classifyIntent("can you say: build ok")).toBe("chat");
    });

    it("politeness-wrapped speech act ('please reply with: test done') is chat", () => {
      expect(classifyIntent("please reply with: test done")).toBe("chat");
    });
  });

  // ─── P0: informational requests are chat, not mission ────────────
  describe("informational requests are chat, not mission", () => {
    it("'Explain what npm run build does' is chat", () => {
      expect(classifyIntent("Explain what npm run build does")).toBe("chat");
    });

    it("'What does pnpm test do?' is chat", () => {
      expect(classifyIntent("What does pnpm test do?")).toBe("chat");
    });

    it("'explain how the test runner works' is chat", () => {
      expect(classifyIntent("explain how the test runner works")).toBe("chat");
    });

    it("'how do I run the tests?' is chat", () => {
      expect(classifyIntent("how do I run the tests?")).toBe("chat");
    });

    it("'what is a build step?' is chat", () => {
      expect(classifyIntent("what is a build step?")).toBe("chat");
    });

    it("'describe the deploy pipeline' is chat", () => {
      expect(classifyIntent("describe the deploy pipeline")).toBe("chat");
    });

    it("'summarize the test results' is chat", () => {
      expect(classifyIntent("summarize the test results")).toBe("chat");
    });

    it("politeness-wrapped info ('can you explain what build does') is chat", () => {
      expect(classifyIntent("can you explain what build does")).toBe("chat");
    });
  });

  // ─── P0: genuine action requests are STILL mission ───────────────
  // The fix must not weaken real mission detection.
  describe("genuine action requests remain mission", () => {
    it("'Run the tests' is mission", () => {
      expect(classifyIntent("Run the tests")).toBe("mission");
    });

    it("'Build the project' is mission", () => {
      expect(classifyIntent("Build the project")).toBe("mission");
    });

    it("'Test this repository' is mission", () => {
      expect(classifyIntent("Test this repository")).toBe("mission");
    });

    it("'Create hello.txt' is mission", () => {
      expect(classifyIntent("Create hello.txt")).toBe("mission");
    });

    it("'Inspect this repository' is mission", () => {
      expect(classifyIntent("Inspect this repository")).toBe("mission");
    });

    it("'run tests' is mission", () => {
      expect(classifyIntent("run tests")).toBe("mission");
    });

    it("'fix the bug' is mission", () => {
      expect(classifyIntent("fix the bug")).toBe("mission");
    });

    it("'deploy the app' is mission", () => {
      expect(classifyIntent("deploy the app")).toBe("mission");
    });
  });

  describe("standalone code-generation requests are chat, not mission", () => {
    it("'write a function to validate an email address' is chat", () => {
      expect(classifyIntent("write a function to validate an email address")).toBe("chat");
    });

    it("'write a regex for phone numbers' is chat", () => {
      expect(classifyIntent("write a regex for phone numbers")).toBe("chat");
    });

    it("'write me a script that reverses a string' is chat", () => {
      expect(classifyIntent("write me a script that reverses a string")).toBe("chat");
    });

    it("'write a python class for a linked list' is chat", () => {
      expect(classifyIntent("write a python class for a linked list")).toBe("chat");
    });

    it("naming a real file still routes to mission", () => {
      expect(classifyIntent("write a function to validate emails in utils.ts")).toBe("mission");
    });

    it("an explicit project self-reference still routes to mission", () => {
      expect(classifyIntent("write a function to validate emails in my project")).toBe("mission");
    });

    it("'write unit tests for auth.ts' still routes to mission (names a file)", () => {
      expect(classifyIntent("write unit tests for auth.ts")).toBe("mission");
    });

    it("explicit save/add-to-project phrasing still routes to mission", () => {
      expect(classifyIntent("write a function to validate emails and add it to the project")).toBe("mission");
    });
  });

  // ─── READ intent — bounded read-only project inspection ───────────
  describe("read intent — bounded project inspection queries", () => {
    it("'what framework is this' is read", () => {
      expect(classifyIntent("what framework is this")).toBe("read");
    });

    it("'what package manager is this' is read", () => {
      expect(classifyIntent("what package manager is this")).toBe("read");
    });

    it("'what scripts are available' is read", () => {
      expect(classifyIntent("what scripts are available")).toBe("read");
    });

    it("'what dependencies does this use' is read", () => {
      expect(classifyIntent("what dependencies does this use")).toBe("read");
    });

    it("'what files changed' is read", () => {
      expect(classifyIntent("what files changed")).toBe("read");
    });

    it("'show recent commits' is read", () => {
      expect(classifyIntent("show recent commits")).toBe("read");
    });

    it("'tell me the framework and branch' is read", () => {
      expect(classifyIntent("tell me the framework and branch")).toBe("read");
    });

    it("'what framework and branch is this' is read", () => {
      expect(classifyIntent("what framework and branch is this")).toBe("read");
    });

    it("'which package manager' is read", () => {
      expect(classifyIntent("which package manager")).toBe("read");
    });

    // Owner acceptance 2026-12-04: "in my current workspace" names the
    // workspace itself — a bounded project.list_files read, never a
    // model-driven mission that can fabricate directory names.
    it("'list the top-level directories in my current workspace' is read", () => {
      expect(classifyIntent("List the top-level directories in my current workspace")).toBe("read");
    });

    it("'list directories in my current workspace' is read", () => {
      expect(classifyIntent("list directories in my current workspace")).toBe("read");
    });

    it("'show folders in the current project' is read", () => {
      expect(classifyIntent("show folders in the current project")).toBe("read");
    });

    it("'inspect the auth package' is read, not mission (bounded package identity, project.inspect_package answers it)", () => {
      expect(classifyIntent("inspect the auth package")).toBe("read");
    });

    it("'analyze the package manager' is read", () => {
      expect(classifyIntent("analyze the package manager")).toBe("read");
    });

    it("'diagnose the dependencies' is read", () => {
      expect(classifyIntent("diagnose the dependencies")).toBe("read");
    });

    it("'fix the package.json file' stays mission — fix is a mutation verb, not an investigative one", () => {
      expect(classifyIntent("fix the package.json file")).toBe("mission");
    });

    it("'inspect the stack trace for this error' stays mission (stack trace is not a package-identity question)", () => {
      expect(classifyIntent("inspect the stack trace for this error")).toBe("mission");
    });

    it("'diagnose the scripts that are failing in CI' stays mission (CI scripts is not npm-scripts identity)", () => {
      expect(classifyIntent("diagnose the scripts that are failing in CI")).toBe("mission");
    });

    // Existing boundary tests that must still pass unchanged:
    it("'inspect the project structure' is still mission (no package-identity noun)", () => {
      expect(classifyIntent("inspect the project structure")).toBe("mission");
    });

    it("'inspect this repo and tell me the framework and branch' is still mission (whole-codebase scope)", () => {
      expect(classifyIntent("inspect this repo and tell me the framework and branch")).toBe("mission");
    });
  });

  describe("read vs chat boundary", () => {
    it("'what is TypeScript' is chat (general knowledge, not project state)", () => {
      expect(classifyIntent("what is TypeScript")).toBe("chat");
    });

    it("'what is the meaning of life' is chat (not project state)", () => {
      expect(classifyIntent("what is the meaning of life")).toBe("chat");
    });

    it("'explain what framework means' is chat (info prefix)", () => {
      expect(classifyIntent("explain what framework means")).toBe("chat");
    });

    it("'what does npm run build do' is chat (info prefix)", () => {
      expect(classifyIntent("what does npm run build do")).toBe("chat");
    });
  });

  // ─── Regression: "changed"/"changes" must not hijack READ into MISSION ───
  // MISSION_TRIGGERS' "change" must match only the whole word "change",
  // never as a substring of "changed"/"changes" — otherwise a read-only
  // "what changed" question is misrouted into the full mission lifecycle.
  describe("read: 'changed'/'changes' inflections do not trigger mission (word-boundary regression)", () => {
    it("'what changed?' is read", () => {
      expect(classifyIntent("what changed?")).toBe("read");
    });

    it("'show me what changed' is read", () => {
      expect(classifyIntent("show me what changed")).toBe("read");
    });

    it("'summarize the changes' is read", () => {
      expect(classifyIntent("summarize the changes")).toBe("read");
    });

    it("'what files changed?' is read", () => {
      expect(classifyIntent("what files changed?")).toBe("read");
    });

    it("'show me the last 3 git commits and summarize what changed' is read", () => {
      expect(classifyIntent("show me the last 3 git commits and summarize what changed")).toBe("read");
    });
  });

  // ─── Regression: genuine mutation requests using "change"/"changes" ───
  // The word-boundary fix above must not weaken real mission detection —
  // an imperative "change ..." or "make ... changes" is still a mutation.
  describe("mission: genuine 'change' action requests still route to mission", () => {
    it("'change this file' is mission", () => {
      expect(classifyIntent("change this file")).toBe("mission");
    });

    it("'make these changes' is mission", () => {
      expect(classifyIntent("make these changes")).toBe("mission");
    });

    it("'change the API route' is mission", () => {
      expect(classifyIntent("change the API route")).toBe("mission");
    });

    it("'update the implementation' is mission", () => {
      expect(classifyIntent("update the implementation")).toBe("mission");
    });

    it("'fix the broken build' is mission", () => {
      expect(classifyIntent("fix the broken build")).toBe("mission");
    });
  });

  describe("read vs mission boundary", () => {
    it("'inspect this repo and tell me the framework and branch' is mission", () => {
      expect(classifyIntent("inspect this repo and tell me the framework and branch")).toBe("mission");
    });

    it("'scan this repo and tell me what needs attention' is mission", () => {
      expect(classifyIntent("scan this repo and tell me what needs attention")).toBe("mission");
    });

    it("'audit the repo' is mission", () => {
      expect(classifyIntent("audit the repo")).toBe("mission");
    });

    it("'fix the framework' is mission", () => {
      expect(classifyIntent("fix the framework")).toBe("mission");
    });
  });

  // P0 regression: an interactive-acceptance report found that a plain
  // coding QUESTION ("Write a TypeScript function that validates an email
  // address. Include a code block and a short explanation. Do not execute
  // commands or modify files.") incorrectly entered the full mission
  // lifecycle, executed a tool, and failed — because "write" was an
  // unconditional MISSION_TRIGGERS word with no carve-out for its equally
  // common content-production sense (the same sense conversational.ts's
  // DIRECT_IMPERATIVE_RE already gives it, alongside "compose"/"describe").
  // "generate" has the identical overload. Fixed by requiring real project
  // evidence (PROJECT_REFERENCE_RE) before these two specific verbs count
  // as a mission signal — see AMBIGUOUS_CREATION_VERBS in intent.ts.
  describe("ambiguous creation verbs ('write'/'generate') — P0 regression", () => {
    it("the exact reported prompt is chat, not mission", () => {
      expect(
        classifyIntent(
          "Write a TypeScript function that validates an email address. Include a code block and a short explanation. Do not execute commands or modify files.",
        ),
      ).toBe("chat");
    });

    it("'write a function that adds two numbers' is chat (no prohibition clause needed)", () => {
      expect(classifyIntent("Write a function that adds two numbers.")).toBe("chat");
    });

    it("'write a poem about autumn' is chat", () => {
      expect(classifyIntent("Write a poem about autumn.")).toBe("chat");
    });

    it("'generate a TypeScript function that validates an email address' is chat", () => {
      expect(classifyIntent("Generate a TypeScript function that validates an email address.")).toBe("chat");
    });

    it("'generate a UUID example in Python' is chat", () => {
      expect(classifyIntent("Generate a UUID example in Python.")).toBe("chat");
    });

    it("'write a new README for this project' is still mission (real project reference)", () => {
      expect(classifyIntent("Write a new README for this project")).toBe("mission");
    });

    it("'write the fix in src/auth.ts' is still mission (real file path)", () => {
      expect(classifyIntent("write the fix in src/auth.ts")).toBe("mission");
    });

    it("'write a test and run tests' is still mission (an unambiguous trigger — 'run' — co-occurs)", () => {
      expect(classifyIntent("write a test and run tests")).toBe("mission");
    });

    it("unrelated creation verbs are unaffected: 'create a new component' stays mission", () => {
      expect(classifyIntent("create a new component")).toBe("mission");
    });

    it("unrelated creation verbs are unaffected: 'implement a new feature' stays mission", () => {
      expect(classifyIntent("implement a new feature")).toBe("mission");
    });

    it("unrelated creation verbs are unaffected: 'build the project' stays mission", () => {
      expect(classifyIntent("build the project")).toBe("mission");
    });
  });

  // ─── P0 regression (2026-12-05 final-acceptance failure): a bare
  // MISSION_TRIGGERS word appearing mid-clause, in CONTENT describing what
  // the requested code/text should do, is not the user's commanded action
  // and must not hijack a display-only request. The AMBIGUOUS_CREATION_VERBS
  // carve-out above only gated "write"/"generate" themselves; it did nothing
  // for an unrelated trigger word ("add", "test", "update", "check", ...)
  // elsewhere in the same sentence, because hasMissionSignal scanned the
  // WHOLE text for any trigger word rather than checking each clause's own
  // leading verb. Live repro: "write a TypeScript function to add two
  // numbers" wrote src/add.ts and ran a full mission instead of answering.
  describe("mission-trigger words as CONTENT, not the commanded verb — P0 regression", () => {
    it("'write a TypeScript function to add two numbers' is chat ('add' is content, not the command)", () => {
      expect(classifyIntent("write a TypeScript function to add two numbers")).toBe("chat");
    });

    it("'write an add function in TypeScript' is chat", () => {
      expect(classifyIntent("write an add function in TypeScript")).toBe("chat");
    });

    it("'write a function that checks if a number is prime' is chat ('checks' is content)", () => {
      expect(classifyIntent("write a function that checks if a number is prime")).toBe("chat");
    });

    it("'write a script to update a counter variable' is chat ('update' is content)", () => {
      expect(classifyIntent("write a script to update a counter variable")).toBe("chat");
    });

    it("'give me a python script to test string palindromes' is chat (no project evidence, no leading trigger)", () => {
      expect(classifyIntent("give me a python script to test string palindromes")).toBe("chat");
    });

    it("a coordinated second command clause still counts: 'write a test and run tests' is still mission", () => {
      expect(classifyIntent("write a test and run tests")).toBe("mission");
    });

    it("modal-question mission requests still route to mission: 'should we build this?'", () => {
      expect(classifyIntent("should we build this?")).toBe("mission");
    });
  });
});
