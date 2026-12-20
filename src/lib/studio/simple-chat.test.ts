import { describe, expect, it } from "vitest";
import {
  isCapabilityQuestion,
  isOrdinaryConversation,
  isOrdinaryConversationEligible,
  isSimpleChatEligible,
  isSimpleChatMessage,
  isTargetlessRemark,
  littCapabilityAnswer,
  namedFreeLaneFailure,
  simpleChatPrompt,
} from "./simple-chat";

describe("isSimpleChatMessage", () => {
  it("matches Larry's live failures and bare greetings", () => {
    for (const m of [
      "What's up",
      "are you working yet",
      "hi",
      "hello!",
      "you there?",
      "good morning",
      "thanks",
    ]) {
      expect(isSimpleChatMessage(m), m).toBe(true);
    }
  });

  it("never steals a task, question, or build request", () => {
    for (const m of [
      "are you working on the homepage yet",
      "what's up with my preview",
      "build me a website for a dog groomer",
      "is the terminal working",
      "change the hero text to Hello",
      "what is the capital of Michigan",
      "",
    ]) {
      expect(isSimpleChatMessage(m), m).toBe(false);
    }
  });

  // Larry's spoken greeting from the 2026-12-19 11:46 PM recording:
  // "hey what's up" missed every pattern (the greeting-tail fallback
  // bans tails containing "what"), rode the heavy V1 lane, and failed
  // like a job. The greeting-prefixed form is a bare greeting too.
  it("matches a greeting-prefixed what's up (Larry's recorded greeting)", () => {
    for (const m of [
      "hey what's up",
      "Hey, what's up?",
      "hi what's up",
      "hello what's up!",
      "yo what's up",
    ]) {
      expect(isSimpleChatMessage(m), m).toBe(true);
    }
  });

  it("never steals a greeting-prefixed what's up with a topic or task attached", () => {
    for (const m of [
      "hey what's up with my preview",
      "hey what's up, build me a website",
      "yo what's up doc",
      "hi what's up with the deploy",
    ]) {
      expect(isSimpleChatMessage(m), m).toBe(false);
    }
  });
});

describe("isSimpleChatMessage — greeting + status checks (2026-12-20)", () => {
  it("matches spoken-style greetings with status checks", () => {
    for (const m of [
      "hey what's up",
      "Hey, what's up?",
      "hi how are you",
      "hello how are you doing today",
      "hey how's it going",
      "hi larry",
      "hey litt",
    ]) {
      expect(isSimpleChatMessage(m), m).toBe(true);
    }
  });

  it("never sends a greeting with a task to the fast lane", () => {
    for (const m of [
      "hey what's up with my preview",
      "hey build me a site",
      "hi how are you make the header blue",
      "hey, can you add a booking form",
    ]) {
      expect(isSimpleChatMessage(m), m).toBe(false);
    }
  });
});

describe("isSimpleChatMessage — voice attention / transport checks (2026-12-18)", () => {
  it("matches bare mic / attention checks, spoken style included", () => {
    for (const m of [
      "can you hear me now",
      "Can you hear me?",
      "could you hear me",
      "can you see me",
      "could you see me now",
      "are you listening",
      "Are you hearing me?",
      "mic check",
      "Mike check!",
      "is this thing on",
      "is this thing on?",
    ]) {
      expect(isSimpleChatMessage(m), m).toBe(true);
    }
  });

  it("never steals a polite command or a check-in with a task attached", () => {
    for (const m of [
      "can you make the header blue",
      "can you add a booking form",
      "can you hear me? now make the header blue",
      "can you hear me now make the header blue",
      "can you see my screen",
      "are you listening to the build logs",
    ]) {
      expect(isSimpleChatMessage(m), m).toBe(false);
    }
  });

  it("keeps bare affirmations on the continuation path, not the fast lane", () => {
    for (const m of ["yes", "yeah", "go ahead", "do it", "sounds good, do it"]) {
      expect(isSimpleChatMessage(m), m).toBe(false);
    }
  });

  it("stays eligible through isSimpleChatEligible on the Auto default", () => {
    expect(isSimpleChatEligible("can you hear me now", { category: "auto", model: "auto" })).toBe(true);
    expect(isSimpleChatEligible("can you hear me now", { category: "local" })).toBe(false);
  });
});

describe("isSimpleChatMessage — greetings with tails and apologies (2026-12-18)", () => {
  it("matches Larry's Dec 18 live failures: greeting + self-introduction, bare apology", () => {
    for (const m of [
      "hi Larry this is lit",
      "hi larry this is lit",
      "hey can you hear me",
      "sorry",
      "so sorry",
      "my bad",
    ]) {
      expect(isSimpleChatMessage(m), m).toBe(true);
    }
  });

  it("never lets a greeting smuggle a task into the fast lane", () => {
    for (const m of [
      "hi, can you make the header blue",
      "hey build me a site",
      "hello, please add a booking form",
      "hi Larry, this is broken, fix it",
    ]) {
      expect(isSimpleChatMessage(m), m).toBe(false);
    }
  });

  it("keeps a bare greeting with a common-word tail on the normal path", () => {
    // "hello there" is the messages-route suite's canonical
    // normal-path conversational message (V1 fallback, cancellation,
    // and turnKind contracts are exercised through it) — the fast
    // lane's greeting shape is the self-introduction only.
    expect(isSimpleChatMessage("hello there")).toBe(false);
    expect(isSimpleChatMessage("hey everyone")).toBe(false);
  });
});

describe("capability questions (2026-12-18)", () => {
  it("matches bare capability / identity questions, spoken style included", () => {
    for (const m of [
      "okay what all can you do right now",
      "what can you do",
      "what can you do for me",
      "what do you do",
      "what can you help with",
      "who are you",
      "what can litt do",
    ]) {
      expect(isCapabilityQuestion(m), m).toBe(true);
    }
  });

  it("never steals a task phrased as a question", () => {
    for (const m of [
      "can you build me a website",
      "what can you change on my homepage",
      "who are you using for hosting",
    ]) {
      expect(isCapabilityQuestion(m), m).toBe(false);
    }
  });

  it("matches statement forms and lead-ins — Larry's exact live failure first", () => {
    for (const m of [
      "I'll see what all you can do",
      "i'll see what all you can do",
      "I'll see what you can do",
      "let me see what you can do",
      "let me see what all can you do",
      "show me what you can do",
      "show me what all you can do",
      "i want to see what you can do",
      "what all you can do",
      "what you can do?",
      "what are your capabilities",
      "what are you capable of",
      "what all do you do",
    ]) {
      expect(isCapabilityQuestion(m), m).toBe(true);
    }
  });

  it("matches mild typos in the core question", () => {
    for (const m of [
      "wat can you do",
      "wht all can you do",
      "what can u do",
      "what all can u do",
    ]) {
      expect(isCapabilityQuestion(m), m).toBe(true);
    }
  });

  it("never lets a lead-in or a fragment smuggle in a task", () => {
    for (const m of [
      "show me the homepage",
      "show me what you built",
      "let me see the preview",
      "i'll see what i can do",
      "show me what you can do about this error",
      "what can you do about the broken header",
      "what do you do with my data",
      "wat can you build for me",
      "what can u build",
    ]) {
      expect(isCapabilityQuestion(m), m).toBe(false);
    }
  });

  it("answers with LiTT's real features, never a generic chatbot list", () => {
    const answer = littCapabilityAnswer();
    expect(answer).toContain("Studio");
    expect(answer).toContain("Board");
    expect(answer).toContain("Brain");
    expect(answer.toLowerCase()).not.toContain("write essays");
    expect(answer.toLowerCase()).not.toContain("answer trivia");
  });
});

describe("simpleChatPrompt", () => {
  it("stays compact and does not overclaim status", () => {
    const prompt = simpleChatPrompt("are you working yet");
    expect(prompt.length).toBeLessThan(600);
    expect(prompt).toContain("do not claim builds");
    expect(prompt).toContain("User: are you working yet");
  });

  // Larry, 2026-12-18: LiTT must always know who it is talking with and
  // what project they are inside, even on a simple question. The route
  // passes the server-verified identity + resolved-project block in.
  it("carries identity and the resolved project on a simple conversational turn", () => {
    const contextBlock = [
      "SIGNED-IN USER (server-verified identity — this is who you are talking with):",
      "  Name: Larry Bol",
      "  Preferred name: Larry",
      'Current project: "Dog Grooming Site" — this conversation is attached to this project.',
    ].join("\n");
    const prompt = simpleChatPrompt("hi", contextBlock);
    expect(prompt).toContain("Larry Bol");
    expect(prompt).toContain('Current project: "Dog Grooming Site"');
    expect(prompt).toContain("User: hi");
  });

  it("includes no project line when no project is resolved", () => {
    const identityOnly = [
      "SIGNED-IN USER (server-verified identity — this is who you are talking with):",
      "  Name: Larry Bol",
    ].join("\n");
    const prompt = simpleChatPrompt("hi", identityOnly);
    expect(prompt).toContain("Larry Bol");
    expect(prompt).not.toContain("Current project");
  });

  it("with no verified context the prompt keeps its original shape", () => {
    const bare = simpleChatPrompt("hi");
    const empty = simpleChatPrompt("hi", "");
    expect(empty).toBe(bare);
    expect(bare).not.toContain("SIGNED-IN USER");
    expect(bare).not.toContain("Current project");
  });
});

describe("namedFreeLaneFailure", () => {
  it("names the free lanes and keeps the provider error", () => {
    const text = namedFreeLaneFailure(
      new Error("All LLM streaming providers failed. Tried: groq, gemini, openrouter-free. Last error: 429 rate limited"),
    );
    expect(text).toContain("Groq → Gemini → OpenRouter free");
    expect(text).toContain("no paid lane used");
    expect(text).toContain("429 rate limited");
  });
});

describe("isSimpleChatEligible", () => {
  it("Auto Best default (category auto + model field) stays eligible", () => {
    expect(isSimpleChatEligible("are you working yet", { category: "auto", model: "auto" })).toBe(true);
    expect(isSimpleChatEligible("what's up", { category: "auto", model: "litt-balanced" })).toBe(true);
    expect(isSimpleChatEligible("hi", {})).toBe(true);
  });
  it("explicit pin / local / byok keeps the normal path", () => {
    expect(isSimpleChatEligible("hi", { category: "advanced", provider: "gemini", model: "gemini-2.5-flash" })).toBe(false);
    expect(isSimpleChatEligible("hi", { category: "local" })).toBe(false);
    expect(isSimpleChatEligible("hi", { category: "byok" })).toBe(false);
    expect(isSimpleChatEligible("build a site", { category: "auto" })).toBe(false);
  });
});

describe("namedFreeLaneFailure — structured lanes", () => {
  it("names every lane with status, not just the last error", () => {
    const err = Object.assign(new Error("all failed"), {
      failures: [
        { provider: "groq", status: 429, message: "rate limited" },
        { provider: "gemini", status: 503, message: "unavailable" },
        { provider: "openrouter-free", status: 429, message: "free cap" },
      ],
    });
    const text = namedFreeLaneFailure(err);
    expect(text).toContain("groq 429: rate limited");
    expect(text).toContain("gemini 503: unavailable");
    expect(text).toContain("openrouter-free 429: free cap");
    expect(text).toContain("no paid lane used");
  });
});

describe("isTargetlessRemark — walk2 D6 (2026-12-19)", () => {
  it("catches Larry's two sentences from the walk, clean and garbled", () => {
    expect(isTargetlessRemark("what's needed to get you fixed up properly")).toBe(true);
    expect(isTargetlessRemark("I was all needed to get you fixed up properly")).toBe(true);
  });

  it("catches the remark family: assistant-directed, no concrete target", () => {
    expect(isTargetlessRemark("where do things stand")).toBe(true);
    expect(isTargetlessRemark("what do you need from me")).toBe(true);
    expect(isTargetlessRemark("get you fixed up")).toBe(true);
  });

  it("never vetoes real work — the mandatory counter-battery", () => {
    // Clear edit intent still executes.
    expect(isTargetlessRemark("make the heading bigger")).toBe(false);
    // A build request still executes.
    expect(isTargetlessRemark("build me a website")).toBe(false);
    // A project-content question still inspects.
    expect(isTargetlessRemark("what files are in this project?")).toBe(false);
    // The capability path is untouched.
    expect(isTargetlessRemark("can you see everything in my project yet")).toBe(false);
    // Project-directed status questions still inspect.
    expect(isTargetlessRemark("what's needed for the project")).toBe(false);
    expect(isTargetlessRemark("where do things stand with the deploy")).toBe(false);
    // Ordinary engineering questions keep their path.
    expect(isTargetlessRemark("what framework are we using?")).toBe(false);
    expect(isTargetlessRemark("how does the auth work?")).toBe(false);
    // A named file is a target.
    expect(isTargetlessRemark("what needs fixing in package.json?")).toBe(false);
  });

  it("leaves plain conversation to the existing lanes (no double-claim)", () => {
    expect(isTargetlessRemark("hello, how are you today")).toBe(false);
    expect(isTargetlessRemark("thanks, that looks great")).toBe(false);
    expect(isTargetlessRemark("")).toBe(false);
  });
});

describe("ordinary conversation classification (2026-12-20)", () => {
  it("matches casual chat that is not work", () => {
    for (const m of ["hello there", "tell me a joke", "what is the capital of Michigan", "how are you doing"]) {
      expect(isOrdinaryConversation(m), m).toBe(true);
    }
  });

  it("never steals build, edit, project, or pinned-provider work", () => {
    for (const m of [
      "build a landing page",
      "change the hero text to Hello",
      "what files are in this project",
      "make the header blue",
      "create a new project called Roofing",
      "what's up with my preview",
      "build me a website for a dog groomer",
    ]) {
      expect(isOrdinaryConversation(m), m).toBe(false);
    }
    expect(isOrdinaryConversationEligible("hello there", { category: "local" })).toBe(false);
    expect(isOrdinaryConversationEligible("hello there", { provider: "openai" })).toBe(false);
    expect(isOrdinaryConversationEligible("hello there", { category: "auto", model: "auto" })).toBe(true);
  });
});
