import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock supabase-admin before importing modules that depend on it
vi.mock("@/lib/supabase-admin", () => ({
  getAdminSupabase: () => {
    throw new Error("not configured");
  },
  isAdminSupabaseConfigured: () => false,
}));

vi.mock("@/lib/connectors/connector-repository", () => ({
  getUserPreferences: vi.fn().mockResolvedValue(null),
  getCapabilityStatus: vi.fn().mockResolvedValue(null),
  upsertCapability: vi.fn().mockResolvedValue(true),
  logConnectorAction: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/litt-intelligence/user-context", () => ({
  getUserContext: vi.fn(),
  formatTemperature: (ctx: { temperatureUnit: string }, tempC: number) =>
    ctx.temperatureUnit === "celsius"
      ? `${Math.round(tempC)}°C`
      : `${Math.round((tempC * 9) / 5 + 32)}°F`,
  hasLocation: (ctx: { location: { city: string | null } }) =>
    ctx.location.city != null,
}));

import {
  detectToolIntent,
  detectAndExecuteTool,
} from "@/lib/litt-intelligence/tool-executor";
import type { UserContext } from "@/lib/litt-intelligence/user-context";

const { getUserContext } = await import(
  "@/lib/litt-intelligence/user-context"
);

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

function makeCtx(overrides: Partial<UserContext> = {}): UserContext {
  return {
    userId: "user_test1",
    displayName: "Larry",
    email: "larry@test.com",
    timezone: "America/New_York",
    locale: "en-US",
    temperatureUnit: "fahrenheit",
    distanceUnit: "imperial",
    location: {
      city: "New York",
      region: "NY",
      country: "US",
      latitude: 40.71,
      longitude: -74.01,
      source: "manual_city",
    },
    newsInterests: [],
    dailyBriefingEnabled: false,
    dailyBriefingTime: null,
    capabilities: {},
    fetchedAt: Date.now(),
    ...overrides,
  } as UserContext;
}

// The incident instant: 2026-12-05 23:01 UTC — London was 11:01 PM GMT.
const INCIDENT_NOW = new Date("2026-12-05T23:01:00.000Z");

describe("detectToolIntent — time routing", () => {
  it("routes current-time questions to the deterministic time tool", () => {
    expect(detectToolIntent("What time is it in London right now?")).toEqual({
      tool: "time",
      timePlace: "London",
    });
    expect(detectToolIntent("What time is it?")).toEqual({
      tool: "time",
      timePlace: null,
    });
  });

  it("does not steal weather, explicit-search, or schedule questions", () => {
    expect(detectToolIntent("What's the weather in London?")?.tool).toBe("weather");
    // The pinned contract: an explicit "search the web" directive
    // outranks every keyword shortcut, including this one.
    expect(
      detectToolIntent("Search the web for the current time in London")?.tool,
    ).toBe("web_search");
    expect(detectToolIntent("What time does the store open?")?.tool).toBe("web_search");
    expect(detectToolIntent("What is the capital of France?")).toBeNull();
  });
});

describe("detectAndExecuteTool — time execution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (getUserContext as ReturnType<typeof vi.fn>).mockResolvedValue(makeCtx());
    // Geocoder (only reached for places outside the curated table):
    // default to "no results".
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ results: [] }),
    });
  });

  it("answers the incident question by computation, at the fixed clock", async () => {
    const result = await detectAndExecuteTool(
      "user_test1",
      "What time is it in London right now?",
      { now: INCIDENT_NOW },
    );
    expect(result.executed).toBe(true);
    expect(result.toolId).toBe("time");
    expect(result.metadata.provider).toBe("server_clock");
    expect(result.text).toContain("11:01 PM GMT");
    expect(result.text).toContain("Saturday, December 5, 2026");
  });

  it("answers a placeless ask in the user's saved timezone", async () => {
    const result = await detectAndExecuteTool("user_test1", "What time is it?", {
      now: INCIDENT_NOW,
    });
    expect(result.executed).toBe(true);
    expect(result.toolId).toBe("time");
    expect(result.text).toContain("6:01 PM EST");
    expect(result.text).toContain("America/New_York");
  });

  it("settles honestly — never guesses — when the place cannot be resolved", async () => {
    const result = await detectAndExecuteTool(
      "user_test1",
      "What time is it in Atlantis right now?",
      { now: INCIDENT_NOW },
    );
    expect(result.executed).toBe(true);
    expect(result.toolId).toBe("time");
    expect(result.text).toContain("won't guess");
    expect(result.text).not.toMatch(/\d{1,2}:\d{2}\s?(AM|PM)/);
  });
});

describe("store hours intent", () => {
  it("routes Best Buy hours to web search", async () => {
    const { detectStoreHoursIntent, detectToolIntent } = await import("@/lib/litt-intelligence/tool-executor");
    expect(detectStoreHoursIntent("what time does Best Buy open tomorrow")).toBe(true);
    expect(detectToolIntent("what time does Best Buy open tomorrow")?.tool).toBe("web_search");
    expect(detectStoreHoursIntent("what time is it")).toBe(false);
  });

  it("routes possessive and fragment store-hours to web search", async () => {
    const { detectStoreHoursIntent, detectToolIntent } = await import("@/lib/litt-intelligence/tool-executor");
    expect(detectStoreHoursIntent("What are Best Buy's hours today?")).toBe(true);
    expect(detectToolIntent("What are Best Buy's hours today?")?.tool).toBe("web_search");
    expect(detectStoreHoursIntent("Best Buy hours tomorrow")).toBe(true);
    expect(detectToolIntent("Best Buy hours tomorrow")?.tool).toBe("web_search");
  });

  it("keeps planning, preview, and website-edit hours out of search", async () => {
    const { detectStoreHoursIntent, detectToolIntent, detectExplicitWebSearchIntent } = await import("@/lib/litt-intelligence/tool-executor");
    for (const msg of [
      "How many hours for a simple one-page website?",
      "How many hours for this project?",
      "When does the preview open?",
      "Change the business hours for my website",
    ]) {
      expect(detectStoreHoursIntent(msg)).toBe(false);
      expect(detectExplicitWebSearchIntent(msg)).toBe(false);
      expect(detectToolIntent(msg)?.tool).not.toBe("web_search");
    }
  });

  it("planning, timesheet, explicit-search, unrelated-history cases", async () => {
    const { detectStoreHoursIntent, detectToolIntent, detectExplicitWebSearchIntent, buildSearchQuery } = await import("@/lib/litt-intelligence/tool-executor");
    for (const msg of [
      "how many hours of work for this feature",
      "when does this page open",
      "when you open the file",
      "I worked eight hours today; summarize that for my timesheet",
    ]) {
      expect(detectStoreHoursIntent(msg)).toBe(false);
      expect(detectToolIntent(msg)?.tool).not.toBe("web_search");
    }
    expect(detectExplicitWebSearchIntent("How many hours is the Louvre open on Sunday? Look it up online.")).toBe(true);
    expect(detectToolIntent("How many hours is the Louvre open on Sunday? Look it up online.")?.tool).toBe("web_search");
    const history = [{ role: "user" as const, content: "Tell me about Grand Haven Library" }];
    expect(buildSearchQuery("will it rain in Rome tomorrow", history)).not.toContain("Grand Haven Library");
    expect(buildSearchQuery("Is it open tomorrow?", history)).toContain("Grand Haven Library");
  });

  it("resolves follow-up referent from history", async () => {
    const { detectToolIntent, buildSearchQuery } = await import("@/lib/litt-intelligence/tool-executor");
    const history = [
      { role: "user" as const, content: "Tell me about Grand Haven Library" },
      { role: "assistant" as const, content: "It is a public library." },
    ];
    expect(detectToolIntent("Is it open tomorrow?", history)?.tool).toBe("web_search");
    expect(buildSearchQuery("Is it open tomorrow?", history)).toContain("Grand Haven Library");
    expect(buildSearchQuery("What time does it close that day?", history)).toContain("Grand Haven Library");
  });
});

describe("round 3 routing matrix", () => {
  it("calendar words do not steal the referent; named subjects do", async () => {
    const { buildSearchQuery, hasDanglingReference } = await import("@/lib/litt-intelligence/tool-executor");
    const history = [{ role: "user" as const, content: "Tell me about Grand Haven Library" }];
    for (const q of [
      "What time does it close on Sunday?",
      "Is it open on Christmas Day?",
      "What time does it close on Sunday in Michigan?",
      "Is it open in January?",
    ]) {
      expect(hasDanglingReference(q)).toBe(true);
      expect(buildSearchQuery(q, history)).toContain("Grand Haven Library");
    }
    // Named subject in-message: no history splice.
    expect(hasDanglingReference("Best Buy, does it open early?")).toBe(false);
    expect(buildSearchQuery("will it rain in Rome tomorrow", history)).not.toContain("Grand Haven Library");
  });

  it("local source scope beats generic look-up; web directive beats local", async () => {
    const { detectToolIntent, detectExplicitWebSearchIntent, detectWebSearchIntent } = await import("@/lib/litt-intelligence/tool-executor");
    for (const q of [
      "Can you look this up in the project files: the default font size?",
      "Search the codebase for the retry limit",
      "Look it up in my docs",
      "Can you search in the project for the logo color?",
    ]) {
      expect(detectExplicitWebSearchIntent(q)).toBe(false);
      expect(detectWebSearchIntent(q)).toBe(false);
      expect(detectToolIntent(q)?.tool).not.toBe("web_search");
    }
    expect(detectToolIntent("Look it up online: default font size")?.tool).toBe("web_search");
    expect(detectToolIntent("Search the web for project files examples")?.tool).toBe("web_search");
  });

  it("physical site/facility hours search; digital site does not", async () => {
    const { detectStoreHoursIntent, detectToolIntent } = await import("@/lib/litt-intelligence/tool-executor");
    for (const q of [
      "What time does the Northside vaccination site open tomorrow?",
      "What time does the construction site open?",
      "When does the library close today?",
      "What time does the clinic open tomorrow?",
    ]) {
      expect(detectStoreHoursIntent(q)).toBe(true);
      expect(detectToolIntent(q)?.tool).toBe("web_search");
    }
    for (const q of [
      "When does my site go live?",
      "When does the website launch?",
      "Change the business hours for my website",
      "How many hours for this project?",
      "When does the preview open?",
    ]) {
      expect(detectStoreHoursIntent(q)).toBe(false);
      expect(detectToolIntent(q)?.tool).not.toBe("web_search");
    }
  });
});

describe("round 4 page-vs-place matrix", () => {
  it("facility word modifying a digital artifact does not search", async () => {
    const { detectStoreHoursIntent, detectToolIntent, isNonSearchHoursQuestion } = await import("@/lib/litt-intelligence/tool-executor");
    for (const q of [
      "When does my store page open?",
      "What time does the library app open?",
      "When does the clinic website launch?",
      "What are the hours for my shop page?",
      "When does the restaurant feature go live?",
      "When does my store website close for maintenance?",
    ]) {
      expect(isNonSearchHoursQuestion(q)).toBe(true);
      expect(detectStoreHoursIntent(q)).toBe(false);
      expect(detectToolIntent(q)?.tool).not.toBe("web_search");
    }
  });
  it("source attribution to a website still searches (round 5)", async () => {
    const { detectStoreHoursIntent, detectToolIntent, isNonSearchHoursQuestion } = await import("@/lib/litt-intelligence/tool-executor");
    for (const q of [
      "What time does the library open according to its website?",
      "What time does Best Buy open according to its website?",
      "When does the clinic close per its website?",
      "What are the store's hours on their website?",
    ]) {
      expect(isNonSearchHoursQuestion(q)).toBe(false);
      expect(detectStoreHoursIntent(q)).toBe(true);
      expect(detectToolIntent(q)?.tool).toBe("web_search");
    }
    // Digital artifact as subject stays Studio even with attribution,
    // and edits/planning still win over attribution.
    for (const q of [
      "When does my store page open according to the analytics page?",
      "Change the business hours on my website",
      "How many hours for a website according to your estimate?",
      "When does the preview open on the website?",
    ]) {
      expect(isNonSearchHoursQuestion(q)).toBe(true);
      expect(detectStoreHoursIntent(q)).toBe(false);
    }
  });
  it("day qualifiers and modal hours edits stay in Studio (round 6)", async () => {
    const { detectStoreHoursIntent, detectToolIntent, isNonSearchHoursQuestion } = await import("@/lib/litt-intelligence/tool-executor");
    // A day/source preposition before a digital-artifact subject must
    // not turn the artifact into a source attribution.
    for (const q of [
      "What time on Sunday does my store page open?",
      "When on Monday does the library app close?",
      "What time on Friday does my shop website launch?",
      "On Sunday, what time does my store page open?",
      "What time from Monday does my clinic page open?",
      "What are the hours on Sunday for my store page?",
      // Modal edit intent: hours named before the edit verb.
      "What hours should I set for my store on my website?",
      "What hours should I put on my website?",
      "Which opening hours should we list on our site?",
      "What hours do I set for my store page?",
      "What hours should be on my website?",
    ]) {
      expect(isNonSearchHoursQuestion(q), q).toBe(true);
      expect(detectStoreHoursIntent(q), q).toBe(false);
      expect(detectToolIntent(q)?.tool, q).not.toBe("web_search");
    }
    // Real source attribution and posted-hours questions still search,
    // including with day qualifiers and non-modal "set".
    for (const q of [
      "What time on Sunday does the library open according to its website?",
      "According to its website, what time does the library open?",
      "On their website, what time does the store open?",
      "What hours are set for the library on Sunday?",
      "What are Best Buy's hours today?",
    ]) {
      expect(isNonSearchHoursQuestion(q), q).toBe(false);
      expect(detectStoreHoursIntent(q), q).toBe(true);
      expect(detectToolIntent(q)?.tool, q).toBe("web_search");
    }
  });
  it("reported hours and page-as-source still search (round 7)", async () => {
    const { detectStoreHoursIntent, detectToolIntent, isNonSearchHoursQuestion } = await import("@/lib/litt-intelligence/tool-executor");
    // Presentation verbs reporting an external place's hours are
    // lookups, not edits, when no publishing target is named.
    for (const q of [
      "What hours do you show for Best Buy tomorrow?",
      "What hours do you list for the library on Sunday?",
      "Which opening hours can you show for the clinic today?",
      "What hours would you display for Best Buy tomorrow?",
      // A page named as the source of a place's hours is attribution,
      // not the artifact whose hours are being asked about.
      "What are the hours for the library on its contact page?",
      "What are the hours for Best Buy on its contact page tomorrow?",
      "What hours are listed for the clinic on its contact page?",
      "What are the hours for the library from its contact page?",
      "What are the hours for the museum per its contact page?",
      "What are the hours for the library in its app?",
    ]) {
      expect(isNonSearchHoursQuestion(q), q).toBe(false);
      expect(detectStoreHoursIntent(q), q).toBe(true);
      expect(detectToolIntent(q)?.tool, q).toBe("web_search");
    }
    // Publishing/edit intent still stays in Studio: first-person or
    // should-modal presentation, an explicit digital target, and
    // hours FOR the artifact itself.
    for (const q of [
      "What hours should I show on my website?",
      "What hours should we list for our store?",
      "What hours do you show on my store page?",
      "Which hours should you display on our site?",
      "What hours do you show in my app?",
      "What are the hours for my shop page?",
      "What are the hours on Sunday for my store page?",
      "What hours should I set for my store on my website?",
    ]) {
      expect(isNonSearchHoursQuestion(q), q).toBe(true);
      expect(detectStoreHoursIntent(q), q).toBe(false);
      expect(detectToolIntent(q)?.tool, q).not.toBe("web_search");
    }
  });
  it("homepage publishing and in-app registration stay in Studio (round 8)", async () => {
    const { detectStoreHoursIntent, detectToolIntent, isNonSearchHoursQuestion } = await import("@/lib/litt-intelligence/tool-executor");
    // First-person presentation is publishing intent under any modal,
    // and homepage / home page / landing page are digital targets.
    for (const q of [
      "What hours can we list for our store on the homepage?",
      "What hours could I show for our shop on the home page?",
      "Which hours would we display on our landing page?",
      "What hours do we list for our store?",
      "What hours can I put on our homepage?",
      "What are the hours for my homepage?",
    ]) {
      expect(isNonSearchHoursQuestion(q), q).toBe(true);
      expect(detectStoreHoursIntent(q), q).toBe(false);
      expect(detectToolIntent(q)?.tool, q).not.toBe("web_search");
    }
  });
  it("in-app registration state stays in Studio (round 8)", async () => {
    const { detectStoreHoursIntent, detectToolIntent, isNonSearchHoursQuestion } = await import("@/lib/litt-intelligence/tool-executor");
    // A feature inside the user's own app/site being open or closed
    // is Studio state, not a live-fact lookup.
    for (const q of [
      "Is registration in my app still open today?",
      "Is signup in my app open tomorrow?",
      "Is registration on our website still open today?",
      "When does enrollment in our app close?",
    ]) {
      expect(isNonSearchHoursQuestion(q), q).toBe(true);
      expect(detectStoreHoursIntent(q), q).toBe(false);
      expect(detectToolIntent(q)?.tool, q).not.toBe("web_search");
    }
    // External places reported on their homepage / in their app, and
    // an external subject merely sourced from the user's app, search.
    for (const q of [
      "What hours can you list for Best Buy on their homepage tomorrow?",
      "What hours are listed for the library on its homepage?",
      "What hours do you show for Best Buy on its homepage tomorrow?",
      "What hours do you show for Best Buy on its contact page tomorrow?",
      "Is registration in their app still open today?",
      "Is the library registration in its app open today?",
      "What time does Best Buy open according to my app?",
    ]) {
      expect(isNonSearchHoursQuestion(q), q).toBe(false);
      expect(detectStoreHoursIntent(q), q).toBe(true);
      expect(detectToolIntent(q)?.tool, q).toBe("web_search");
    }
  });
  it("possessive physical site phrases search; own digital site stays (round 9)", async () => {
    const { detectStoreHoursIntent, detectToolIntent, isNonSearchHoursQuestion } = await import("@/lib/litt-intelligence/tool-executor");
    // A possessive must not turn a physical place into the user's
    // website: "our construction site" is a place that opens, and a
    // site office is the physical office at such a place.
    for (const q of [
      "What time does our construction site open tomorrow?",
      "When does my job site close today?",
      "What time does our work site open tomorrow?",
      "What time does my building site open tomorrow?",
      "What time does our vaccination site open tomorrow?",
      "When does our testing site close today?",
      "What time does our site office open tomorrow?",
      "Is our construction site open tomorrow?",
      "What are the hours for our construction site tomorrow?",
      "What time does our new construction site open tomorrow?",
    ]) {
      expect(isNonSearchHoursQuestion(q), q).toBe(false);
      expect(detectStoreHoursIntent(q), q).toBe(true);
      expect(detectToolIntent(q)?.tool, q).toBe("web_search");
    }
    // The user's own digital site state, hours shown on it, and
    // registration on it stay in Studio; a page ABOUT a physical
    // site and publishing its hours are Studio work too.
    for (const q of [
      "Is our site live tomorrow?",
      "Is our site open tomorrow?",
      "What time does our site open tomorrow?",
      "What are the hours on our site tomorrow?",
      "Is registration on our website still open today?",
      "Is registration on our site still open today?",
      "When does our site go live?",
      "What hours should we list on our site?",
      "When does our construction site page open?",
      "When does our site office page open?",
      "What time does our construction website open tomorrow?",
      "What hours should we list for our construction site on our homepage?",
      "Change the hours for our construction site on my website",
    ]) {
      expect(isNonSearchHoursQuestion(q), q).toBe(true);
      expect(detectStoreHoursIntent(q), q).toBe(false);
      expect(detectToolIntent(q)?.tool, q).not.toBe("web_search");
    }
  });
  it("physical-site feature on own artifact stays in Studio (round 10)", async () => {
    const { detectStoreHoursIntent, detectToolIntent, isNonSearchHoursQuestion } = await import("@/lib/litt-intelligence/tool-executor");
    // A physical-site phrase modifying a signup/registration feature
    // that lives on the user's own website/app is Studio state: the
    // form is the subject, not the place. Word order varies (feature
    // before/after the place phrase, location fronted or trailing).
    for (const q of [
      "Is the job site signup form on our website still open today?",
      "Is the construction site registration form on our website open today?",
      "Is the signup form for the job site on our website still open today?",
      "When does registration for our construction site close on our website?",
      "Is the job site signup form still open on our website today?",
      "On our website, is the construction site registration form still open today?",
      "When does the vaccination site appointment form on my app close?",
      "Is the site office signup form on our website open today?",
      "What hours are listed for the job site signup on our website?",
      "On our homepage, what hours are shown for our construction site?",
      "Is the testing site booking form in our app open today?",
      "When does enrollment for the work site close in my app?",
      "Is our building site application form on our homepage live today?",
    ]) {
      expect(isNonSearchHoursQuestion(q), q).toBe(true);
      expect(detectStoreHoursIntent(q), q).toBe(false);
      expect(detectToolIntent(q)?.tool, q).not.toBe("web_search");
    }
    // The place itself as subject still searches, even when the
    // user's website is named as the reporting source, and a feature
    // on someone else's artifact (or with no own artifact) searches.
    for (const q of [
      "What time does our construction site open tomorrow?",
      "What time does our construction site open according to our website?",
      "Is our construction site still open today according to our website?",
      "On our website, what time does our construction site open tomorrow?",
      "What time does our website say our construction site opens tomorrow?",
      "What are the hours for our construction site according to our website?",
      "Is the job site signup form on their website still open today?",
      "Is registration for the construction site in their app open today?",
      "Is the job site signup form still open today?",
      "What are opening hours at our job site tomorrow?",
      "Is the construction site signup on its website open today?",
      "Is our work site open now?",
    ]) {
      expect(isNonSearchHoursQuestion(q), q).toBe(false);
      expect(detectStoreHoursIntent(q), q).toBe(true);
      expect(detectToolIntent(q)?.tool, q).toBe("web_search");
    }
  });
  it("physical site as location/subject searches despite own-artifact words (round 11)", async () => {
    const { detectStoreHoursIntent, detectToolIntent, isNonSearchHoursQuestion } = await import("@/lib/litt-intelligence/tool-executor");
    for (const q of [
      "What are the working hours on our construction site tomorrow?",
      "What are the hours on our job site tomorrow?",
      "Is registration on the vaccination site still open today?",
      "Is in-person registration at our vaccination site open today?",
      "Is registration on our vaccination site still open today?",
      "What time does our website say the construction site will actually open tomorrow?",
      "What time does our website say our construction site will open tomorrow?",
      "What time does our homepage say the job site actually closes today?",
      "On our website, what time will the construction site actually open tomorrow?",
    ]) {
      expect(isNonSearchHoursQuestion(q), q).toBe(false);
      expect(detectStoreHoursIntent(q), q).toBe(true);
      expect(detectToolIntent(q)?.tool, q).toBe("web_search");
    }
    for (const q of [
      "Is the job site signup form on our website still open today?",
      "What hours are listed for the job site signup on our website?",
      "On our homepage, what hours are shown for our construction site?",
      "Is registration on our site still open today?",
      "What are the hours on our site tomorrow?",
    ]) {
      expect(isNonSearchHoursQuestion(q), q).toBe(true);
      expect(detectStoreHoursIntent(q), q).toBe(false);
      expect(detectToolIntent(q)?.tool, q).not.toBe("web_search");
    }
  });
  it("bare facility still searches", async () => {
    const { detectStoreHoursIntent, detectToolIntent } = await import("@/lib/litt-intelligence/tool-executor");
    for (const q of [
      "When does my store open tomorrow?",
      "What time does the library close today?",
      "When does the clinic open?",
      "What time does the Northside vaccination site open tomorrow?",
    ]) {
      expect(detectStoreHoursIntent(q)).toBe(true);
      expect(detectToolIntent(q)?.tool).toBe("web_search");
    }
  });
});

describe("live-proof convergence Dec 26", () => {
  it("clarifies store hours without a branch instead of dumping unrelated snippets", async () => {
    const { resolveStoreHoursTurn } = await import("@/lib/litt-intelligence/tool-executor");
    const turn = resolveStoreHoursTurn("What time does Best Buy open tomorrow?", [], new Date("2026-12-26T21:15:00-05:00"));
    expect(turn?.kind).toBe("clarify");
    if(turn?.kind!=="clarify") throw new Error("expected clarify");
    expect(turn.text).toContain("Which city or branch");
    expect(turn.text).toContain("Best Buy");
  });

  it("Muskegon correction inherits tomorrow and builds a targeted live lookup", async () => {
    const { resolveStoreHoursTurn, detectToolIntent } = await import("@/lib/litt-intelligence/tool-executor");
    const history = [
      { role: "user" as const, content: "What time does Best Buy open tomorrow?" },
      { role: "assistant" as const, content: "Which city or branch of Best Buy should I check for tomorrow?" },
    ];
    const turn = resolveStoreHoursTurn("I mean the Best Buy in Muskegon, Michigan.", history, new Date("2026-12-26T21:15:00-05:00"));
    expect(detectToolIntent("I mean the Best Buy in Muskegon, Michigan.", history)?.tool).toBe("web_search");
    expect(turn?.kind).toBe("search");
    if(turn?.kind!=="search") throw new Error("expected search");
    expect(turn.query).toContain("Best Buy Muskegon Michigan");
    expect(turn.query).toContain("Sunday December 27 2026");
    expect(turn?.dateLabel).toContain("Sunday, December 27, 2026");
  });

  it("synthesizes only matching-place exact hours and otherwise fails honestly", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const history = [{ role: "user" as const, content: "What time does Best Buy open tomorrow?" }];
    const turn = resolveStoreHoursTurn("I mean the Best Buy in Muskegon, Michigan.", history, new Date("2026-12-26T21:15:00-05:00"));
    if (!turn || turn.kind !== "search") throw new Error("expected search turn");
    const good = formatStoreHoursSearchResult(turn, [
      { title: "Best Buy Morrow GA", url: "https://example.com/ga", description: "1980 Mount Zion Rd Morrow, GA Opens at 9 am" },
      { title: "Best Buy Muskegon MI store", url: "https://www.bestbuy.com/site/store-locator", description: "1515 Warren Ave, Muskegon, MI 49441 Sunday: 10 a.m. - 8 p.m." },
    ]);
    expect(good).toContain("10 a.m.");
    expect(good).toContain("Muskegon");
    expect(good).not.toContain("Morrow");
    const bad = formatStoreHoursSearchResult(turn, [
      { title: "Best Buy Morrow GA", url: "https://example.com/ga", description: "Morrow, GA Opens at 9 am" },
    ]);
    expect(bad).toContain("couldn't verify");
    expect(bad).not.toContain("9 am");
  });

  it("planning estimate answers with assumptions, never project files", async () => {
    const { planningEstimateAnswer } = await import("@/lib/litt-intelligence/tool-executor");
    const answer = planningEstimateAnswer("How many hours for a simple one-page website?");
    expect(answer).toContain("hours");
    expect(answer?.toLowerCase()).toContain("assuming");
    expect(answer).not.toContain("project files");
    expect(planningEstimateAnswer("How many hours is Best Buy open tomorrow?")).toBeNull();
    expect(planningEstimateAnswer("How long has this website been live?")).toBeNull();
    expect(planningEstimateAnswer("How long will it take to build a website?")).toContain("hours");
  });

  it("review matrix: stale clarification, weather city, bare city, referent, corrections", async () => {
    const { resolveStoreHoursTurn } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-26T21:15:00-05:00");
    const clarifyHistory = [
      { role: "user" as const, content: "What time does Best Buy open tomorrow?" },
      { role: "assistant" as const, content: "Which city or branch of Best Buy should I check for Sunday, December 27, 2026?" },
    ];
    expect(resolveStoreHoursTurn("Search the web for electric bikes", clarifyHistory, now)).toBeNull();
    expect(resolveStoreHoursTurn("What time does Best Buy open tomorrow?", [
      { role: "user" as const, content: "What's the weather in Boston?" },
      { role: "assistant" as const, content: "Boston weather..." },
    ], now)?.kind).toBe("clarify");
    const bare = resolveStoreHoursTurn("Muskegon, Michigan", clarifyHistory, now);
    expect(bare?.kind).toBe("search");
    if (bare?.kind === "search") expect(bare.query).toContain("Best Buy Muskegon Michigan");
    const library = resolveStoreHoursTurn("Is it open tomorrow?", [
      { role: "user" as const, content: "Tell me about Grand Haven Library" },
      { role: "assistant" as const, content: "It is a public library." },
    ], now);
    expect(library?.business).toContain("Grand Haven Library");
    expect(library?.kind).toBe("search");
    const friday = resolveStoreHoursTurn("I mean the Best Buy in Muskegon, Michigan, on Friday", clarifyHistory, now);
    expect(friday?.dateLabel).toContain("Friday, January 1, 2027");
    const target = resolveStoreHoursTurn("I mean the Target in Muskegon, Michigan.", clarifyHistory, now);
    expect(target?.business).toBe("Target");
    const address = resolveStoreHoursTurn("What time does Best Buy at 1515 Warren Ave open tomorrow?", [], now);
    expect(address?.business).toBe("Best Buy");
    expect(address?.kind).toBe("search");
    if (address?.kind === "search") expect(address.place).toContain("1515 Warren Ave");
  });

  it("review matrix: weekend/holiday/explicit dates are not replaced with today", async () => {
    const { resolveStoreHoursTurn } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-26T21:15:00-05:00");
    const weekend = resolveStoreHoursTurn("Best Buy hours in Muskegon this weekend", [], now);
    expect(weekend?.kind).toBe("search");
    if (weekend?.kind === "search") {
      expect(weekend.query.toLowerCase()).toContain("weekend");
      expect(weekend.dateLabel.toLowerCase()).toContain("weekend");
    }
    const christmas = resolveStoreHoursTurn("What time does Best Buy in Muskegon open on Christmas Day?", [], now);
    expect(christmas?.dateLabel).toContain("December 25");
    const explicit = resolveStoreHoursTurn("What time does Best Buy in Muskegon open on January 3, 2027?", [], now);
    expect(explicit?.dateLabel).toContain("January 3, 2027");
  });

  it("review matrix: formatter requires right business/state/day and closing evidence", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-26T21:15:00-05:00");
    const springfield = resolveStoreHoursTurn("What time does Best Buy in Springfield, Missouri open tomorrow?", [], now);
    if (!springfield || springfield.kind !== "search") throw new Error("expected search");
    for (const result of [
      { title: "Best Buy Springfield IL", url: "https://example.com/il", description: "Springfield, Illinois Sunday: 10 a.m. - 8 p.m." },
      { title: "Target Springfield MO", url: "https://example.com/target", description: "Target Springfield, Missouri Sunday: 8 a.m. - 10 p.m." },
      { title: "Best Buy Springfield MO", url: "https://example.com/mo", description: "Best Buy Springfield, Missouri Saturday: 9 a.m. - 9 p.m." },
      { title: "Best Buy Springfield MO", url: "https://example.com/bare", description: "Best Buy Springfield, Missouri Opens at 9 a.m." },
    ]) {
      expect(formatStoreHoursSearchResult(springfield, [result])).toContain("couldn't verify");
    }
    const closing = resolveStoreHoursTurn("When does Best Buy in Muskegon close tomorrow?", [], now);
    if (!closing || closing.kind !== "search") throw new Error("expected search");
    const openingOnly = formatStoreHoursSearchResult(closing, [
      { title: "Best Buy Muskegon MI", url: "https://example.com/m", description: "Best Buy Muskegon, Michigan Sunday opens at 10 a.m." },
    ]);
    expect(openingOnly).toContain("couldn't verify");
    expect(openingOnly.toLowerCase()).toContain("closing");
    const closed = formatStoreHoursSearchResult(closing, [
      { title: "Best Buy Muskegon MI", url: "https://example.com/m", description: "Best Buy Muskegon, Michigan Sunday: 10 a.m. - 8 p.m." },
    ]);
    expect(closed).toContain("8 p.m.");
  });

  it("review round 2: address match, weekend both days, punctuated bare city, Ontario", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-26T21:15:00-05:00");
    const clarifyHistory = [
      { role: "user" as const, content: "What time does Best Buy open tomorrow?" },
      { role: "assistant" as const, content: "Which city or branch of Best Buy should I check for Sunday, December 27, 2026?" },
    ];
    // 1. Address search must not verify another branch's hours.
    const address = resolveStoreHoursTurn("What time does Best Buy at 1515 Warren Ave open tomorrow?", [], now);
    if (!address || address.kind !== "search") throw new Error("expected search");
    const wrongBranch = formatStoreHoursSearchResult(address, [
      { title: "Best Buy Grand Rapids MI", url: "https://example.com/gr", description: "Best Buy Grand Rapids, Michigan Sunday: 9 a.m. - 7 p.m." },
    ]);
    expect(wrongBranch).toContain("couldn't verify");
    const rightBranch = formatStoreHoursSearchResult(address, [
      { title: "Best Buy Muskegon MI", url: "https://example.com/m", description: "Best Buy 1515 Warren Ave, Muskegon, MI 49441 Sunday: 10 a.m. - 8 p.m." },
    ]);
    expect(rightBranch).toContain("10 a.m.");
    // 2. Weekend answer reports both Saturday and Sunday.
    const weekend = resolveStoreHoursTurn("Best Buy hours in Muskegon this weekend", [], now);
    if (!weekend || weekend.kind !== "search") throw new Error("expected search");
    const both = formatStoreHoursSearchResult(weekend, [
      { title: "Best Buy Muskegon MI", url: "https://example.com/m", description: "Best Buy Muskegon, Michigan Saturday: 9 a.m. - 9 p.m. Sunday: 10 a.m. - 8 p.m." },
    ]);
    expect(both).toContain("Saturday");
    expect(both).toContain("9 a.m.");
    expect(both).toContain("Sunday");
    expect(both).toContain("10 a.m.");
    // 3. Bare city reply with trailing period keeps the store name.
    const bare = resolveStoreHoursTurn("Muskegon, Michigan.", clarifyHistory, now);
    expect(bare?.kind).toBe("search");
    expect(bare?.business).toBe("Best Buy");
    if (bare?.kind === "search") expect(bare.query).toContain("Best Buy Muskegon Michigan");
    // 4. Non-US region is kept in place/query and required by formatter.
    const toronto = resolveStoreHoursTurn("What time does Best Buy in Toronto, Ontario open tomorrow?", [], now);
    expect(toronto?.kind).toBe("search");
    if (!toronto || toronto.kind !== "search") throw new Error("expected search");
    expect(toronto.place).toContain("Ontario");
    expect(toronto.query).toContain("Ontario");
    const wrongToronto = formatStoreHoursSearchResult(toronto, [
      { title: "Best Buy Toronto OH", url: "https://example.com/oh", description: "Best Buy Toronto, Ohio Sunday: 9 a.m. - 7 p.m." },
    ]);
    expect(wrongToronto).toContain("couldn't verify");
    const rightToronto = formatStoreHoursSearchResult(toronto, [
      { title: "Best Buy Toronto Ontario", url: "https://example.com/on", description: "Best Buy Toronto, Ontario Sunday: 10 a.m. - 6 p.m." },
    ]);
    expect(rightToronto).toContain("10 a.m.");
  });

  it("review round 3: closed day, abbreviations, in-city, lowercase, past work", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult, planningEstimateAnswer } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-26T21:15:00-05:00");
    const clarifyHistory = [
      { role: "user" as const, content: "What time does Best Buy open tomorrow?" },
      { role: "assistant" as const, content: "Which city or branch of Best Buy should I check for Sunday, December 27, 2026?" },
    ];
    const weekend = resolveStoreHoursTurn("Best Buy hours in Muskegon this weekend", [], now);
    if (!weekend || weekend.kind !== "search") throw new Error("expected search");
    const closedSun = formatStoreHoursSearchResult(weekend, [
      { title: "Best Buy Muskegon MI", url: "https://example.com/m", description: "Best Buy Muskegon, Michigan Saturday: 9 a.m. - 9 p.m. · Sunday: Closed" },
    ]);
    expect(closedSun).toContain("Saturday");
    expect(closedSun.toLowerCase()).toContain("closed");
    expect(closedSun).not.toContain("9 a.m. - 9 p.m. on Sunday");
    const avenue = resolveStoreHoursTurn("What time does Best Buy at 1515 Warren Avenue open tomorrow?", [], now);
    if (!avenue || avenue.kind !== "search") throw new Error("expected search");
    expect(formatStoreHoursSearchResult(avenue, [
      { title: "Best Buy Muskegon MI", url: "https://example.com/m", description: "Best Buy 1515 Warren Ave, Muskegon, MI Sunday: 10 a.m. - 8 p.m." },
    ])).toContain("10 a.m.");
    const toronto = resolveStoreHoursTurn("What time does Best Buy in Toronto, Ontario open tomorrow?", [], now);
    if (!toronto || toronto.kind !== "search") throw new Error("expected search");
    expect(formatStoreHoursSearchResult(toronto, [
      { title: "Best Buy Toronto ON", url: "https://example.com/on", description: "Best Buy Toronto, ON Sunday: 10 a.m. - 6 p.m." },
    ])).toContain("10 a.m.");
    const inToronto = resolveStoreHoursTurn("In Toronto, Ontario", clarifyHistory, now);
    expect(inToronto?.kind).toBe("search");
    if (inToronto?.kind === "search") {
      expect(inToronto.place).toBe("Toronto, Ontario");
      expect(inToronto.query).toContain("Best Buy Toronto Ontario");
      expect(formatStoreHoursSearchResult(inToronto, [
        { title: "Best Buy Toronto Ontario", url: "https://example.com/on", description: "Best Buy Toronto, Ontario Sunday: 10 a.m. - 6 p.m." },
      ])).toContain("10 a.m.");
    }
    const lower = resolveStoreHoursTurn("what time does best buy in muskegon open tomorrow?", [], now);
    expect(lower?.kind).toBe("search");
    if (lower?.kind === "search") expect(lower.place.toLowerCase()).toContain("muskegon");
    const lowerFollow = resolveStoreHoursTurn("muskegon, michigan", clarifyHistory, now);
    expect(lowerFollow?.kind).toBe("search");
    expect(planningEstimateAnswer("How long did it take to build this website?")).toBeNull();
    expect(planningEstimateAnswer("How long will it take to build a website?")).toContain("hours");
  });

  it("review round 4: store-in city, closed neighbor, near me", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-26T21:15:00-05:00");
    const storeIn = resolveStoreHoursTurn("What time does Best Buy open tomorrow at the store in Muskegon, Michigan?", [], now);
    expect(storeIn?.kind).toBe("search");
    if (storeIn?.kind === "search") expect(storeIn.place).toBe("Muskegon, Michigan");
    const weekend = resolveStoreHoursTurn("Best Buy hours in Muskegon this weekend", [], now);
    if (!weekend || weekend.kind !== "search") throw new Error("expected search");
    const out = formatStoreHoursSearchResult(weekend, [
      { title: "Best Buy Muskegon MI", url: "https://example.com/m", description: "Best Buy Muskegon, Michigan Saturday: Closed \u00b7 Sunday: 10 a.m. - 8 p.m." },
    ]);
    expect(out).toContain("10 a.m. - 8 p.m. on Sunday");
    expect(out.toLowerCase()).toContain("closed on saturday");
    const nearMe = resolveStoreHoursTurn("What time does Best Buy near me open tomorrow?", [], now);
    expect(nearMe?.kind).toBe("clarify");
  });

  it("live fragment: business-in-city reply inherits pending clarification", async () => {
    const { resolveStoreHoursTurn, detectToolIntent, isStoreHoursFollowUpCandidate } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-27T08:35:00-05:00");
    const history = [
      { role: "user" as const, content: "when does Best Buy open tomorrow" },
      { role: "assistant" as const, content: "Which city or branch of Best Buy should I check for Monday, December 28, 2026? Hours vary by location, so I won't guess from another store." },
    ];
    expect(isStoreHoursFollowUpCandidate("Best Buy in Muskegon")).toBe(true);
    const turn = resolveStoreHoursTurn("Best Buy in Muskegon", history, now);
    expect(detectToolIntent("Best Buy in Muskegon", history)?.tool).toBe("web_search");
    expect(turn?.kind).toBe("search");
    if (turn?.kind === "search") {
      expect(turn.business).toBe("Best Buy");
      expect(turn.place).toBe("Muskegon");
      expect(turn.dateLabel).toContain("Monday, December 28, 2026");
      expect(turn.query).toContain("Best Buy Muskegon");
      expect(turn.query).toContain("Monday December 28 2026");
    }
    // Same fragment with no pending clarification must not hijack the turn.
    expect(resolveStoreHoursTurn("Best Buy in Muskegon", [], now)).toBeNull();
    // A full sentence about the store is not a clarification answer.
    expect(isStoreHoursFollowUpCandidate("Best Buy in Muskegon is hiring")).toBe(false);
    // PR #1382 review: action requests and sentences must not hijack the
    // pending clarification or the workspace-inspection lane.
    expect.soft(isStoreHoursFollowUpCandidate("Google thrift stores in Muskegon")).toBe(false);
    expect.soft(resolveStoreHoursTurn("Google thrift stores in Muskegon", history, now)).toBeNull();
    expect.soft(isStoreHoursFollowUpCandidate("Best Buy in Muskegon sells TVs")).toBe(false);
    expect.soft(resolveStoreHoursTurn("Best Buy in Muskegon sells TVs", history, now)).toBeNull();
    expect.soft(isStoreHoursFollowUpCandidate("List files in src")).toBe(false);
    expect.soft(resolveStoreHoursTurn("List files in src", [], now)).toBeNull();
    // A bare fragment naming a different business does not answer the
    // pending Best Buy clarification; explicit correction still can.
    expect(resolveStoreHoursTurn("Target in Muskegon", history, now)).toBeNull();
    expect(resolveStoreHoursTurn("I mean the Target in Muskegon", history, now)?.business).toBe("Target");
  });

  it("live fragment: city-only reply inherits pending business and date", async () => {
    const { resolveStoreHoursTurn, detectToolIntent, isStoreHoursFollowUpCandidate } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    // Larry's exact Dec 28 live sequence: the clarification is the
    // latest assistant turn, and the reply is the city alone.
    const history = [
      { role: "user" as const, content: "when does Best Buy open tomorrow" },
      { role: "assistant" as const, content: "Which city or branch of Best Buy should I check for Monday, December 28, 2026? Hours vary by location, so I won't guess from another store." },
      { role: "user" as const, content: "Best Buy in Muskegon" },
      { role: "assistant" as const, content: "Best Buy in Muskegon is open 11:00 am - 7:00 pm on Monday, December 28, 2026." },
      { role: "user" as const, content: "what day is it today" },
      { role: "assistant" as const, content: "The current time in your timezone (America/Detroit) is 8:01 AM EST — Monday, December 28, 2026." },
      { role: "user" as const, content: "when does Best Buy open tomorrow" },
      { role: "assistant" as const, content: "Which city or branch of Best Buy should I check for Tuesday, December 29, 2026? Hours vary by location, so I won't guess from another store." },
    ];
    expect(isStoreHoursFollowUpCandidate("Muskegon")).toBe(true);
    const turn = resolveStoreHoursTurn("Muskegon", history, now, "America/Detroit");
    expect(detectToolIntent("Muskegon", history)?.tool).toBe("web_search");
    expect(turn?.kind).toBe("search");
    if (turn?.kind === "search") {
      expect(turn.business).toBe("Best Buy");
      expect(turn.place).toBe("Muskegon");
      expect(turn.dateLabel).toContain("Tuesday, December 29, 2026");
      expect(turn.query).toContain("Best Buy Muskegon");
      expect(turn.query).toContain("Tuesday December 29 2026");
    }
    // City-only variants answering the same pending clarification.
    for (const [msg, place] of [
      ["muskegon", "muskegon"],
      ["Muskegon.", "Muskegon"],
      ["Grand Rapids", "Grand Rapids"],
      ["City of Industry", "City of Industry"],
      ["Truth or Consequences", "Truth or Consequences"],
      ["I mean Muskegon", "Muskegon"],
      ["in Muskegon", "Muskegon"],
      ["Muskegon, Michigan", "Muskegon, Michigan"],
      ["I mean Muskegon, Michigan", "Muskegon, Michigan"],
      ["Muskegon tomorrow", "Muskegon"],
      ["Muskegon please", "Muskegon"],
      ["please Muskegon, thanks", "Muskegon"],
      ["49444", "49444"],
      ["Best Buy in Muskegon", "Muskegon"],
      ["Best Buy Muskegon", "Muskegon"],
    ] as Array<[string, string]>) {
      const variant = resolveStoreHoursTurn(msg, history, now, "America/Detroit");
      expect.soft(variant?.kind, msg).toBe("search");
      expect.soft(variant?.business, msg).toBe("Best Buy");
      if (variant?.kind === "search") expect.soft(variant.place, msg).toBe(place);
    }
    // Weekday-named city: "Friday" is part of the place, not the date.
    // The pending tomorrow (Tuesday) date still inherits.
    const fridayHarbor = resolveStoreHoursTurn("Friday Harbor", history, now, "America/Detroit");
    expect(fridayHarbor?.kind).toBe("search");
    if (fridayHarbor?.kind === "search") {
      expect(fridayHarbor.business).toBe("Best Buy");
      expect(fridayHarbor.place).toBe("Friday Harbor");
      expect(fridayHarbor.dateLabel).toContain("Tuesday, December 29, 2026");
    }
    const fridayHarborDirect = resolveStoreHoursTurn("when does Best Buy in Friday Harbor open tomorrow", [], now, "America/Detroit");
    expect(fridayHarborDirect?.kind).toBe("search");
    if (fridayHarborDirect?.kind === "search") {
      expect(fridayHarborDirect.place).toBe("Friday Harbor");
      expect(fridayHarborDirect.dateLabel).toContain("Tuesday, December 29, 2026");
    }
    const fridayHarborToday = resolveStoreHoursTurn("when does Best Buy in Friday Harbor open", [], now, "America/Detroit");
    expect(fridayHarborToday?.kind).toBe("search");
    if (fridayHarborToday?.kind === "search") {
      expect(fridayHarborToday.place).toBe("Friday Harbor");
      expect(fridayHarborToday.dateLabel).toContain("Monday, December 28, 2026");
    }
    // Date-only reply names no city and never becomes a place search.
    expect(isStoreHoursFollowUpCandidate("Friday")).toBe(false);
    expect(resolveStoreHoursTurn("Friday", history, now, "America/Detroit")).toBeNull();
    expect(resolveStoreHoursTurn("on Friday", history, now, "America/Detroit")).toBeNull();
    // A different store riding along without a preposition is not a
    // bogus place for the pending business; explicit correction wins.
    expect(resolveStoreHoursTurn("Target Muskegon", history, now, "America/Detroit")).toBeNull();
    expect(resolveStoreHoursTurn("Muskegon Target", history, now, "America/Detroit")).toBeNull();
    const targetCorrection = resolveStoreHoursTurn("I mean Target Muskegon", history, now, "America/Detroit");
    expect(targetCorrection?.kind).toBe("search");
    if (targetCorrection?.kind === "search") {
      expect(targetCorrection.business).toBe("Target");
      expect(targetCorrection.place).toBe("Muskegon");
    }
    // Hedge replies name no city and never become a place search.
    for (const msg of [
      "I don't know",
      "I don’t know",
      "don't know",
      "dunno",
      "I dunno",
      "idk",
      "doesn't matter",
      "doesnt matter",
      "it doesn't matter",
      "anywhere",
      "anywhere is fine",
      "whatever",
      "not sure",
      "no idea",
      "you pick",
      "up to you",
    ]) {
      expect.soft(isStoreHoursFollowUpCandidate(msg), msg).toBe(false);
      expect.soft(resolveStoreHoursTurn(msg, history, now, "America/Detroit"), msg).toBeNull();
    }
    // No pending clarification: a bare city must not hijack the turn.
    expect(resolveStoreHoursTurn("Muskegon", [], now)).toBeNull();
    expect(detectToolIntent("Muskegon", [])?.tool).not.toBe("web_search");
    // A stale clarification (user pivoted since) must not capture it.
    expect(resolveStoreHoursTurn("Muskegon", [
      ...history,
      { role: "user" as const, content: "what is the weather today" },
      { role: "assistant" as const, content: "Mostly sunny." },
    ], now)).toBeNull();
    // Non-city replies to the clarification never become a place search.
    for (const msg of [
      "tomorrow",
      "yes",
      "yes please",
      "weather",
      "thank you",
      "good morning",
      "never mind",
      "hold on",
      "new project",
      "Best Buy",
      "Target",
      "Walmart",
      "Muskegon is hiring",
      "search Muskegon",
      "Muskegon near me",
      "the project",
    ]) {
      expect.soft(resolveStoreHoursTurn(msg, history, now), msg).toBeNull();
    }
  });

  it("fragment parser matrix: cities, branch suffixes, hijacks", async () => {
    const { resolveStoreHoursTurn, isStoreHoursFollowUpCandidate, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-27T08:35:00-05:00");
    const pending = (business: string) => [
      { role: "user" as const, content: `when does ${business} open tomorrow` },
      { role: "assistant" as const, content: `Which city or branch of ${business} should I check for Monday, December 28, 2026? Hours vary by location, so I won't guess from another store.` },
    ];
    const intended: Array<[string, string, string]> = [
      ["Best Buy in Muskegon", "Best Buy", "Muskegon"],
      ["best buy in muskegon", "best buy", "muskegon"],
      ["the Best Buy in Muskegon, Michigan.", "Best Buy", "Muskegon, Michigan"],
      ["Best Buy in Grand Rapids", "Best Buy", "Grand Rapids"],
      ["Best Buy in City of Industry", "Best Buy", "City of Industry"],
      ["best buy in san luis obispo", "best buy", "san luis obispo"],
      ["Best Buy in Truth or Consequences", "Best Buy", "Truth or Consequences"],
      ["Best Buy in Isle of Palms", "Best Buy", "Isle of Palms"],
      ["Best Buy in West Palm Beach", "Best Buy", "West Palm Beach"],
      ["Best Buy in East Grand Rapids", "Best Buy", "East Grand Rapids"],
      ["Best Buy in Rancho Santa Margarita", "Best Buy", "Rancho Santa Margarita"],
      ["Best Buy in Village of Lakewood", "Best Buy", "Village of Lakewood"],
      ["Best Buy in San Juan Capistrano, California", "Best Buy", "San Juan Capistrano, California"],
      ["Best Buy at Muskegon", "Best Buy", "Muskegon"],
      ["Best Buy near Muskegon", "Best Buy", "Muskegon"],
      // State variants: the explicit preposition pins the city. A bare
      // "city, region" reading must not swallow business + preposition
      // into the city ("Best Buy in Muskegon" as city, Michigan region).
      ["Best Buy in Muskegon, Michigan", "Best Buy", "Muskegon, Michigan"],
      ["Best Buy in Muskegon, MI", "Best Buy", "Muskegon, MI"],
      ["best buy in muskegon, michigan", "best buy", "muskegon, michigan"],
      ["Best Buy in Muskegon, Michigan.", "Best Buy", "Muskegon, Michigan"],
      ["the Best Buy in Muskegon, MI", "Best Buy", "Muskegon, MI"],
      ["Best Buy at Muskegon, Michigan", "Best Buy", "Muskegon, Michigan"],
      ["Best Buy near Muskegon, MI", "Best Buy", "Muskegon, MI"],
      ["Best Buy in Grand Rapids, Michigan", "Best Buy", "Grand Rapids, Michigan"],
      ["Best Buy in City of Industry, California", "Best Buy", "City of Industry, California"],
      ["Best Buy in San Luis Obispo, CA", "Best Buy", "San Luis Obispo, CA"],
      ["Best Buy in Truth or Consequences, New Mexico", "Best Buy", "Truth or Consequences, New Mexico"],
      ["Best Buy in Toronto, Ontario", "Best Buy", "Toronto, Ontario"],
    ];
    for (const [msg, business, place] of intended) {
      expect.soft(isStoreHoursFollowUpCandidate(msg), msg).toBe(true);
      const turn = resolveStoreHoursTurn(msg, pending("Best Buy"), now);
      expect.soft(turn?.kind, msg).toBe("search");
      expect.soft(turn?.business, msg).toBe(business);
      if (turn?.kind === "search") expect.soft(turn.place, msg).toBe(place);
    }
    // Branch-suffix variants of the pending business still answer it.
    for (const [msg, ask] of [
      ["Walmart Supercenter in Muskegon", "Walmart"],
      ["Walmart in Muskegon", "Walmart Supercenter"],
      ["Target Store in Muskegon", "Target"],
      ["Best Buy Outlet in Muskegon", "Best Buy"],
      ["Kroger Marketplace in Muskegon", "Kroger"],
    ] as Array<[string, string]>) {
      expect.soft(resolveStoreHoursTurn(msg, pending(ask), now)?.kind, msg).toBe("search");
    }
    // Hijacks and sentences never resolve, pending or not.
    for (const msg of [
      "Google thrift stores in Muskegon",
      "List files in src",
      "Search jobs in Muskegon",
      "Find parking in Muskegon",
      "Best Buy in Muskegon sells TVs",
      "Best Buy in Muskegon is hiring",
      "Best Buy in Muskegon has TVs",
      "Best Buy in Muskegon near me",
      "Best Buy in the project",
      "Target in Muskegon",
    ]) {
      expect.soft(resolveStoreHoursTurn(msg, pending("Best Buy"), now), msg).toBeNull();
    }
    expect.soft(isStoreHoursFollowUpCandidate("Google thrift stores in Muskegon")).toBe(false);
    expect.soft(isStoreHoursFollowUpCandidate("List files in src")).toBe(false);
    // Bare city,state answers (no business, no preposition) still pin
    // the same place after the ordering change.
    for (const [msg, place] of [
      ["Muskegon, Michigan", "Muskegon, Michigan"],
      ["Muskegon, MI", "Muskegon, MI"],
      ["Grand Rapids, Michigan", "Grand Rapids, Michigan"],
      ["City of Industry, California", "City of Industry, California"],
      ["Truth or Consequences, New Mexico", "Truth or Consequences, New Mexico"],
      ["in Muskegon, Michigan", "Muskegon, Michigan"],
    ] as Array<[string, string]>) {
      const turn = resolveStoreHoursTurn(msg, pending("Best Buy"), now);
      expect.soft(turn?.kind, msg).toBe("search");
      if (turn?.kind === "search") expect.soft(turn.place, msg).toBe(place);
    }
    // Branch suffix + state: place is the city, not business-in-city.
    const supercenter = resolveStoreHoursTurn("Walmart Supercenter in Muskegon, Michigan", pending("Walmart"), now);
    expect.soft(supercenter?.kind).toBe("search");
    if (supercenter?.kind === "search") expect.soft(supercenter.place).toBe("Muskegon, Michigan");
    // Formatter acceptance: a result naming the branch "Best Buy
    // Muskegon, MI" verifies Monday hours for the state-variant reply;
    // a different Michigan city does not.
    const stateTurn = resolveStoreHoursTurn("Best Buy in Muskegon, Michigan", pending("Best Buy"), now);
    if (!stateTurn || stateTurn.kind !== "search") throw new Error("expected search");
    expect.soft(stateTurn.place).toBe("Muskegon, Michigan");
    const accepted = formatStoreHoursSearchResult(stateTurn, [
      { title: "Best Buy Muskegon, MI", url: "https://example.com/muskegon", description: "Best Buy Muskegon, MI Monday: 11 a.m. - 7 p.m." },
    ]);
    expect.soft(accepted).toContain("11 a.m. - 7 p.m.");
    expect.soft(accepted).toContain("Monday, December 28, 2026");
    const wrongCity = formatStoreHoursSearchResult(stateTurn, [
      { title: "Best Buy Grand Rapids, MI", url: "https://example.com/gr", description: "Best Buy Grand Rapids, MI Monday: 9 a.m. - 9 p.m." },
    ]);
    expect.soft(wrongCity).toContain("couldn't verify");
    // Explicit correction can change business; no pending cannot hijack.
    expect(resolveStoreHoursTurn("I mean the Target in City of Industry", pending("Best Buy"), now)?.business).toBe("Target");
    const correction = resolveStoreHoursTurn("I mean the Target in Muskegon, Michigan", pending("Best Buy"), now);
    expect.soft(correction?.business).toBe("Target");
    if (correction?.kind === "search") expect.soft(correction.place).toBe("Muskegon, Michigan");
    expect(resolveStoreHoursTurn("Best Buy in City of Industry", [], now)).toBeNull();
    expect(resolveStoreHoursTurn("Walmart Supercenter in Muskegon", [], now)).toBeNull();
  });

  it("review round 5: parenthesized closed day", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-26T21:15:00-05:00");
    const sun = resolveStoreHoursTurn("What time does Best Buy in Muskegon, Michigan open tomorrow?", [], now);
    if (!sun || sun.kind !== "search") throw new Error("expected search");
    const out = formatStoreHoursSearchResult(sun, [
      { title: "Best Buy Muskegon MI", url: "https://example.com/m", description: "Best Buy Muskegon, Michigan Closed (Sunday) \u00b7 Monday: 9 a.m. - 7 p.m." },
    ]);
    expect(out.toLowerCase()).toContain("closed on sunday");
    expect(out).not.toContain("9 a.m.");
  });

  it("official Best Buy store page shapes verify Tuesday Dec 29", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    const history = [
      { role: "user" as const, content: "when does Best Buy open tomorrow" },
      { role: "assistant" as const, content: "Which city or branch of Best Buy should I check for Tuesday, December 29, 2026? Hours vary by location, so I won't guess from another store." },
    ];
    const turn = resolveStoreHoursTurn("Muskegon", history, now, "America/Detroit");
    if (!turn || turn.kind !== "search") throw new Error("expected search");
    const officialTitle = "Best Buy in Muskegon, MI - 5425 Harvey St - Electronics, Appliances & More";
    const officialUrl = "https://stores.bestbuy.com/mi/muskegon/5425-harvey-st-480.html";
    // Dated list exactly as the official store page renders it:
    // weekday and date concatenated, entries run together.
    const dated = formatStoreHoursSearchResult(turn, [
      { title: officialTitle, url: officialUrl, description: "Best Buy Muskegon 5425 Harvey St Muskegon, MI 49444 Store Hours MondayDec. 288:00 AM - 10:00 PMTuesdayDec. 2910:00 AM - 9:00 PMWednesdayDec. 3010:00 AM - 9:00 PM" },
    ]);
    expect(dated).toContain("10:00 AM - 9:00 PM");
    expect(dated).toContain("Tuesday, December 29, 2026");
    expect(dated).not.toContain("couldn't verify");
    // Compact schema hours exactly as the official page emits them:
    // grouped two-letter days, 24-hour ranges, no am/pm.
    const compact = formatStoreHoursSearchResult(turn, [
      { title: officialTitle, url: officialUrl, description: "Best Buy, 5425 Harvey St, Muskegon, MI 49444. Hours: Mo,Tu,We,Sa 10:00-21:00, Th 10:00-19:00, Fr,Su 10:00-20:00" },
    ]);
    expect(compact).toContain("10:00 AM - 9:00 PM");
    expect(compact).toContain("Tuesday, December 29, 2026");
    expect(compact).not.toContain("couldn't verify");
    // A stale dated entry for a different Tuesday never verifies Dec 29.
    const stale = formatStoreHoursSearchResult(turn, [
      { title: officialTitle, url: officialUrl, description: "Best Buy Muskegon Store Hours MondayDec. 218:00 AM - 10:00 PMTuesdayDec. 228:00 AM - 10:00 PMWednesdayDec. 238:00 AM - 10:00 PM" },
    ]);
    expect(stale).toContain("couldn't verify");
    // Geek Squad hours may vary from store hours: its page alone does
    // not verify the store's Tuesday hours.
    const geekSquad = formatStoreHoursSearchResult(turn, [
      { title: "Geek Squad at Best Buy at 5425 Harvey St Muskegon, MI", url: "https://stores.bestbuy.com/en/mi/muskegon/5425-harvey-st-480/geeksquad.html", description: "Geek Squad Muskegon, MI Hours: Mo,Tu,We,Sa 10:00-21:00, Th 10:00-19:00, Fr,Su 10:00-20:00" },
    ]);
    expect(geekSquad).toContain("couldn't verify");
  });

  it("concatenated Dec.112:00 splits by the exact target date", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const officialTitle = "Best Buy in Muskegon, MI - 5425 Harvey St - Electronics, Appliances & More";
    const officialUrl = "https://stores.bestbuy.com/mi/muskegon/5425-harvey-st-480.html";
    // "TuesdayDec. 112:00 PM" is ambiguous concatenated text: Dec 1 at
    // 12:00 PM or Dec 11 at 2:00 PM. The asked date alone cannot decide
    // (that would be circular); the neighbor entries Nov 30 / Dec 2
    // prove this list is the Dec 1 week.
    const description = "Best Buy Muskegon 5425 Harvey St Muskegon, MI 49444 Store Hours MondayNov. 308:00 AM - 10:00 PMTuesdayDec. 112:00 PM - 9:00 PMWednesdayDec. 210:00 AM - 9:00 PM";
    const dec1 = resolveStoreHoursTurn("when does Best Buy in Muskegon open tomorrow", [], new Date("2026-11-30T08:02:00-05:00"), "America/Detroit");
    if (!dec1 || dec1.kind !== "search") throw new Error("expected search");
    expect(dec1.dateLabel).toContain("Tuesday, December 1, 2026");
    const dec1Out = formatStoreHoursSearchResult(dec1, [{ title: officialTitle, url: officialUrl, description }]);
    expect(dec1Out).toContain("12:00 PM - 9:00 PM");
    expect(dec1Out).toContain("Tuesday, December 1, 2026");
    expect(dec1Out).not.toContain("couldn't verify");
    // Same concatenated text asked as Tuesday, December 11 (2029):
    // the neighbors contradict the Dec 11 split, so this stale list
    // must not verify Dec 11 at 2:00 PM.
    const dec11 = resolveStoreHoursTurn("when does Best Buy in Muskegon open tomorrow", [], new Date("2029-12-10T08:02:00-05:00"), "America/Detroit");
    if (!dec11 || dec11.kind !== "search") throw new Error("expected search");
    expect(dec11.dateLabel).toContain("Tuesday, December 11, 2029");
    const dec11Out = formatStoreHoursSearchResult(dec11, [{ title: officialTitle, url: officialUrl, description }]);
    expect(dec11Out).toContain("couldn't verify");
    expect(dec11Out).not.toContain("2:00 PM - 9:00 PM");
  });

  it("dated parser matrix: neighbor dates disambiguate concatenated splits", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const title = "Best Buy in Muskegon, MI - 5425 Harvey St - Electronics, Appliances & More";
    const url = "https://stores.bestbuy.com/mi/muskegon/5425-harvey-st-480.html";
    const ask = (date: string, description: string) => {
      const turn = resolveStoreHoursTurn(
        `when does Best Buy in Muskegon open on ${date}?`,
        [],
        new Date("2026-01-01T08:02:00-05:00"),
        "America/Detroit",
      );
      if (!turn || turn.kind !== "search") throw new Error(`expected search for ${date}`);
      return formatStoreHoursSearchResult(turn, [{ title, url, description }]);
    };
    const head = "Best Buy Muskegon 5425 Harvey St Muskegon, MI 49444 Store Hours ";
    // Mar 3 and Mar 31, 2026 are both Tuesdays, and "Mar. 311:00"
    // splits as Mar 3 at 11:00 or Mar 31 at 1:00. Only the neighbor
    // entries prove which week the list belongs to.
    const mar3List = `${head}MondayMar. 28:00 AM - 10:00 PMTuesdayMar. 311:00 AM - 9:00 PMWednesdayMar. 48:00 AM - 10:00 PM`;
    const mar31List = `${head}MondayMar. 308:00 AM - 10:00 PMTuesdayMar. 311:00 PM - 9:00 PMWednesdayApr. 18:00 AM - 10:00 PM`;
    expect.soft(ask("March 3, 2026", mar3List)).toContain("11:00 AM - 9:00 PM");
    expect.soft(ask("March 3, 2026", mar31List)).toContain("couldn't verify");
    expect.soft(ask("March 31, 2026", mar31List)).toContain("1:00 PM - 9:00 PM");
    expect.soft(ask("March 31, 2026", mar3List)).toContain("couldn't verify");
    // Isolated ambiguous concatenation has no neighbor proof: neither
    // split verifies, whichever date was asked.
    const isolated = `${head}TuesdayMar. 311:00 AM - 9:00 PM`;
    expect.soft(ask("March 3, 2026", isolated)).toContain("couldn't verify");
    expect.soft(ask("March 31, 2026", isolated)).toContain("couldn't verify");
    // One supporting neighbor is enough; one contradicting neighbor
    // is enough to reject.
    expect.soft(ask("March 3, 2026", `${head}MondayMar. 28:00 AM - 10:00 PMTuesdayMar. 311:00 AM - 9:00 PM`)).toContain("11:00 AM - 9:00 PM");
    expect.soft(ask("March 3, 2026", `${head}TuesdayMar. 311:00 AM - 9:00 PMWednesdayMar. 48:00 AM - 10:00 PM`)).toContain("11:00 AM - 9:00 PM");
    expect.soft(ask("March 3, 2026", `${head}MondayMar. 308:00 AM - 10:00 PMTuesdayMar. 311:00 AM - 9:00 PM`)).toContain("couldn't verify");
    expect.soft(ask("March 31, 2026", `${head}TuesdayMar. 311:00 PM - 9:00 PMWednesdayApr. 18:00 AM - 10:00 PM`)).toContain("1:00 PM - 9:00 PM");
    // Inconsistent neighbors (one supports, one contradicts) reject.
    expect.soft(ask("March 3, 2026", `${head}MondayMar. 28:00 AM - 10:00 PMTuesdayMar. 311:00 AM - 9:00 PMWednesdayApr. 18:00 AM - 10:00 PM`)).toContain("couldn't verify");
    // Neighbors that are themselves ambiguous still anchor the week:
    // Mar 2 / Mar 4 at 11 AM, not Mar 21 / Mar 41.
    const allAmbiguous = `${head}MondayMar. 211:00 AM - 9:00 PMTuesdayMar. 311:00 AM - 9:00 PMWednesdayMar. 411:00 AM - 9:00 PM`;
    expect.soft(ask("March 3, 2026", allAmbiguous)).toContain("11:00 AM - 9:00 PM");
    expect.soft(ask("March 31, 2026", allAmbiguous)).toContain("couldn't verify");
    // Closed neighbors anchor too.
    expect.soft(ask("March 3, 2026", `${head}MondayMar. 2ClosedTuesdayMar. 311:00 AM - 9:00 PMWednesdayMar. 4Closed`)).toContain("11:00 AM - 9:00 PM");
    // A distant dated mention is not a list neighbor.
    expect.soft(ask("March 3, 2026", `${head}MondayMar. 28:00 AM - 10:00 PM. Holiday hours may vary by location. TuesdayMar. 311:00 AM - 9:00 PM`)).toContain("couldn't verify");
    // Stale and fresh lists in one snippet: the matching occurrence
    // verifies, the stale occurrence does not block it.
    expect.soft(ask("March 3, 2026", `${mar31List} ${mar3List}`)).toContain("11:00 AM - 9:00 PM");
    expect.soft(ask("March 31, 2026", `${mar3List} ${mar31List}`)).toContain("1:00 PM - 9:00 PM");
    // Explicit separators, ordinals, and years are unambiguous and
    // need no neighbors.
    expect.soft(ask("March 3, 2026", `${head}TuesdayMar. 3 11:00 AM - 9:00 PM`)).toContain("11:00 AM - 9:00 PM");
    expect.soft(ask("March 31, 2026", `${head}TuesdayMar. 31 1:00 PM - 9:00 PM`)).toContain("1:00 PM - 9:00 PM");
    expect.soft(ask("March 3, 2026", `${head}Tuesday, March 3rd, 2026 11:00 AM - 9:00 PM`)).toContain("11:00 AM - 9:00 PM");
    expect.soft(ask("March 31, 2026", `${head}Tuesday, March 31, 2025 1:00 PM - 9:00 PM`)).toContain("couldn't verify");
    // Unambiguous concatenations need no neighbors: Dec 29 at 10,
    // Mar 7 at 11 (Mar 71 is not a date), Feb 3 at 11 (Feb 31 is not
    // a date), Mar 3 at 10 (Mar 31 at 0 is not a time).
    expect.soft(ask("December 29, 2026", `${head}TuesdayDec. 2910:00 AM - 9:00 PM`)).toContain("10:00 AM - 9:00 PM");
    expect.soft(ask("March 7, 2026", `${head}SaturdayMar. 711:00 AM - 9:00 PM`)).toContain("11:00 AM - 9:00 PM");
    expect.soft(ask("February 3, 2026", `${head}TuesdayFeb. 311:00 AM - 9:00 PM`)).toContain("11:00 AM - 9:00 PM");
    expect.soft(ask("March 3, 2026", `${head}TuesdayMar. 310:00 AM - 9:00 PM`)).toContain("10:00 AM - 9:00 PM");
    // No-minutes ambiguous hour follows the same neighbor rule.
    expect.soft(ask("March 3, 2026", `${head}MondayMar. 28 AM - 10 PMTuesdayMar. 311 AM - 9 PMWednesdayMar. 48 AM - 10 PM`)).toContain("11 AM - 9 PM");
    expect.soft(ask("March 3, 2026", `${head}TuesdayMar. 311 AM - 9 PM`)).toContain("couldn't verify");
    // Year boundary: Jan 1, 2027 at 11 AM vs Jan 11 at 1 PM, proven
    // by Dec 31 / Jan 2 neighbors.
    const jan1List = `${head}ThursdayDec. 318:00 AM - 10:00 PMFridayJan. 111:00 AM - 9:00 PMSaturdayJan. 28:00 AM - 10:00 PM`;
    expect.soft(ask("January 1, 2027", jan1List)).toContain("11:00 AM - 9:00 PM");
    expect.soft(ask("January 11, 2030", jan1List)).toContain("couldn't verify");
    // Leap year: Mar 1, 2028 at 11 AM proven by Feb 29 / Mar 2.
    const leapList = `${head}TuesdayFeb. 298:00 AM - 10:00 PMWednesdayMar. 111:00 AM - 9:00 PMThursdayMar. 28:00 AM - 10:00 PM`;
    expect.soft(ask("March 1, 2028", leapList)).toContain("11:00 AM - 9:00 PM");
    // List-shape variants: full month names with years, hyphen and
    // bullet separators, a missing Monday, and lowercase entries.
    expect.soft(ask("March 3, 2026", `${head}Monday, March 2, 2026 8:00 AM - 10:00 PM - TuesdayMar. 311:00 AM - 9:00 PM · Wednesday, March 4, 2026 8:00 AM - 10:00 PM`)).toContain("11:00 AM - 9:00 PM");
    expect.soft(ask("March 3, 2026", `${head}SundayMar. 18:00 AM - 10:00 PMTuesdayMar. 311:00 AM - 9:00 PM`)).toContain("11:00 AM - 9:00 PM");
    expect.soft(ask("March 3, 2026", `${head}mondaymar. 28:00 am - 10:00 pmtuesdaymar. 311:00 am - 9:00 pmwednesdaymar. 48:00 am - 10:00 pm`)).toContain("11:00 am - 9:00 pm");
    expect.soft(ask("March 31, 2026", `${head}Monday, March 30, 2025 8:00 AM - 10:00 PMTuesdayMar. 311:00 PM - 9:00 PM`)).toContain("couldn't verify");
    // Geek Squad dated hours still never verify store hours.
    const geek = formatStoreHoursSearchResult(
      (() => { const t = resolveStoreHoursTurn("when does Best Buy in Muskegon open on March 3, 2026?", [], new Date("2026-01-01T08:02:00-05:00"), "America/Detroit"); if (!t || t.kind !== "search") throw new Error("expected search"); return t; })(),
      [{ title: "Geek Squad at Best Buy Muskegon, MI", url, description: mar3List }],
    );
    expect.soft(geek).toContain("couldn't verify");
  });

  it("evidence ranking: official domain beats third-party, conflicts do not guess", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    const history = [
      { role: "user" as const, content: "when does Best Buy open tomorrow" },
      { role: "assistant" as const, content: "Which city or branch of Best Buy should I check for Tuesday, December 29, 2026? Hours vary by location, so I won't guess from another store." },
    ];
    const turn = resolveStoreHoursTurn("Muskegon", history, now, "America/Detroit");
    if (!turn || turn.kind !== "search") throw new Error("expected search");
    const thirdParty = { title: "Best Buy Muskegon Store Hours", url: "https://www.storeopeninghours.com/best-buy-muskegon", description: "Best Buy Muskegon Tuesday: 11:00 AM - 7:00 PM" };
    const officialGeneric = { title: "Best Buy in Muskegon, MI - 5425 Harvey St", url: "https://stores.bestbuy.com/mi/muskegon/5425-harvey-st-493.html", description: "Best Buy 5425 Harvey St Muskegon, MI Tuesday: 10:00 AM - 9:00 PM" };
    // Live failure shape: aggregator ranked first in search results,
    // official page later with generic weekday hours. Official wins.
    const live = formatStoreHoursSearchResult(turn, [thirdParty, officialGeneric]);
    expect.soft(live).toContain("10:00 AM - 9:00 PM");
    expect.soft(live).toContain("stores.bestbuy.com");
    expect.soft(live).not.toContain("11:00 AM - 7:00 PM");
    expect.soft(live).not.toContain("storeopeninghours");
    // Official compact schema also beats a third-party exact-dated entry.
    const officialCompact = { ...officialGeneric, description: "Best Buy 5425 Harvey St Muskegon, MI Hours: Mo,Tu,We,Sa 10:00-21:00, Th 10:00-19:00, Fr,Su 10:00-20:00" };
    const thirdDated = { ...thirdParty, description: "Best Buy Muskegon Store Hours MondayDec. 2811:00 AM - 7:00 PMTuesdayDec. 2911:00 AM - 7:00 PMWednesdayDec. 3011:00 AM - 7:00 PM" };
    expect.soft(formatStoreHoursSearchResult(turn, [thirdDated, officialCompact])).toContain("10:00 AM - 9:00 PM");
    // Lookalike and foreign-ccTLD hosts are not the US official domain.
    for (const url of ["https://bestbuy.com.evil.example/muskegon", "https://evilbestbuy.com/muskegon", "https://bestbuy.storeopeninghours.com/muskegon", "https://www.bestbuy.ca/en-ca/store/306"]) {
      const out = formatStoreHoursSearchResult(turn, [
        { title: "Best Buy Muskegon MI", url, description: "Best Buy Muskegon, MI Tuesday: 11:00 AM - 7:00 PM" },
        officialGeneric,
      ]);
      expect.soft(out, url).toContain("10:00 AM - 9:00 PM");
      expect.soft(out, url).toContain("stores.bestbuy.com");
    }
    // Official closed beats third-party open.
    const officialClosed = { ...officialGeneric, description: "Best Buy 5425 Harvey St Muskegon, MI Tuesday: Closed" };
    expect.soft(formatStoreHoursSearchResult(turn, [thirdParty, officialClosed]).toLowerCase()).toContain("closed on tuesday");
    // Two official pages disagreeing at the same strength: no guess.
    const officialConflict = { ...officialGeneric, url: "https://www.bestbuy.com/store-details/00160/muskegon-mi", description: "Best Buy Muskegon, MI Tuesday: 9:00 AM - 8:00 PM" };
    expect.soft(formatStoreHoursSearchResult(turn, [officialGeneric, officialConflict])).toContain("couldn't verify");
    // Third-party disagreement with no official evidence: no first-wins.
    const thirdConflict = { title: "Best Buy Muskegon Hours", url: "https://www.hours-locations.com/best-buy/muskegon-mi/", description: "Best Buy Muskegon Tuesday: 9:00 AM - 8:00 PM" };
    expect.soft(formatStoreHoursSearchResult(turn, [thirdParty, thirdConflict])).toContain("couldn't verify");
    // Agreeing third-party sources still verify when no official page does.
    const thirdAgree = { ...thirdConflict, description: "Best Buy Muskegon Tuesday: 11 a.m. - 7 p.m." };
    expect.soft(formatStoreHoursSearchResult(turn, [thirdParty, thirdAgree])).toContain("11:00 AM - 7:00 PM");
    // Geek Squad generic hours never verify store hours, even official.
    const geekGeneric = { title: "Geek Squad at Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/geeksquad.html", description: "Geek Squad Best Buy Muskegon, MI Tuesday: 10:00 AM - 9:00 PM" };
    expect.soft(formatStoreHoursSearchResult(turn, [geekGeneric])).toContain("couldn't verify");
    expect.soft(formatStoreHoursSearchResult(turn, [geekGeneric, thirdParty])).toContain("11:00 AM - 7:00 PM");
  });

  it("official source selection: an aggregator never answers when the official branch page is present", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    // Exact staging sequence shape: asked Tuesday, December 29, 2026,
    // "tomorrow" is Wednesday, December 30, and the bare-city reply
    // pins the Muskegon branch. Staging cited the aggregator's
    // 11:00 AM - 7:00 PM while the official store page rode first in
    // the sources list.
    const now = new Date("2026-12-29T08:02:00-05:00");
    const history = [
      { role: "user" as const, content: "when does Best Buy open tomorrow" },
      { role: "assistant" as const, content: "Which city or branch of Best Buy should I check for Wednesday, December 30, 2026? Hours vary by location, so I won't guess from another store." },
    ];
    const turn = resolveStoreHoursTurn("Muskegon", history, now, "America/Detroit");
    if (!turn || turn.kind !== "search") throw new Error("expected search");
    expect.soft(turn.dateLabel).toContain("Wednesday, December 30, 2026");
    const aggregator = { title: "Best Buy Muskegon Store Hours", url: "https://www.storeopeninghours.com/best-buy-muskegon", description: "Best Buy Muskegon, MI Wednesday: 11:00 AM - 7:00 PM" };
    const officialUrl = "https://stores.bestbuy.com/mi/muskegon/5425-harvey-st-480.html";
    const officialTitle = "Best Buy in Muskegon, MI - 5425 Harvey St";
    // Official dated hours beat the aggregator's conflicting hours,
    // wherever search ranked each result.
    const officialDated = { title: officialTitle, url: officialUrl, description: "Geek Squad hours may vary from Store hours Best Buy Muskegon 5425 Harvey St Muskegon, MI 49444 Store Hours MondayDec. 288:00 AM - 10:00 PMTuesdayDec. 2910:00 AM - 9:00 PMWednesdayDec. 3010:00 AM - 9:00 PM" };
    const datedOut = formatStoreHoursSearchResult(turn, [aggregator, officialDated]);
    expect.soft(datedOut).toContain("10:00 AM - 9:00 PM");
    expect.soft(datedOut).toContain("stores.bestbuy.com");
    expect.soft(datedOut).not.toContain("11:00 AM - 7:00 PM");
    expect.soft(datedOut).not.toContain("storeopeninghours");
    // Official branch page present but its snippet carries no
    // parseable Wednesday hours — disclaimer/marketing only, or a
    // dated list that ends before Wednesday. The aggregator must not
    // fill the gap: honest couldn't-verify instead.
    for (const description of [
      "Best Buy Muskegon, MI 49444. Shop TVs, computers, appliances and more. Geek Squad hours may vary from Store hours.",
      "Best Buy Muskegon 5425 Harvey St Muskegon, MI 49444 Store Hours MondayDec. 288:00 AM - 10:00 PMTuesdayDec. 2910:00 AM - 9:00 PM",
    ]) {
      const out = formatStoreHoursSearchResult(turn, [{ title: officialTitle, url: officialUrl, description }, aggregator]);
      expect.soft(out, description).toContain("couldn't verify");
      expect.soft(out, description).not.toContain("11:00 AM - 7:00 PM");
      expect.soft(out, description).not.toContain("storeopeninghours");
    }
    // An official page for a different branch does not block the
    // aggregator for the asked branch.
    const otherBranch = { title: "Best Buy in Grand Rapids, MI", url: "https://stores.bestbuy.com/mi/grand-rapids/store.html", description: "Best Buy Grand Rapids, Michigan Wednesday: 10:00 AM - 9:00 PM" };
    expect.soft(formatStoreHoursSearchResult(turn, [otherBranch, aggregator])).toContain("11:00 AM - 7:00 PM");
    // Same rule for a non-Best-Buy brand: official dated hours win,
    // and an unparseable official snippet blocks the aggregator.
    const targetTurn = resolveStoreHoursTurn("when does Target in Grand Rapids open tomorrow?", [], now, "America/Detroit");
    if (!targetTurn || targetTurn.kind !== "search") throw new Error("expected search");
    const targetAggregator = { title: "Target Grand Rapids Store Hours", url: "https://www.storeopeninghours.com/target-grand-rapids", description: "Target Grand Rapids, Michigan Wednesday: 9:00 AM - 9:00 PM" };
    const targetOfficialDated = { title: "Target Grand Rapids, MI", url: "https://www.target.com/sl/grand-rapids/123", description: "Target Grand Rapids, Michigan Store Hours MondayDec. 288:00 AM - 10:00 PMTuesdayDec. 298:00 AM - 10:00 PMWednesdayDec. 308:00 AM - 10:00 PM" };
    const targetOut = formatStoreHoursSearchResult(targetTurn, [targetAggregator, targetOfficialDated]);
    expect.soft(targetOut).toContain("8:00 AM - 10:00 PM");
    expect.soft(targetOut).toContain("target.com");
    expect.soft(targetOut).not.toContain("storeopeninghours");
    const targetOfficialUnparseable = { title: "Target Grand Rapids, MI", url: "https://www.target.com/sl/grand-rapids/123", description: "Target Grand Rapids, Michigan. Shop groceries, clothing, electronics and more at your Grand Rapids Target store." };
    const targetBlocked = formatStoreHoursSearchResult(targetTurn, [targetOfficialUnparseable, targetAggregator]);
    expect.soft(targetBlocked).toContain("couldn't verify");
    expect.soft(targetBlocked).not.toContain("9:00 AM - 9:00 PM");
    expect.soft(targetBlocked).not.toContain("storeopeninghours");
  });

  it("official page extraction: exact Muskegon sequence answers from the fetched official page", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult, resolveStoreHoursSearchResult } =
      await import("@/lib/litt-intelligence/tool-executor");
    // Staging 2026-12-29 (9c7a49b): "when does Best Buy open
    // tomorrow" -> clarify -> "Muskegon". Official branch + city
    // pages rode first, third-party listings followed, and the
    // snippet carried no parseable Wednesday hours, so the answer
    // was couldn't-verify. The official page itself publishes the
    // schedule as schema openingHours; extraction must answer from
    // it — never from localmint/hoursguide/storeopeninghours.
    const now = new Date("2026-12-29T18:16:00-05:00");
    const history = [
      { role: "user" as const, content: "when does Best Buy open tomorrow" },
      { role: "assistant" as const, content: "Which city or branch of Best Buy should I check for Wednesday, December 30, 2026? Hours vary by location, so I won't guess from another store." },
    ];
    const turn = resolveStoreHoursTurn("Muskegon", history, now, "America/Detroit");
    if (!turn || turn.kind !== "search") throw new Error("expected search");
    const officialUrl = "https://stores.bestbuy.com/mi/muskegon/5425-harvey-st-480.html";
    const results = [
      { title: "Best Buy in Muskegon, MI - 5425 Harvey St - Electronics, Appliances & More", url: officialUrl, description: "Best Buy Muskegon 5425 Harvey St Muskegon, MI 49444 Store Hours MondayDec. 288:00 AM - 10:00 PMTuesdayDec. 2910:00 AM - 9:00 PM Geek Squad hours may vary from Store hours" },
      { title: "Best Buy Stores in Muskegon, Michigan | Shop Electronics & More", url: "https://stores.bestbuy.com/mi/muskegon.html", description: "Best Buy stores in Muskegon, Michigan" },
      { title: "Best Buy in Muskegon, MI, Store Hours", url: "https://www.localmint.com/us/best-buy-muskegon-hours-224969", description: "Best Buy Muskegon, Michigan Wednesday: 11:00 AM - 7:00 PM" },
      { title: "Best Buy in Muskegon, MI 49444 - Hours Guide", url: "https://www.hoursguide.com/best-buy/muskegon/2689/", description: "Best Buy Muskegon, MI Wednesday: 11:00 AM - 7:00 PM" },
      { title: "Best Buy - Muskegon, MI - Hours & Weekly Ad", url: "https://www.storeopeninghours.com/best-buy-muskegon-mi", description: "Best Buy Muskegon, MI Wednesday: 11:00 AM - 7:00 PM" },
    ];
    // Snippets alone: official present, so no third-party tier may
    // answer — honest couldn't-verify.
    const snippetOnly = formatStoreHoursSearchResult(turn, results);
    expect.soft(snippetOnly).toContain("couldn't verify");
    expect.soft(snippetOnly).not.toContain("11:00 AM - 7:00 PM");

    const officialPage = `<html><head><script type="application/ld+json">${JSON.stringify({
      "@type": "Store",
      name: "Best Buy Muskegon",
      address: { addressLocality: "Muskegon", addressRegion: "MI" },
      openingHours: ["Mo,Tu,We,Sa 10:00-21:00", "Th 10:00-19:00", "Fr,Su 10:00-20:00"],
    })}</script></head><body>Store Hours Curbside Hours Geek Squad hours may vary from Store hours.</body></html>`;
    const fetchedUrls: string[] = [];
    const answer = await resolveStoreHoursSearchResult(turn, results, async (url) => {
      fetchedUrls.push(url);
      return { url, content: officialPage };
    }, now);
    expect.soft(answer).toContain("Best Buy in Muskegon is open 10:00 AM - 9:00 PM on Wednesday, December 30, 2026");
    expect.soft(answer).toContain("stores.bestbuy.com");
    expect.soft(answer).not.toContain("11:00 AM - 7:00 PM");
    expect.soft(answer).not.toContain("localmint");
    expect.soft(answer).not.toContain("storeopeninghours");
    // Only the official branch page is fetched — never a third party.
    expect.soft(fetchedUrls).toEqual([officialUrl]);

    // Fetch failure keeps the honest couldn't-verify; the
    // aggregator/tier-1 hours still never fill in.
    const fetchFailed = await resolveStoreHoursSearchResult(turn, results, async () => null, now);
    expect.soft(fetchFailed).toContain("couldn't verify");
    expect.soft(fetchFailed).not.toContain("11:00 AM - 7:00 PM");

    // A redirect to another branch rejects the fetched schedule.
    const redirected = await resolveStoreHoursSearchResult(turn, results, async (url) =>
      url === officialUrl
        ? { url: "https://stores.bestbuy.com/mi/grand-rapids/7000-28th-st-100.html", content: officialPage }
        : null, now);
    expect.soft(redirected).toContain("couldn't verify");

    // Weekly schema never verifies a far-off date: only exact dated
    // evidence may answer there.
    const farTurn = resolveStoreHoursTurn("when does Best Buy in Muskegon open on January 20, 2027?", [], now, "America/Detroit");
    if (!farTurn || farTurn.kind !== "search") throw new Error("expected search");
    const farAnswer = await resolveStoreHoursSearchResult(farTurn, results, async (url) =>
      url === officialUrl ? { url, content: officialPage } : null, now);
    expect.soft(farAnswer).toContain("couldn't verify");

    // Same extraction for a non-Best-Buy brand via
    // openingHoursSpecification — nothing is hardcoded.
    const targetTurn = resolveStoreHoursTurn("when does Target in Grand Rapids open tomorrow?", [], now, "America/Detroit");
    if (!targetTurn || targetTurn.kind !== "search") throw new Error("expected search");
    const targetPage = `<html><head><script type="application/ld+json">${JSON.stringify({
      "@type": "Store",
      name: "Target Grand Rapids",
      address: { addressLocality: "Grand Rapids" },
      openingHoursSpecification: [
        { dayOfWeek: ["Monday", "Tuesday", "Wednesday"], opens: "08:00", closes: "22:00" },
      ],
    })}</script></head><body></body></html>`;
    const targetAnswer = await resolveStoreHoursSearchResult(targetTurn, [
      { title: "Target Grand Rapids, MI", url: "https://www.target.com/sl/grand-rapids/123", description: "Target Grand Rapids, Michigan. Shop groceries and clothing." },
      { title: "Target Grand Rapids Store Hours", url: "https://www.storeopeninghours.com/target-grand-rapids", description: "Target Grand Rapids, Michigan Wednesday: 9:00 AM - 9:00 PM" },
    ], async (url) => ({ url, content: targetPage }), now);
    expect.soft(targetAnswer).toContain("8:00 AM - 10:00 PM");
    expect.soft(targetAnswer).toContain("target.com");
    expect.soft(targetAnswer).not.toContain("storeopeninghours");
  });

  it("Canada official domain without a province, and Geek Squad asked directly", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    const search = (q: string, history: Array<{ role: "user" | "assistant"; content: string }> = []) => {
      const turn = resolveStoreHoursTurn(q, history, now, "America/Detroit");
      if (!turn || turn.kind !== "search") throw new Error(`expected search for ${q}: ${JSON.stringify(turn)}`);
      return turn;
    };
    const caToronto = { title: "Best Buy Toronto, ON", url: "https://www.bestbuy.ca/en-ca/store/123", description: "Best Buy Toronto, Ontario Tuesday: 10:00 AM - 9:00 PM" };
    const usToronto = { title: "Best Buy Toronto, OH", url: "https://stores.bestbuy.com/oh/toronto/store.html", description: "Best Buy Toronto, Ohio Tuesday: 11:00 AM - 7:00 PM" };
    const aggregatorToronto = { title: "Best Buy Toronto Store Hours", url: "https://www.storeopeninghours.com/best-buy-toronto", description: "Best Buy Toronto, Ontario Tuesday: 11:00 AM - 7:00 PM" };

    // Province-less Toronto is genuinely ambiguous (Ontario vs Ohio):
    // each country's official page is official for its own branch, so
    // disagreeing official evidence verifies nothing instead of the
    // .com page winning by default.
    const torontoBare = search("when does Best Buy in Toronto open tomorrow?");
    expect.soft(torontoBare.place).toBe("Toronto");
    expect.soft(formatStoreHoursSearchResult(torontoBare, [usToronto, caToronto])).toContain("couldn't verify");
    expect.soft(formatStoreHoursSearchResult(torontoBare, [caToronto, usToronto])).toContain("couldn't verify");
    // With no US branch in evidence, the Canadian official domain
    // outranks an aggregator even though no province was asked.
    const caWins = formatStoreHoursSearchResult(torontoBare, [aggregatorToronto, caToronto]);
    expect.soft(caWins).toContain("10:00 AM - 9:00 PM");
    expect.soft(caWins).toContain("bestbuy.ca");
    expect.soft(caWins).not.toContain("storeopeninghours");
    // A .com page describing the Ontario branch is the wrong
    // country's operation for that evidence: .ca still wins.
    const comOntario = { title: "Best Buy Toronto, ON", url: "https://www.bestbuy.com/store/toronto", description: "Best Buy Toronto, Ontario Tuesday: 11:00 AM - 7:00 PM" };
    expect.soft(formatStoreHoursSearchResult(torontoBare, [comOntario, caToronto])).toContain("10:00 AM - 9:00 PM");
    // Province-less Calgary: Alberta evidence on .ca beats a .com
    // page carrying the same Alberta branch, and beats an aggregator.
    const calgaryBare = search("when does Best Buy in Calgary open tomorrow?");
    const caCalgary = { title: "Best Buy Calgary, AB", url: "https://stores.bestbuy.ca/ab/calgary/store.html", description: "Best Buy Calgary, Alberta Tuesday: 10:00 AM - 9:00 PM" };
    const comCalgary = { title: "Best Buy Calgary, AB", url: "https://www.bestbuy.com/store/calgary", description: "Best Buy Calgary, Alberta Tuesday: 11:00 AM - 7:00 PM" };
    const calgaryOut = formatStoreHoursSearchResult(calgaryBare, [comCalgary, caCalgary]);
    expect.soft(calgaryOut).toContain("10:00 AM - 9:00 PM");
    expect.soft(calgaryOut).toContain("bestbuy.ca");
    // Canadian evidence can also arrive as a postal code or a
    // province abbreviation with no province name in the snippet.
    const postalCalgary = { title: "Best Buy Calgary", url: "https://www.bestbuy.ca/en-ca/store/456", description: "Best Buy Calgary T2P 1J9 Tuesday: 10:00 AM - 9:00 PM" };
    expect.soft(formatStoreHoursSearchResult(calgaryBare, [comCalgary, postalCalgary])).toContain("10:00 AM - 9:00 PM");
    // Explicit province/state still pins the country both ways.
    const torontoOn = search("when does Best Buy in Toronto, Ontario open tomorrow?");
    expect.soft(formatStoreHoursSearchResult(torontoOn, [comOntario, caToronto])).toContain("10:00 AM - 9:00 PM");
    const torontoOh = search("when does Best Buy in Toronto, Ohio open tomorrow?");
    const caOhio = { title: "Best Buy Toronto, OH", url: "https://www.bestbuy.ca/en-ca/store/789", description: "Best Buy Toronto, Ohio Tuesday: 9:00 AM - 8:00 PM" };
    const ohioOut = formatStoreHoursSearchResult(torontoOh, [caOhio, usToronto]);
    expect.soft(ohioOut).toContain("11:00 AM - 7:00 PM");
    expect.soft(ohioOut).toContain("bestbuy.com");
    // State-less Muskegon with Michigan evidence: .ca is not the US
    // official domain, and neither is a foreign ccTLD like .co.uk.
    const muskegonBare = search("when does Best Buy in Muskegon open tomorrow?");
    const usMuskegon = { title: "Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/store.html", description: "Best Buy Muskegon, Michigan Tuesday: 10:00 AM - 9:00 PM" };
    for (const url of ["https://www.bestbuy.ca/en-ca/store/306", "https://www.bestbuy.co.uk/store/muskegon", "https://bestbuy.ca.evil.example/toronto", "https://evilbestbuy.ca/toronto"]) {
      const out = formatStoreHoursSearchResult(muskegonBare, [
        { title: "Best Buy Muskegon, MI", url, description: "Best Buy Muskegon, Michigan Tuesday: 11:00 AM - 7:00 PM" },
        usMuskegon,
      ]);
      expect.soft(out, url).toContain("10:00 AM - 9:00 PM");
      expect.soft(out, url).toContain("stores.bestbuy.com");
    }
    // Canadian lookalikes are not official for a Canadian branch.
    for (const url of ["https://bestbuy.ca.evil.example/toronto", "https://evilbestbuy.ca/toronto", "https://bestbuy.storeopeninghours.ca/toronto"]) {
      const out = formatStoreHoursSearchResult(torontoBare, [
        { title: "Best Buy Toronto, ON", url, description: "Best Buy Toronto, Ontario Tuesday: 11:00 AM - 7:00 PM" },
        caToronto,
      ]);
      expect.soft(out, url).toContain("10:00 AM - 9:00 PM");
      expect.soft(out, url).toContain("bestbuy.ca/en-ca");
    }

    // Geek Squad asked directly: its own page verifies its own hours
    // in every shape, official Best Buy domain included.
    const geekTurn = search("when does Geek Squad in Muskegon open tomorrow?");
    expect.soft(geekTurn.business.toLowerCase()).toContain("geek squad");
    const geekOfficial = { title: "Geek Squad at Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/geeksquad.html", description: "Geek Squad Best Buy Muskegon, Michigan Tuesday: 10:00 AM - 9:00 PM" };
    const geekAggregator = { title: "Geek Squad Muskegon Store Hours", url: "https://www.storeopeninghours.com/geek-squad-muskegon", description: "Geek Squad Muskegon, Michigan Tuesday: 11:00 AM - 7:00 PM" };
    const geekOut = formatStoreHoursSearchResult(geekTurn, [geekAggregator, geekOfficial]);
    expect.soft(geekOut).toContain("Geek Squad in Muskegon is open 10:00 AM - 9:00 PM");
    expect.soft(geekOut).toContain("stores.bestbuy.com");
    expect.soft(geekOut).not.toContain("storeopeninghours");
    const geekCompact = { ...geekOfficial, description: "Geek Squad Muskegon, MI Hours: Mo,Tu,We,Sa 10:00-21:00, Th 10:00-19:00, Fr,Su 10:00-20:00" };
    expect.soft(formatStoreHoursSearchResult(geekTurn, [geekCompact])).toContain("10:00 AM - 9:00 PM");
    const geekDated = { ...geekOfficial, description: "Geek Squad Muskegon, MI Store Hours MondayDec. 288:00 AM - 10:00 PMTuesdayDec. 2910:00 AM - 9:00 PMWednesdayDec. 3010:00 AM - 9:00 PM" };
    expect.soft(formatStoreHoursSearchResult(geekTurn, [geekDated])).toContain("10:00 AM - 9:00 PM");
    const geekClosed = { ...geekOfficial, description: "Geek Squad Best Buy Muskegon, Michigan Tuesday: Closed" };
    expect.soft(formatStoreHoursSearchResult(geekTurn, [geekAggregator, geekClosed]).toLowerCase()).toContain("closed on tuesday");
    // The parent store's hours never verify Geek Squad hours, even
    // when the store snippet mentions Geek Squad services.
    const storePage = { title: "Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/store.html", description: "Geek Squad services available. Best Buy Muskegon, Michigan Tuesday: 9:00 AM - 8:00 PM" };
    expect.soft(formatStoreHoursSearchResult(geekTurn, [storePage])).toContain("couldn't verify");
    expect.soft(formatStoreHoursSearchResult(geekTurn, [storePage, geekOfficial])).toContain("10:00 AM - 9:00 PM");
    // Geek Squad evidence identified only by its URL path is still
    // Geek Squad evidence: excluded for Best Buy, valid for Geek Squad.
    const geekUrlOnly = { title: "Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/geeksquad.html", description: "Best Buy Muskegon, Michigan Tuesday: 10:00 AM - 9:00 PM" };
    expect.soft(formatStoreHoursSearchResult(muskegonBare, [geekUrlOnly])).toContain("couldn't verify");
    // Direct phrasings and the bare-city follow-up keep Geek Squad as
    // the asked business.
    for (const q of [
      "when does Geek Squad at Best Buy in Muskegon open tomorrow?",
      "What are Geek Squad's hours in Muskegon tomorrow?",
    ]) {
      const turn = search(q);
      expect.soft(turn.business.toLowerCase(), q).toContain("geek squad");
      expect.soft(formatStoreHoursSearchResult(turn, [geekOfficial]), q).toContain("10:00 AM - 9:00 PM");
    }
    const geekFollowUp = search("Muskegon", [
      { role: "user", content: "when does Geek Squad open tomorrow" },
      { role: "assistant", content: "Which city or branch of Geek Squad should I check for Tuesday, December 29, 2026? Hours vary by location, so I won't guess from another store." },
    ]);
    expect.soft(geekFollowUp.business.toLowerCase()).toContain("geek squad");
    expect.soft(formatStoreHoursSearchResult(geekFollowUp, [geekOfficial])).toContain("10:00 AM - 9:00 PM");
    // Combined: province-less Toronto Geek Squad on bestbuy.ca beats
    // an aggregator, and a US Geek Squad page for Toronto, Ohio
    // conflicts instead of winning by default.
    const geekToronto = search("when does Geek Squad in Toronto open tomorrow?");
    const geekCa = { title: "Geek Squad at Best Buy Toronto, ON", url: "https://www.bestbuy.ca/en-ca/store/123/geeksquad", description: "Geek Squad Toronto, Ontario Tuesday: 10:00 AM - 9:00 PM" };
    const geekUs = { title: "Geek Squad at Best Buy Toronto, OH", url: "https://stores.bestbuy.com/oh/toronto/geeksquad.html", description: "Geek Squad Toronto, Ohio Tuesday: 11:00 AM - 7:00 PM" };
    const geekAggToronto = { title: "Geek Squad Toronto Store Hours", url: "https://www.storeopeninghours.com/geek-squad-toronto", description: "Geek Squad Toronto, Ontario Tuesday: 11:00 AM - 7:00 PM" };
    expect.soft(formatStoreHoursSearchResult(geekToronto, [geekAggToronto, geekCa])).toContain("10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekToronto, [geekUs, geekCa])).toContain("couldn't verify");
  });

  it("review matrix: connector cities, host store, possessive brands, department services", async () => {
    const { resolveStoreHoursTurn, isStoreHoursFollowUpCandidate, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    const search = (q: string, history: Array<{ role: "user" | "assistant"; content: string }> = []) => {
      const turn = resolveStoreHoursTurn(q, history, now, "America/Detroit");
      if (!turn || turn.kind !== "search") throw new Error(`expected search for ${q}: ${JSON.stringify(turn)}`);
      return turn;
    };
    const pending = (business: string) => [
      { role: "user" as const, content: `when does ${business} open tomorrow` },
      { role: "assistant" as const, content: `Which city or branch of ${business} should I check for Tuesday, December 29, 2026? Hours vary by location, so I won't guess from another store.` },
    ];

    // City names containing a preposition are one place, in direct
    // asks, fragments, and bare-city replies. A different Illinois
    // branch whose name merely contains "Lake" must not verify.
    for (const [q, history] of [
      ["When does Costco in Lake in the Hills, Illinois open tomorrow?", []],
      ["when does costco in lake in the hills, illinois open tomorrow?", []],
      ["When does Costco near Lake in the Hills open tomorrow?", []],
      ["Costco in Lake in the Hills, Illinois", pending("Costco")],
      ["Lake in the Hills", pending("Costco")],
      ["Lake in the Hills, Illinois", pending("Costco")],
      ["in Lake in the Hills, Illinois", pending("Costco")],
    ] as Array<[string, Array<{ role: "user" | "assistant"; content: string }>]> ) {
      const turn = search(q, history);
      expect.soft(turn.business.toLowerCase(), q).toContain("costco");
      expect.soft(turn.place.toLowerCase(), q).toContain("lake in the hills");
    }
    expect.soft(isStoreHoursFollowUpCandidate("Lake in the Hills")).toBe(true);
    const lakeTurn = search("When does Costco in Lake in the Hills, Illinois open tomorrow?");
    const lakeRight = { title: "Costco Lake in the Hills, IL", url: "https://www.costco.com/warehouse-locations/lake-in-the-hills-il.html", description: "Costco Lake in the Hills, Illinois Tuesday: 10:00 AM - 8:30 PM" };
    const lakeWrong = { title: "Costco Lake Zurich, IL", url: "https://www.costco.com/warehouse-locations/lake-zurich-il.html", description: "Costco Lake Zurich, Illinois Tuesday: 9:00 AM - 8:00 PM" };
    expect.soft(formatStoreHoursSearchResult(lakeTurn, [lakeWrong])).toContain("couldn't verify");
    const lakeOut = formatStoreHoursSearchResult(lakeTurn, [lakeWrong, lakeRight]);
    expect.soft(lakeOut).toContain("10:00 AM - 8:30 PM");
    expect.soft(lakeOut).toContain("costco.com");
    // A temporal "in the ..." phrase is not swallowed into the city.
    expect.soft(search("when does Best Buy in Muskegon open tomorrow in the morning?").place).toBe("Muskegon");

    // "Geek Squad at Best Buy" with no city names a host store, not a
    // place: clarify instead of searching a branch never named. With
    // a city riding after the host (comma or not), that city is the
    // place.
    for (const q of [
      "When does Geek Squad at Best Buy open tomorrow?",
      "when does geek squad at best buy open tomorrow?",
      "When does Geek Squad in Best Buy open tomorrow?",
      "What are Geek Squad hours at Best Buy tomorrow?",
    ]) {
      const turn = resolveStoreHoursTurn(q, [], now, "America/Detroit");
      expect.soft(turn?.kind, q).toBe("clarify");
      expect.soft(turn?.business.toLowerCase(), q).toContain("geek squad");
    }
    expect.soft(resolveStoreHoursTurn("Geek Squad at Best Buy", pending("Geek Squad"), now, "America/Detroit")).toBeNull();
    expect.soft(resolveStoreHoursTurn("When does Geek Squad at Best Buy Outlet open tomorrow?", [], now, "America/Detroit")?.kind).toBe("clarify");
    const appleHost = resolveStoreHoursTurn("When does Apple at Best Buy open tomorrow?", [], now, "America/Detroit");
    expect.soft(appleHost?.kind).toBe("clarify");
    expect.soft(appleHost?.business).toBe("Apple");
    for (const [q, place] of [
      ["When does Geek Squad at Best Buy Muskegon, MI open tomorrow?", "Muskegon, MI"],
      ["When does Geek Squad at Best Buy Muskegon open tomorrow?", "Muskegon"],
      ["When does Geek Squad at Best Buy in Muskegon open tomorrow?", "Muskegon"],
      ["When does Geek Squad at Best Buy Lake in the Hills, Illinois open tomorrow?", "Lake in the Hills, Illinois"],
      ["Geek Squad at Best Buy Muskegon, MI", pending("Geek Squad")],
    ] as Array<[string, string | Array<{ role: "user" | "assistant"; content: string }>]> ) {
      const turn = search(q, Array.isArray(place) ? place : []);
      expect.soft(turn.business.toLowerCase(), q).toContain("geek squad");
      if (!Array.isArray(place)) expect.soft(turn.place, q).toBe(place);
      else expect.soft(turn.place, q).toBe("Muskegon, MI");
    }

    // Possessive brand names keep their apostrophe-s: it is part of
    // the name, and the official domain carries it (traderjoes.com).
    // A conflicting unlisted directory must not tie with the official
    // site. Plain possessives ("Best Buy's hours") still strip.
    const traderTurn = search("When does Trader Joe's in Pasadena open tomorrow?");
    expect.soft(traderTurn.business).toBe("Trader Joe's");
    const traderOfficial = { title: "Trader Joe's Pasadena, CA", url: "https://locations.traderjoes.com/ca/pasadena/", description: "Trader Joe's Pasadena, California Tuesday: 8:00 AM - 9:00 PM" };
    const traderDirectory = { title: "Trader Joe's Pasadena Hours", url: "https://example-directory.com/trader-joes-pasadena", description: "Trader Joe's Pasadena, California Tuesday: 9:00 AM - 8:00 PM" };
    const traderOut = formatStoreHoursSearchResult(traderTurn, [traderDirectory, traderOfficial]);
    expect.soft(traderOut).toContain("8:00 AM - 9:00 PM");
    expect.soft(traderOut).toContain("traderjoes.com");
    expect.soft(traderOut).not.toContain("example-directory");
    for (const [q, business, url] of [
      ["What are Trader Joe's hours in Pasadena tomorrow?", "Trader Joe's", "https://locations.traderjoes.com/ca/pasadena/"],
      ["when does trader joe's in pasadena open tomorrow?", "trader joe's", "https://locations.traderjoes.com/ca/pasadena/"],
      ["When does McDonald's in Muskegon open tomorrow?", "McDonald's", "https://www.mcdonalds.com/us/en-us/location/mi/muskegon.html"],
      ["When does Lowe's in Muskegon open tomorrow?", "Lowe's", "https://www.lowes.com/store/mi-muskegon"],
      ["When does Domino's in Muskegon open tomorrow?", "Domino's", "https://www.dominos.com/en/pages/order/"],
      ["When does Wendy's in Muskegon open tomorrow?", "Wendy's", "https://www.wendys.com/restaurant"],
    ] as Array<[string, string, string]>) {
      const turn = search(q);
      expect.soft(turn.business, q).toBe(business);
      const place = turn.place;
      const official = { title: `${business} ${place}`, url, description: `${business} ${place} Tuesday: 8:00 AM - 9:00 PM` };
      const directory = { title: `${business} ${place} Hours`, url: "https://example-directory.com/store", description: `${business} ${place} Tuesday: 9:00 AM - 8:00 PM` };
      const out = formatStoreHoursSearchResult(turn, [directory, official]);
      expect.soft(out, q).toContain("8:00 AM - 9:00 PM");
      expect.soft(out, q).not.toContain("example-directory");
    }
    // Typed without the apostrophe-s, the official domain still wins.
    const traderNoS = search("When does Trader Joe in Pasadena open tomorrow?");
    expect.soft(formatStoreHoursSearchResult(traderNoS, [traderDirectory, traderOfficial])).toContain("traderjoes.com");
    expect.soft(search("What are Best Buy's hours in Muskegon tomorrow?").business).toBe("Best Buy");
    expect.soft(search("What are Geek Squad's hours in Muskegon tomorrow?").business).toBe("Geek Squad");

    // A store snippet mentioning Geek Squad services during store
    // hours carries STORE hours: it verifies Best Buy and never
    // Geek Squad. An explicit Geek Squad schedule in the same
    // snippet is department evidence, and each ask reads its own.
    const bestBuyTurn = search("when does Best Buy in Muskegon open tomorrow?");
    const geekTurn = search("when does Geek Squad in Muskegon open tomorrow?");
    const servicesPage = { title: "Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/store.html", description: "Best Buy Muskegon, Michigan. Geek Squad services available during store hours. Tuesday: 10:00 AM - 9:00 PM" };
    expect.soft(formatStoreHoursSearchResult(bestBuyTurn, [servicesPage])).toContain("10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekTurn, [servicesPage])).toContain("couldn't verify");
    for (const description of [
      "Best Buy Muskegon, Michigan. Geek Squad services available during store hours Tuesday: 10:00 AM - 9:00 PM",
      "Best Buy Muskegon, Michigan. Visit Geek Squad for repairs during store hours. Tuesday: 10:00 AM - 9:00 PM",
      "Best Buy Muskegon, Michigan. Geek Squad services available. Tuesday: 10:00 AM - 9:00 PM",
    ]) {
      const page = { ...servicesPage, description };
      expect.soft(formatStoreHoursSearchResult(bestBuyTurn, [page]), description).toContain("10:00 AM - 9:00 PM");
      expect.soft(formatStoreHoursSearchResult(geekTurn, [page]), description).toContain("couldn't verify");
    }
    const bothPage = { title: "Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/store.html", description: "Best Buy Muskegon, Michigan store hours Tuesday: 10:00 AM - 9:00 PM. Geek Squad hours Tuesday: 11:00 AM - 7:00 PM" };
    expect.soft(formatStoreHoursSearchResult(bestBuyTurn, [bothPage])).toContain("10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekTurn, [bothPage])).toContain("11:00 AM - 7:00 PM");
    const geekSchedulePage = { title: "Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/store.html", description: "Best Buy Muskegon, Michigan. Geek Squad Tuesday: 11:00 AM - 7:00 PM" };
    expect.soft(formatStoreHoursSearchResult(geekTurn, [geekSchedulePage])).toContain("11:00 AM - 7:00 PM");
    expect.soft(formatStoreHoursSearchResult(bestBuyTurn, [geekSchedulePage])).toContain("couldn't verify");
  });

  it("review matrix: Apple Valley, Jack in the Box, semicolon schedules, hours-at phrasing", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    const search = (q: string, history: Array<{ role: "user" | "assistant"; content: string }> = []) => {
      const turn = resolveStoreHoursTurn(q, history, now, "America/Detroit");
      if (!turn || turn.kind !== "search") throw new Error(`expected search for ${q}: ${JSON.stringify(turn)}`);
      return turn;
    };
    const pending = (business: string) => [
      { role: "user" as const, content: `when does ${business} open tomorrow` },
      { role: "assistant" as const, content: `Which city or branch of ${business} should I check for Tuesday, December 29, 2026? Hours vary by location, so I won't guess from another store.` },
    ];

    // Apple Valley is one city. It must not split into business
    // "Apple" + place "Valley" when Apple is the pending business,
    // nor into host "Apple" + place "Valley" after "at".
    for (const [q, history, business] of [
      ["Apple Valley", pending("Apple"), "apple"],
      ["Apple Valley", pending("Best Buy"), "best buy"],
      ["Apple Valley, California", pending("Apple"), "apple"],
      ["When does Best Buy in Apple Valley open tomorrow?", [], "best buy"],
      ["When does Best Buy at Apple Valley open tomorrow?", [], "best buy"],
      ["When does Apple in Apple Valley open tomorrow?", [], "apple"],
      ["Best Buy Apple Valley", pending("Best Buy"), "best buy"],
      ["Apple Valley Best Buy", pending("Best Buy"), "best buy"],
    ] as Array<[string, Array<{ role: "user" | "assistant"; content: string }>, string]>) {
      const turn = search(q, history);
      expect.soft(turn.business.toLowerCase(), q).toBe(business);
      expect.soft(turn.place.toLowerCase(), q).toContain("apple valley");
    }
    const appleValleyTurn = search("When does Best Buy in Apple Valley, California open tomorrow?");
    const appleValleyRight = { title: "Best Buy Apple Valley, CA", url: "https://stores.bestbuy.com/ca/apple-valley/store.html", description: "Best Buy Apple Valley, California Tuesday: 10:00 AM - 9:00 PM" };
    const appleWrong = { title: "Best Buy Apple, CA", url: "https://stores.bestbuy.com/ca/apple/store.html", description: "Best Buy Apple, California Tuesday: 9:00 AM - 8:00 PM" };
    expect.soft(formatStoreHoursSearchResult(appleValleyTurn, [appleWrong])).toContain("couldn't verify");
    expect.soft(formatStoreHoursSearchResult(appleValleyTurn, [appleWrong, appleValleyRight])).toContain("10:00 AM - 9:00 PM");

    // "Jack in the Box" carries its own preposition: the business
    // boundary is the second "in", and Austin is the place. The
    // official jackinthebox.com domain outranks a directory.
    for (const [q, history] of [
      ["When does Jack in the Box in Austin open tomorrow?", []],
      ["when does jack in the box in austin open tomorrow?", []],
      ["What are Jack in the Box hours in Austin tomorrow?", []],
      ["Jack in the Box in Austin", pending("Jack in the Box")],
      ["Jack in the Box Austin", pending("Jack in the Box")],
      ["Jack in the Box Austin hours tomorrow", []],
    ] as Array<[string, Array<{ role: "user" | "assistant"; content: string }>]> ) {
      const turn = search(q, history);
      expect.soft(turn.business.toLowerCase(), q).toBe("jack in the box");
      expect.soft(turn.place.toLowerCase(), q).toContain("austin");
    }
    const jackTurn = search("When does Jack in the Box in Austin, Texas open tomorrow?");
    const jackOfficial = { title: "Jack in the Box Austin, TX", url: "https://locations.jackinthebox.com/tx/austin/", description: "Jack in the Box Austin, Texas Tuesday: 6:00 AM - 10:00 PM" };
    const jackDirectory = { title: "Jack in the Box Austin Hours", url: "https://example-directory.com/jack-austin", description: "Jack in the Box Austin, Texas Tuesday: 7:00 AM - 9:00 PM" };
    const jackOut = formatStoreHoursSearchResult(jackTurn, [jackDirectory, jackOfficial]);
    expect.soft(jackOut).toContain("6:00 AM - 10:00 PM");
    expect.soft(jackOut).toContain("jackinthebox.com");
    expect.soft(jackOut).not.toContain("example-directory");

    // Semicolon schedule lists: a weekday segment after ";" belongs
    // to the schedule label that opened the list. Wednesday after a
    // Geek Squad label is department evidence; Wednesday after a
    // store-hours label (or a services mention) is store evidence.
    const bestBuyWed = search("when does Best Buy in Muskegon open Wednesday?");
    const geekWed = search("when does Geek Squad in Muskegon open Wednesday?");
    const bothSemicolon = { title: "Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/store.html", description: "Best Buy Muskegon, Michigan store hours Tuesday: 10:00 AM - 9:00 PM; Wednesday: 10:00 AM - 9:00 PM. Geek Squad hours Tuesday: 11:00 AM - 7:00 PM; Wednesday: 11:00 AM - 7:00 PM" };
    expect.soft(formatStoreHoursSearchResult(bestBuyWed, [bothSemicolon])).toContain("10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekWed, [bothSemicolon])).toContain("11:00 AM - 7:00 PM");
    const geekOnlySemicolon = { ...bothSemicolon, description: "Best Buy Muskegon, Michigan. Geek Squad hours Tuesday: 11:00 AM - 7:00 PM; Wednesday: 11:00 AM - 7:00 PM" };
    expect.soft(formatStoreHoursSearchResult(geekWed, [geekOnlySemicolon])).toContain("11:00 AM - 7:00 PM");
    expect.soft(formatStoreHoursSearchResult(bestBuyWed, [geekOnlySemicolon])).toContain("couldn't verify");
    const servicesSemicolon = { ...bothSemicolon, description: "Best Buy Muskegon, Michigan. Geek Squad services available during store hours; Wednesday: 10:00 AM - 9:00 PM" };
    expect.soft(formatStoreHoursSearchResult(bestBuyWed, [servicesSemicolon])).toContain("10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekWed, [servicesSemicolon])).toContain("couldn't verify");

    // "Hours at <business> <city>" names the business after "at";
    // it is not a host store to strip, and the city riding after it
    // (with or without a second preposition) is the place.
    for (const [q, business, place] of [
      ["What are the hours at Best Buy Muskegon tomorrow?", "best buy", "Muskegon"],
      ["What are the hours at Best Buy in Muskegon tomorrow?", "best buy", "Muskegon"],
      ["What are hours at Best Buy Muskegon, Michigan tomorrow?", "best buy", "Muskegon, Michigan"],
      ["What are the hours at Best Buy in Apple Valley tomorrow?", "best buy", "Apple Valley"],
      ["What are the hours at Geek Squad at Best Buy Muskegon tomorrow?", "geek squad", "Muskegon"],
    ] as Array<[string, string, string]>) {
      const turn = search(q);
      expect.soft(turn.business.toLowerCase(), q).toBe(business);
      expect.soft(turn.place, q).toBe(place);
    }
    const hoursAtTurn = search("What are the hours at Best Buy Muskegon tomorrow?");
    const muskegonOfficial = { title: "Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/store.html", description: "Best Buy Muskegon, Michigan Tuesday: 10:00 AM - 9:00 PM" };
    expect.soft(formatStoreHoursSearchResult(hoursAtTurn, [muskegonOfficial])).toContain("10:00 AM - 9:00 PM");
  });

  it("review matrix: holiday hours, departments, store closure, region edges, hours-of", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    const search = (q: string) => {
      const turn = resolveStoreHoursTurn(q, [], now, "America/Detroit");
      if (!turn || turn.kind !== "search") throw new Error(`expected search for ${q}: ${JSON.stringify(turn)}`);
      return turn;
    };

    // Schedule modifiers are not a city: "Holiday Hours" with no
    // branch clarifies instead of searching a branch in "Holiday",
    // and a city riding before the modifier is the place. Real
    // cities named Holiday/Christmas pinned by a region survive.
    for (const q of [
      "What are Best Buy Holiday Hours Tomorrow?",
      "What are Best Buy Christmas Hours tomorrow?",
      "what are best buy holiday hours tomorrow?",
      "What are Best Buy Store Hours tomorrow?",
    ]) {
      const turn = resolveStoreHoursTurn(q, [], now, "America/Detroit");
      expect.soft(turn?.kind, q).toBe("clarify");
      expect.soft(turn?.business.toLowerCase(), q).toBe("best buy");
    }
    for (const q of [
      "What are Best Buy Muskegon Holiday Hours tomorrow?",
      "What are Best Buy Holiday Hours in Muskegon tomorrow?",
      "when does Best Buy in Muskegon holiday hours open tomorrow?",
    ]) {
      const turn = search(q);
      expect.soft(turn.business.toLowerCase(), q).toBe("best buy");
      expect.soft(turn.place, q).toBe("Muskegon");
    }
    expect.soft(search("When does Best Buy in Holiday, Florida open tomorrow?").place).toBe("Holiday, Florida");
    expect.soft(search("When does Best Buy in Christmas, Florida open tomorrow?").place).toBe("Christmas, Florida");

    // A department after a known chain is part of the asked
    // business in any casing: lowercase "walmart pharmacy" searches
    // the pharmacy, not the main store.
    for (const [q, business] of [
      ["When does walmart pharmacy in Muskegon open tomorrow?", "walmart pharmacy"],
      ["When does Walmart Pharmacy in Muskegon open tomorrow?", "walmart pharmacy"],
      ["What are walmart pharmacy hours in Muskegon tomorrow?", "walmart pharmacy"],
      ["When does target optical in Muskegon open tomorrow?", "target optical"],
      ["When does costco tire center in Muskegon open tomorrow?", "costco tire center"],
      ["When does meijer pharmacy in Muskegon open tomorrow?", "meijer pharmacy"],
      ["When does walmart auto center in Muskegon open tomorrow?", "walmart auto center"],
      ["When does walmart in Muskegon open tomorrow?", "walmart"],
    ] as Array<[string, string]>) {
      const turn = search(q);
      expect.soft(turn.business.toLowerCase(), q).toBe(business);
      expect.soft(turn.place, q).toBe("Muskegon");
    }
    const pharmacyTurn = search("When does walmart pharmacy in Muskegon open tomorrow?");
    expect.soft(pharmacyTurn.query.toLowerCase()).toContain("walmart pharmacy");
    const pharmacyOfficial = { title: "Walmart Pharmacy Muskegon, MI", url: "https://www.walmart.com/store/muskegon/pharmacy", description: "Walmart Pharmacy Muskegon, Michigan Tuesday: 9:00 AM - 7:00 PM" };
    const mainStoreAggregator = { title: "Walmart Muskegon Hours", url: "https://www.storeopeninghours.com/walmart-muskegon", description: "Walmart Muskegon, Michigan Tuesday: 6:00 AM - 11:00 PM" };
    const pharmacyOut = formatStoreHoursSearchResult(pharmacyTurn, [mainStoreAggregator, pharmacyOfficial]);
    expect.soft(pharmacyOut).toContain("9:00 AM - 7:00 PM");
    expect.soft(pharmacyOut).toContain("walmart.com");

    // An explicit store sentence after a Geek Squad schedule is
    // store evidence, not department evidence: the store closure
    // verifies for Best Buy and never labels Geek Squad closed.
    const bestBuyWed = search("when does Best Buy in Muskegon open Wednesday?");
    const geekWed = search("when does Geek Squad in Muskegon open Wednesday?");
    const geekTue = search("when does Geek Squad in Muskegon open tomorrow?");
    const closurePage = { title: "Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/store.html", description: "Best Buy Muskegon, Michigan. Geek Squad hours: Tuesday: 11:00 AM - 7:00 PM. The store is closed on Wednesday." };
    expect.soft(formatStoreHoursSearchResult(bestBuyWed, [closurePage])).toContain("is closed on Wednesday");
    expect.soft(formatStoreHoursSearchResult(geekWed, [closurePage])).toContain("couldn't verify");
    expect.soft(formatStoreHoursSearchResult(geekTue, [closurePage])).toContain("11:00 AM - 7:00 PM");
    for (const description of [
      "Best Buy Muskegon, Michigan. Geek Squad hours: Tuesday: 11:00 AM - 7:00 PM. The store will be closed on Wednesday.",
      "Best Buy Muskegon, Michigan. Geek Squad hours: Tuesday: 11:00 AM - 7:00 PM. Store closed Wednesday.",
    ]) {
      const page = { ...closurePage, description };
      expect.soft(formatStoreHoursSearchResult(bestBuyWed, [page]), description).toContain("is closed on Wednesday");
      expect.soft(formatStoreHoursSearchResult(geekWed, [page]), description).toContain("couldn't verify");
    }
    const storeOpenPage = { ...closurePage, description: "Best Buy Muskegon, Michigan. Geek Squad hours: Tuesday: 11:00 AM - 7:00 PM. The store opens Wednesday: 10:00 AM - 9:00 PM." };
    expect.soft(formatStoreHoursSearchResult(bestBuyWed, [storeOpenPage])).toContain("10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekWed, [storeOpenPage])).toContain("couldn't verify");
    // Same on the department's own page: its Tuesday schedule is
    // Geek Squad evidence, the store closure sentence is not.
    const geekPage = { title: "Geek Squad Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/geek-squad.html", description: "Geek Squad Muskegon, Michigan. Geek Squad hours: Tuesday: 11:00 AM - 7:00 PM. The store is closed on Wednesday." };
    expect.soft(formatStoreHoursSearchResult(geekTue, [geekPage])).toContain("11:00 AM - 7:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekWed, [geekPage])).toContain("couldn't verify");

    // Extra words after the region or city are not part of the
    // place: "Muskegon, MI open" is Muskegon, MI, and a trailing
    // weekday is the date, not the city.
    for (const [q, place] of [
      ["When does Best Buy Muskegon, MI open tomorrow?", "Muskegon, MI"],
      ["When does Best Buy Austin, TX open tomorrow?", "Austin, TX"],
      ["What are Best Buy Muskegon, Michigan hours tomorrow?", "Muskegon, Michigan"],
      ["When does Best Buy Muskegon Sunday open?", "Muskegon"],
      ["When does Best Buy in Muskegon Sunday open?", "Muskegon"],
      ["What are Best Buy Muskegon Michigan hours tomorrow?", "Muskegon, Michigan"],
      ["What are Jack in the Box Austin Texas hours tomorrow?", "Austin, Texas"],
    ] as Array<[string, string]>) {
      expect.soft(search(q).place, q).toBe(place);
    }
    const regionTurn = search("When does Best Buy Muskegon, MI open tomorrow?");
    const muskegonOfficial = { title: "Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/store.html", description: "Best Buy Muskegon, Michigan Tuesday: 10:00 AM - 9:00 PM" };
    expect.soft(formatStoreHoursSearchResult(regionTurn, [muskegonOfficial])).toContain("10:00 AM - 9:00 PM");

    // "Hours of/for <business> at <host>" asks about the business
    // after of/for, not the host store after at.
    for (const q of [
      "What are the hours of Geek Squad at Best Buy in Muskegon tomorrow?",
      "What are the hours for Geek Squad at Best Buy in Muskegon tomorrow?",
      "What are store hours for Geek Squad at Best Buy Muskegon tomorrow?",
    ]) {
      const turn = search(q);
      expect.soft(turn.business.toLowerCase(), q).toBe("geek squad");
      expect.soft(turn.place, q).toBe("Muskegon");
    }
    const hoursOfTurn = search("What are the hours of Geek Squad at Best Buy in Muskegon tomorrow?");
    expect.soft(formatStoreHoursSearchResult(hoursOfTurn, [closurePage])).toContain("11:00 AM - 7:00 PM");
    for (const q of [
      "What are the hours of Geek Squad at Best Buy tomorrow?",
      "What are the hours for Geek Squad at Best Buy tomorrow?",
    ]) {
      const turn = resolveStoreHoursTurn(q, [], now, "America/Detroit");
      expect.soft(turn?.kind, q).toBe("clarify");
      expect.soft(turn?.business.toLowerCase(), q).toBe("geek squad");
    }
    expect.soft(search("What are the hours for Best Buy in Muskegon tomorrow?").business.toLowerCase()).toBe("best buy");
  });

  it("review matrix: Holiday city, longer business names, department Store Hours heading, state-named cities, Garden cities", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    const search = (q: string) => {
      const turn = resolveStoreHoursTurn(q, [], now, "America/Detroit");
      if (!turn || turn.kind !== "search") throw new Error(`expected search for ${q}: ${JSON.stringify(turn)}`);
      return turn;
    };

    // A place-capable schedule word after a preposition is the
    // city when a verb/date follows, not a schedule modifier:
    // Holiday and Christmas are real Florida cities. "Holiday
    // Hours" with no branch still clarifies (matrix above).
    for (const [q, place] of [
      ["When does Publix in Holiday open tomorrow?", "Holiday"],
      ["When does Publix in Christmas open tomorrow?", "Christmas"],
      ["when does publix in holiday open tomorrow?", "holiday"],
      ["When does Publix near Holiday open tomorrow?", "Holiday"],
      ["When does Publix in Holiday, Florida open tomorrow?", "Holiday, Florida"],
    ] as Array<[string, string]>) {
      const turn = search(q);
      expect.soft(turn.business.toLowerCase(), q).toBe("publix");
      expect.soft(turn.place, q).toBe(place);
    }
    const holidayTurn = search("When does Publix in Holiday open tomorrow?");
    const holidayOfficial = { title: "Publix Holiday, FL", url: "https://www.publix.com/locations/holiday", description: "Publix Holiday, Florida Tuesday: 7:00 AM - 10:00 PM" };
    expect.soft(formatStoreHoursSearchResult(holidayTurn, [holidayOfficial])).toContain("7:00 AM - 10:00 PM");

    // A known chain that is only the head of a longer business
    // name must not cut the name short, in hours-of, hours-at,
    // and direct phrasing, capitalized or lowercase.
    for (const q of [
      "What are the hours for Apple Federal Credit Union in Fairfax tomorrow?",
      "What are the hours of Apple Federal Credit Union in Fairfax tomorrow?",
      "What are the hours at Apple Federal Credit Union in Fairfax tomorrow?",
      "When does Apple Federal Credit Union in Fairfax open tomorrow?",
      "what are the hours for apple federal credit union in fairfax tomorrow?",
      "when does apple federal credit union in fairfax open tomorrow?",
    ]) {
      const turn = search(q);
      expect.soft(turn.business.toLowerCase(), q).toBe("apple federal credit union");
      expect.soft(turn.place.toLowerCase(), q).toBe("fairfax");
    }
    for (const q of [
      "What are the hours for Subway Sandwiches in Muskegon tomorrow?",
      "when does subway sandwiches in muskegon open tomorrow?",
    ]) {
      expect.soft(search(q).business.toLowerCase(), q).toBe("subway sandwiches");
    }
    // The plain chain still reads plain when nothing longer rides.
    const atPharmacy = search("What are the hours at Walmart Pharmacy in Muskegon tomorrow?");
    expect.soft(atPharmacy.business.toLowerCase()).toBe("walmart pharmacy");
    expect.soft(atPharmacy.place).toBe("Muskegon");
    expect.soft(search("What are the hours for Apple in Muskegon tomorrow?").business.toLowerCase()).toBe("apple");
    expect.soft(search("When does Apple in Muskegon open tomorrow?").business.toLowerCase()).toBe("apple");

    // On the department's own page, a bare "Store Hours:" heading
    // heads the department schedule: Tuesday and the inherited
    // Wednesday both verify for Geek Squad. On the store page the
    // same heading is store evidence and never Geek Squad's.
    const geekTue = search("when does Geek Squad in Muskegon open tomorrow?");
    const geekWed = search("when does Geek Squad in Muskegon open Wednesday?");
    const bestBuyTue = search("when does Best Buy in Muskegon open tomorrow?");
    const bestBuyWed = search("when does Best Buy in Muskegon open Wednesday?");
    const geekHeadingPage = { title: "Geek Squad Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/geek-squad.html", description: "Geek Squad Muskegon, MI. Store Hours: Tuesday: 11:00 AM - 7:00 PM; Wednesday: 11:00 AM - 7:00 PM" };
    expect.soft(formatStoreHoursSearchResult(geekTue, [geekHeadingPage])).toContain("11:00 AM - 7:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekWed, [geekHeadingPage])).toContain("11:00 AM - 7:00 PM");
    expect.soft(formatStoreHoursSearchResult(bestBuyTue, [geekHeadingPage])).toContain("couldn't verify");
    const storeHeadingPage = { title: "Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/store.html", description: "Best Buy Muskegon, Michigan. Store Hours: Tuesday: 10:00 AM - 9:00 PM; Wednesday: 10:00 AM - 9:00 PM" };
    expect.soft(formatStoreHoursSearchResult(bestBuyTue, [storeHeadingPage])).toContain("10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(bestBuyWed, [storeHeadingPage])).toContain("10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekTue, [storeHeadingPage])).toContain("couldn't verify");
    // A Store Hours heading after an explicit Geek Squad schedule
    // on the store page switches back to the store's schedule.
    const bothPage = { title: "Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/store.html", description: "Best Buy Muskegon, Michigan. Geek Squad hours: Tuesday: 11:00 AM - 7:00 PM. Store Hours: Wednesday: 10:00 AM - 9:00 PM" };
    expect.soft(formatStoreHoursSearchResult(geekTue, [bothPage])).toContain("11:00 AM - 7:00 PM");
    expect.soft(formatStoreHoursSearchResult(bestBuyWed, [bothPage])).toContain("10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekWed, [bothPage])).toContain("couldn't verify");

    // A state name completing a city is not a region split:
    // Port Washington and West New York stay whole, and a wrong
    // Port Orchard branch never verifies for Port Washington.
    for (const [q, place] of [
      ["When does Best Buy Port Washington open tomorrow?", "Port Washington"],
      ["When does Best Buy West New York open tomorrow?", "West New York"],
      ["When does Best Buy in Port Washington open tomorrow?", "Port Washington"],
      ["When does Best Buy Muskegon Michigan open tomorrow?", "Muskegon, Michigan"],
      ["When does Best Buy Austin Texas open tomorrow?", "Austin, Texas"],
    ] as Array<[string, string]>) {
      expect.soft(search(q).place, q).toBe(place);
    }
    const portTurn = search("When does Best Buy Port Washington open tomorrow?");
    const portOrchard = { title: "Best Buy Port Orchard, WA", url: "https://stores.bestbuy.com/wa/port-orchard/store.html", description: "Best Buy Port Orchard, Washington Tuesday: 10:00 AM - 9:00 PM" };
    const portWashington = { title: "Best Buy Port Washington, NY", url: "https://stores.bestbuy.com/ny/port-washington/store.html", description: "Best Buy Port Washington, New York Tuesday: 11:00 AM - 8:00 PM" };
    expect.soft(formatStoreHoursSearchResult(portTurn, [portOrchard])).toContain("couldn't verify");
    expect.soft(formatStoreHoursSearchResult(portTurn, [portOrchard, portWashington])).toContain("11:00 AM - 8:00 PM");

    // Garden riding before a geographic suffix is the city, not
    // a department: Garden City and Garden Grove stay places,
    // while a real garden department still attaches.
    for (const [q, business, place] of [
      ["When does Best Buy Garden City open tomorrow?", "best buy", "Garden City"],
      ["When does Home Depot Garden Grove open tomorrow?", "home depot", "Garden Grove"],
      ["What are the hours for Best Buy Garden City tomorrow?", "best buy", "Garden City"],
      ["What are the hours of Home Depot in Garden Grove tomorrow?", "home depot", "Garden Grove"],
      ["When does Best Buy in Garden City open tomorrow?", "best buy", "Garden City"],
      ["When does Walmart Garden in Muskegon open tomorrow?", "walmart garden", "Muskegon"],
      ["When does Walmart Garden Center in Muskegon open tomorrow?", "walmart garden center", "Muskegon"],
    ] as Array<[string, string, string]>) {
      const turn = search(q);
      expect.soft(turn.business.toLowerCase(), q).toBe(business);
      expect.soft(turn.place, q).toBe(place);
    }
    const gardenTurn = search("When does Best Buy Garden City open tomorrow?");
    const gardenOfficial = { title: "Best Buy Garden City, NY", url: "https://stores.bestbuy.com/ny/garden-city/store.html", description: "Best Buy Garden City, New York Tuesday: 10:00 AM - 9:00 PM" };
    const gardenOut = formatStoreHoursSearchResult(gardenTurn, [gardenOfficial]);
    expect.soft(gardenOut).toContain("Best Buy in Garden City");
    expect.soft(gardenOut).toContain("10:00 AM - 9:00 PM");
  });

  it("review matrix: Federal Way, Business Bay, usually, Main Store Hours", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    const search = (q: string, history: Array<{ role: string; content: string }> = []) => {
      const turn = resolveStoreHoursTurn(q, history as never, now, "America/Detroit");
      expect.soft(turn?.kind, q).toBe("search");
      return (turn?.kind === "search" ? turn : { kind: "search", business: "", place: "", dateLabel: "Tuesday, December 29, 2026", query: "", ask: "open", weekday: "Tuesday" }) as Extract<NonNullable<typeof turn>, { kind: "search" }>;
    };

    // Federal Way is a city, not the head of an organization name:
    // the federal-continuation guard that protects "Apple Federal
    // Credit Union" must not swallow it after a host store.
    for (const [q, business, place] of [
      ["When does Best Buy in Federal Way open tomorrow?", "best buy", "Federal Way"],
      ["When does Best Buy Federal Way open tomorrow?", "best buy", "Federal Way"],
      ["When does Geek Squad at Best Buy Federal Way open tomorrow?", "geek squad", "Federal Way"],
      ["When does Geek Squad at Best Buy in Federal Way open tomorrow?", "geek squad", "Federal Way"],
      ["What are the hours at Best Buy Federal Way tomorrow?", "best buy", "Federal Way"],
      ["When does Apple in Federal Way open tomorrow?", "apple", "Federal Way"],
      ["When does Apple Federal Credit Union in Federal Way open tomorrow?", "apple federal credit union", "Federal Way"],
      ["What are the hours at Apple Federal Credit Union in Fairfax tomorrow?", "apple federal credit union", "Fairfax"],
    ] as Array<[string, string, string]>) {
      const turn = search(q);
      expect.soft(turn.business.toLowerCase(), q).toBe(business);
      expect.soft(turn.place, q).toBe(place);
    }
    const federalTurn = search("When does Geek Squad at Best Buy Federal Way open tomorrow?");
    const federalOfficial = { title: "Geek Squad Federal Way, WA", url: "https://stores.bestbuy.com/wa/federal-way/geek-squad.html", description: "Geek Squad Federal Way, Washington Tuesday: 11:00 AM - 7:00 PM" };
    expect.soft(formatStoreHoursSearchResult(federalTurn, [federalOfficial])).toContain("11:00 AM - 7:00 PM");

    // Business Bay is a place, not a schedule modifier: "business"
    // only modifies "hours" when hours actually follows. A bare
    // "Business Hours" ask with no branch still clarifies.
    for (const [q, business, place] of [
      ["When does Best Buy in Business Bay open tomorrow?", "best buy", "Business Bay"],
      ["when does best buy in business bay open tomorrow?", "best buy", "business bay"],
      ["When does Best Buy Business Bay open tomorrow?", "best buy", "Business Bay"],
      ["What are Best Buy Business Bay hours tomorrow?", "best buy", "Business Bay"],
      ["What are the hours for Best Buy in Business Bay tomorrow?", "best buy", "Business Bay"],
      ["When does Best Buy near Business Bay, Dubai open tomorrow?", "best buy", "Business Bay, Dubai"],
    ] as Array<[string, string, string]>) {
      const turn = search(q);
      expect.soft(turn.business.toLowerCase(), q).toBe(business);
      expect.soft(turn.place, q).toBe(place);
    }
    for (const q of [
      "What are Best Buy Business Hours tomorrow?",
      "What are Best Buy business hours tomorrow?",
    ]) {
      const turn = resolveStoreHoursTurn(q, [], now, "America/Detroit");
      expect.soft(turn?.kind, q).toBe("clarify");
      expect.soft(turn?.business.toLowerCase(), q).toBe("best buy");
    }
    const bayTurn = search("When does Best Buy in Business Bay open tomorrow?");
    const bayOfficial = { title: "Best Buy Business Bay, Dubai", url: "https://stores.bestbuy.com/business-bay/store.html", description: "Best Buy Business Bay, Dubai Tuesday: 10:00 AM - 10:00 PM" };
    expect.soft(formatStoreHoursSearchResult(bayTurn, [bayOfficial])).toContain("10:00 AM - 10:00 PM");

    // "usually" (and its kin) is a temporal adverb, never part of
    // the city or the business name, in any position.
    for (const [q, business, place] of [
      ["When does Best Buy in Muskegon usually open tomorrow?", "best buy", "Muskegon"],
      ["When does Best Buy usually open in Muskegon tomorrow?", "best buy", "Muskegon"],
      ["What time does Best Buy in Muskegon usually open?", "best buy", "Muskegon"],
      ["When does Best Buy Muskegon usually open tomorrow?", "best buy", "Muskegon"],
      ["What are Best Buy Muskegon usual hours tomorrow?", "best buy", "Muskegon"],
      ["When does Best Buy in Muskegon typically close tomorrow?", "best buy", "Muskegon"],
      ["When does Geek Squad in Muskegon normally open tomorrow?", "geek squad", "Muskegon"],
      ["What are the hours for Best Buy usually in Muskegon tomorrow?", "best buy", "Muskegon"],
    ] as Array<[string, string, string]>) {
      const turn = search(q);
      expect.soft(turn.business.toLowerCase(), q).toBe(business);
      expect.soft(turn.place, q).toBe(place);
    }
    const usuallyTurn = search("When does Best Buy in Muskegon usually open tomorrow?");
    const muskegonOfficial = { title: "Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/store.html", description: "Best Buy Muskegon, Michigan Tuesday: 10:00 AM - 9:00 PM" };
    expect.soft(formatStoreHoursSearchResult(usuallyTurn, [muskegonOfficial])).toContain("10:00 AM - 9:00 PM");
    // A bare-city reply carrying the adverb still answers.
    const pending = [
      { role: "user", content: "when does Best Buy open tomorrow" },
      { role: "assistant", content: "Which city or branch of Best Buy should I check for Tuesday, December 29, 2026?" },
    ];
    expect.soft(search("Muskegon usually", pending).place).toBe("Muskegon");
    expect.soft(search("Federal Way", pending).place).toBe("Federal Way");
    expect.soft(search("Business Bay", pending).place).toBe("Business Bay");
    expect.soft(search("Best Buy in Business Bay", pending).place).toBe("Business Bay");
    const pendingGeek = [
      { role: "user", content: "when does Geek Squad open tomorrow" },
      { role: "assistant", content: "Which city or branch of Geek Squad should I check for Tuesday, December 29, 2026?" },
    ];
    const federalFragment = search("Geek Squad at Best Buy Federal Way", pendingGeek);
    expect.soft(federalFragment.business.toLowerCase()).toBe("geek squad");
    expect.soft(federalFragment.place).toBe("Federal Way");
    expect.soft(search("when does geek squad at best buy federal way open tomorrow?").place).toBe("federal way");

    // "Main Store Hours" is explicitly the main store's schedule:
    // it never inherits a Geek Squad label, switches back after a
    // department schedule, and is not part of the business name
    // when the user asks for it.
    const bestBuyTue = search("when does Best Buy in Muskegon open tomorrow?");
    const bestBuyWed = search("when does Best Buy in Muskegon open Wednesday?");
    const geekTue = search("when does Geek Squad in Muskegon open tomorrow?");
    const geekWed = search("when does Geek Squad in Muskegon open Wednesday?");
    const mainAfterGeek = { title: "Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/store.html", description: "Best Buy Muskegon, Michigan. Geek Squad hours: Tuesday: 11:00 AM - 7:00 PM. Main Store Hours: Wednesday: 10:00 AM - 9:00 PM" };
    expect.soft(formatStoreHoursSearchResult(geekTue, [mainAfterGeek])).toContain("11:00 AM - 7:00 PM");
    expect.soft(formatStoreHoursSearchResult(bestBuyWed, [mainAfterGeek])).toContain("10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekWed, [mainAfterGeek])).toContain("couldn't verify");
    const mainList = { title: "Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/store.html", description: "Best Buy Muskegon, Michigan. Geek Squad hours: Tuesday: 11:00 AM - 7:00 PM; Wednesday: 11:00 AM - 7:00 PM. Main Store Hours: Tuesday: 10:00 AM - 9:00 PM; Wednesday: 10:00 AM - 9:00 PM" };
    expect.soft(formatStoreHoursSearchResult(bestBuyTue, [mainList])).toContain("10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(bestBuyWed, [mainList])).toContain("10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekTue, [mainList])).toContain("11:00 AM - 7:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekWed, [mainList])).toContain("11:00 AM - 7:00 PM");
    // Run together with no sentence break, the heading still
    // starts the store's own segment.
    const mainRunTogether = { title: "Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/store.html", description: "Best Buy Muskegon, Michigan Geek Squad hours Tuesday: 11:00 AM - 7:00 PM Main Store Hours: Tuesday: 10:00 AM - 9:00 PM" };
    expect.soft(formatStoreHoursSearchResult(bestBuyTue, [mainRunTogether])).toContain("10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekTue, [mainRunTogether])).toContain("11:00 AM - 7:00 PM");
    // As the opening heading it labels the store's list, and a
    // department page carrying only main-store hours verifies
    // neither ask from that page.
    const mainOpening = { title: "Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/store.html", description: "Best Buy Muskegon, Michigan. Main Store Hours: Tuesday: 10:00 AM - 9:00 PM; Wednesday: 10:00 AM - 9:00 PM" };
    expect.soft(formatStoreHoursSearchResult(bestBuyTue, [mainOpening])).toContain("10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(bestBuyWed, [mainOpening])).toContain("10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekTue, [mainOpening])).toContain("couldn't verify");
    const geekPageMainOnly = { title: "Geek Squad Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/geek-squad.html", description: "Geek Squad Muskegon, MI. Main Store Hours: Tuesday: 10:00 AM - 9:00 PM" };
    expect.soft(formatStoreHoursSearchResult(geekTue, [geekPageMainOnly])).toContain("couldn't verify");
    expect.soft(formatStoreHoursSearchResult(bestBuyTue, [geekPageMainOnly])).toContain("couldn't verify");
    for (const q of [
      "What are Best Buy Main Store Hours in Muskegon tomorrow?",
      "What are the main store hours for Best Buy in Muskegon tomorrow?",
    ]) {
      const turn = search(q);
      expect.soft(turn.business.toLowerCase(), q).toBe("best buy");
      expect.soft(turn.place, q).toBe("Muskegon");
    }
    const mainAsk = resolveStoreHoursTurn("What are Best Buy Main Store Hours tomorrow?", [], now, "America/Detroit");
    expect.soft(mainAsk?.kind).toBe("clarify");
    expect.soft(mainAsk?.business.toLowerCase()).toBe("best buy");
  });

  it("review matrix: Geek Squad Store Hours heading splitter", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    const search = (q: string) => {
      const turn = resolveStoreHoursTurn(q, [], now, "America/Detroit");
      expect.soft(turn?.kind, q).toBe("search");
      return (turn?.kind === "search" ? turn : { kind: "search", business: "", place: "", dateLabel: "Tuesday, December 29, 2026", query: "", ask: "open", weekday: "Tuesday" }) as Extract<NonNullable<typeof turn>, { kind: "search" }>;
    };
    const geekTue = search("when does Geek Squad in Muskegon open tomorrow?");
    const geekWed = search("when does Geek Squad in Muskegon open Wednesday?");
    const bestBuyTue = search("when does Best Buy in Muskegon open tomorrow?");
    const bestBuyWed = search("when does Best Buy in Muskegon open Wednesday?");
    const storePage = (description: string) => ({ title: "Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/store.html", description });

    // A "Geek Squad Store Hours:" heading heads the department
    // schedule. The segment splitter must not cut between
    // "Squad" and "Store", orphaning the department label and
    // leaving a bare "Store Hours:" list that reads as the
    // store's. Wednesday inherits the department label.
    for (const heading of [
      "Geek Squad Store Hours:",
      "geek squad store hours:",
      "Geek Squad department store hours:",
      "Geek Squad's Store Hours:",
      "Geek Squad Store Hour:",
    ]) {
      const page = storePage(`Best Buy Muskegon, Michigan. ${heading} Tuesday: 11:00 AM - 7:00 PM; Wednesday: 11:00 AM - 7:00 PM`);
      expect.soft(formatStoreHoursSearchResult(geekTue, [page]), heading).toContain("11:00 AM - 7:00 PM");
      expect.soft(formatStoreHoursSearchResult(geekWed, [page]), heading).toContain("11:00 AM - 7:00 PM");
      expect.soft(formatStoreHoursSearchResult(bestBuyTue, [page]), heading).toContain("couldn't verify");
      expect.soft(formatStoreHoursSearchResult(bestBuyWed, [page]), heading).toContain("couldn't verify");
    }

    // Both schedules on one page, run together with no sentence
    // break in either order: each heading starts its own segment
    // and each ask reads only its own list.
    for (const description of [
      "Best Buy Muskegon, Michigan Store Hours: Tuesday: 10:00 AM - 9:00 PM Geek Squad Store Hours: Tuesday: 11:00 AM - 7:00 PM",
      "Best Buy Muskegon, Michigan Geek Squad Store Hours: Tuesday: 11:00 AM - 7:00 PM Store Hours: Tuesday: 10:00 AM - 9:00 PM",
      "Best Buy Muskegon, Michigan Geek Squad Store Hours: Tuesday: 11:00 AM - 7:00 PM Best Buy Store Hours: Tuesday: 10:00 AM - 9:00 PM",
      "Best Buy Muskegon, Michigan Best Buy Store Hours: Tuesday: 10:00 AM - 9:00 PM Geek Squad Store Hours: Tuesday: 11:00 AM - 7:00 PM",
      "Best Buy Muskegon, Michigan. Store Hours: Tuesday: 10:00 AM - 9:00 PM, Geek Squad Store Hours: Tuesday: 11:00 AM - 7:00 PM",
      "Best Buy Muskegon, Michigan. Geek Squad Store Hours: Tuesday: 11:00 AM - 7:00 PM | Store Hours: Tuesday: 10:00 AM - 9:00 PM",
      "Best Buy Muskegon, Michigan Geek Squad Store Hours Tuesday: 11:00 AM - 7:00 PM Store Hours Tuesday: 10:00 AM - 9:00 PM",
      "Best Buy Muskegon, Michigan Store Hours Tuesday: 10:00 AM - 9:00 PM Geek Squad Store Hours Tuesday: 11:00 AM - 7:00 PM",
    ]) {
      const page = storePage(description);
      expect.soft(formatStoreHoursSearchResult(geekTue, [page]), description).toContain("11:00 AM - 7:00 PM");
      expect.soft(formatStoreHoursSearchResult(bestBuyTue, [page]), description).toContain("10:00 AM - 9:00 PM");
    }

    // Semicolon lists under each heading keep their own label
    // through Wednesday when both headings ride one page.
    const bothLists = storePage("Best Buy Muskegon, Michigan. Geek Squad Store Hours: Tuesday: 11:00 AM - 7:00 PM; Wednesday: 11:00 AM - 7:00 PM. Store Hours: Tuesday: 10:00 AM - 9:00 PM; Wednesday: 10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekWed, [bothLists])).toContain("11:00 AM - 7:00 PM");
    expect.soft(formatStoreHoursSearchResult(bestBuyWed, [bothLists])).toContain("10:00 AM - 9:00 PM");

    // On the department's own page the heading is department
    // evidence and never verifies the store.
    const geekPage = { title: "Geek Squad Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/geek-squad.html", description: "Geek Squad Muskegon, MI. Geek Squad Store Hours: Tuesday: 11:00 AM - 7:00 PM; Wednesday: 11:00 AM - 7:00 PM" };
    expect.soft(formatStoreHoursSearchResult(geekTue, [geekPage])).toContain("11:00 AM - 7:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekWed, [geekPage])).toContain("11:00 AM - 7:00 PM");
    expect.soft(formatStoreHoursSearchResult(bestBuyTue, [geekPage])).toContain("couldn't verify");

    // The services trap stays store evidence: mentioning Geek
    // Squad services during store hours is not a department
    // schedule, heading or not.
    const servicesPage = storePage("Best Buy Muskegon, Michigan. Geek Squad services available during store hours. Tuesday: 10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(bestBuyTue, [servicesPage])).toContain("10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekTue, [servicesPage])).toContain("couldn't verify");
  });

  it("review matrix: Geek Squad page Best Buy city store hours segment whole", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    const search = (q: string) => {
      const turn = resolveStoreHoursTurn(q, [], now, "America/Detroit");
      expect.soft(turn?.kind, q).toBe("search");
      return (turn?.kind === "search" ? turn : { kind: "search", business: "", place: "", dateLabel: "Tuesday, December 29, 2026", query: "", ask: "open", weekday: "Tuesday" }) as Extract<NonNullable<typeof turn>, { kind: "search" }>;
    };
    const geekTue = search("when does Geek Squad in Muskegon open tomorrow?");
    const geekWed = search("when does Geek Squad in Muskegon open Wednesday?");
    const bestBuyTue = search("when does Best Buy in Muskegon open tomorrow?");
    const bestBuyWed = search("when does Best Buy in Muskegon open Wednesday?");
    const geekPage = (description: string) => ({ title: "Geek Squad Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/geek-squad.html", description });
    const storePage = (description: string) => ({ title: "Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/store.html", description });

    // On the department page, a store schedule headed by the
    // host store and city is the STORE's segment whole: the
    // splitter must not cut before "Store Hours" and orphan the
    // Best Buy label, or the bare list reads as the department's
    // own schedule. It verifies neither ask from that page.
    for (const description of [
      "Geek Squad Muskegon, MI. Best Buy Muskegon Store Hours: Tuesday: 10:00 AM - 9:00 PM",
      "Geek Squad Muskegon, MI. Best Buy Muskegon, Michigan Store Hours: Tuesday: 10:00 AM - 9:00 PM",
      "Geek Squad Muskegon, MI. Best Buy Muskegon, MI Store Hours: Tuesday: 10:00 AM - 9:00 PM",
      "Geek Squad Muskegon, MI. best buy muskegon store hours: Tuesday: 10:00 AM - 9:00 PM",
      "Geek Squad Muskegon, MI. Best Buy in Muskegon Store Hours: Tuesday: 10:00 AM - 9:00 PM",
      "Geek Squad Muskegon, MI. Best Buy Muskegon Store Hours Tuesday: 10:00 AM - 9:00 PM",
      "Geek Squad Muskegon, MI Best Buy Muskegon, Michigan Store Hours: Tuesday: 10:00 AM - 9:00 PM",
      "Geek Squad Muskegon, MI. Best Buy Muskegon, Michigan. Store Hours: Tuesday: 10:00 AM - 9:00 PM",
      "Geek Squad Muskegon, MI. Best Buy Federal Way, Washington Store Hours: Tuesday: 10:00 AM - 9:00 PM",
    ]) {
      const page = geekPage(description);
      expect.soft(formatStoreHoursSearchResult(geekTue, [page]), description).toContain("couldn't verify");
      expect.soft(formatStoreHoursSearchResult(bestBuyTue, [page]), description).toContain("couldn't verify");
    }

    // Wednesday inherits the store label through the semicolon
    // list, never the department's.
    const geekPageStoreList = geekPage("Geek Squad Muskegon, MI. Best Buy Muskegon, Michigan Store Hours: Tuesday: 10:00 AM - 9:00 PM; Wednesday: 10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekTue, [geekPageStoreList])).toContain("couldn't verify");
    expect.soft(formatStoreHoursSearchResult(geekWed, [geekPageStoreList])).toContain("couldn't verify");
    expect.soft(formatStoreHoursSearchResult(bestBuyWed, [geekPageStoreList])).toContain("couldn't verify");

    // Both schedules on the department page in either order:
    // Geek Squad reads only its own list.
    for (const description of [
      "Geek Squad Muskegon, MI. Best Buy Muskegon, Michigan Store Hours: Tuesday: 10:00 AM - 9:00 PM Geek Squad Store Hours: Tuesday: 11:00 AM - 7:00 PM",
      "Geek Squad Muskegon, MI. Geek Squad Store Hours: Tuesday: 11:00 AM - 7:00 PM Best Buy Muskegon, Michigan Store Hours: Tuesday: 10:00 AM - 9:00 PM",
      "Geek Squad Muskegon, MI. Best Buy Muskegon Store Hours: Tuesday: 10:00 AM - 9:00 PM; Wednesday: 10:00 AM - 9:00 PM. Geek Squad Store Hours: Tuesday: 11:00 AM - 7:00 PM; Wednesday: 11:00 AM - 7:00 PM",
      "Geek Squad Muskegon, MI Best Buy Muskegon, Michigan Store Hours: Tuesday: 10:00 AM - 9:00 PM Geek Squad Muskegon Store Hours: Tuesday: 11:00 AM - 7:00 PM",
    ]) {
      const page = geekPage(description);
      expect.soft(formatStoreHoursSearchResult(geekTue, [page]), description).toContain("11:00 AM - 7:00 PM");
      expect.soft(formatStoreHoursSearchResult(bestBuyTue, [page]), description).toContain("couldn't verify");
    }
    const geekPageBothLists = geekPage("Geek Squad Muskegon, MI. Best Buy Muskegon Store Hours: Tuesday: 10:00 AM - 9:00 PM; Wednesday: 10:00 AM - 9:00 PM. Geek Squad Store Hours: Tuesday: 11:00 AM - 7:00 PM; Wednesday: 11:00 AM - 7:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekWed, [geekPageBothLists])).toContain("11:00 AM - 7:00 PM");

    // The same whole segment on the store page is store
    // evidence, and a department list riding after it still
    // answers only the Geek Squad ask.
    const storeCityHeading = storePage("Best Buy Muskegon, Michigan Store Hours: Tuesday: 10:00 AM - 9:00 PM; Wednesday: 10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(bestBuyTue, [storeCityHeading])).toContain("10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(bestBuyWed, [storeCityHeading])).toContain("10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekTue, [storeCityHeading])).toContain("couldn't verify");
    const storeBoth = storePage("Best Buy Muskegon, Michigan Store Hours: Tuesday: 10:00 AM - 9:00 PM Geek Squad Store Hours: Tuesday: 11:00 AM - 7:00 PM");
    expect.soft(formatStoreHoursSearchResult(bestBuyTue, [storeBoth])).toContain("10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekTue, [storeBoth])).toContain("11:00 AM - 7:00 PM");

    // A bare "Store Hours:" heading with no owner-and-city
    // segment before it still heads the page owner's own list.
    const geekBareHeading = geekPage("Geek Squad Muskegon, MI. Store Hours: Tuesday: 11:00 AM - 7:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekTue, [geekBareHeading])).toContain("11:00 AM - 7:00 PM");
    expect.soft(formatStoreHoursSearchResult(bestBuyTue, [geekBareHeading])).toContain("couldn't verify");
    const storeBareHeading = storePage("Best Buy Muskegon, MI. Store Hours: Tuesday: 10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(bestBuyTue, [storeBareHeading])).toContain("10:00 AM - 9:00 PM");
    expect.soft(formatStoreHoursSearchResult(geekTue, [storeBareHeading])).toContain("couldn't verify");
  });

  it("live Muskegon official page text variants verify despite Geek Squad disclaimer", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    const history = [
      { role: "user" as const, content: "when does Best Buy open tomorrow" },
      { role: "assistant" as const, content: "Which city or branch of Best Buy should I check for Tuesday, December 29, 2026? Hours vary by location, so I won't guess from another store." },
    ];
    const turn = resolveStoreHoursTurn("Muskegon", history, now, "America/Detroit");
    if (!turn || turn.kind !== "search") throw new Error("expected search");
    const title = "Best Buy in Muskegon, MI - 5425 Harvey St - Electronics, Appliances & More";
    const url = "https://stores.bestbuy.com/mi/muskegon/5425-harvey-st-480.html";
    const disclaimer = "Geek Squad hours may vary from Store hours. Schedule an appointment to ensure Agent availability";
    const variants = [
      // Real official page order: disclaimer first, compact schema
      // after the address sentence.
      `${disclaimer} Best Buy, 5425 Harvey St, Muskegon, MI 49444. Hours: Mo,Tu,We,Sa 10:00-21:00, Th 10:00-19:00, Fr,Su 10:00-20:00`,
      // Disclaimer run into the dated Store Hours list with no
      // sentence break, as search snippets flatten the page.
      `${disclaimer} Best Buy Muskegon 5425 Harvey St Muskegon, MI 49444 Store Hours Curbside Hours MondayDec. 288:00 AM - 10:00 PMTuesdayDec. 2910:00 AM - 9:00 PMWednesdayDec. 3010:00 AM - 9:00 PM ${disclaimer}`,
      // Disclaimer after the schedule must not relabel it either.
      `Best Buy Muskegon, MI 49444. Hours: Mo,Tu,We,Sa 10:00-21:00, Th 10:00-19:00, Fr,Su 10:00-20:00. ${disclaimer}`,
      // Generic weekday list behind the disclaimer.
      `${disclaimer} Best Buy Muskegon, MI Tuesday: 10:00 AM - 9:00 PM`,
    ];
    for (const description of variants) {
      const out = formatStoreHoursSearchResult(turn, [{ title, url, description }]);
      expect.soft(out, description).toContain("10:00 AM - 9:00 PM");
      expect.soft(out, description).not.toContain("couldn't verify");
    }
    // Flattened snippet shapes of the same official page:
    // registered-mark disclaimer, ellipsis joins, newline joins,
    // and both schedules riding with the disclaimer.
    const moreVariants = [
      `Geek Squad\u00ae hours may vary from store hours Best Buy Muskegon, MI Store Hours MondayDec. 288:00 AM - 10:00 PMTuesdayDec. 2910:00 AM - 9:00 PM`,
      `Best Buy Muskegon, MI \u2026 ${disclaimer} \u2026 Hours: Mo,Tu,We,Sa 10:00-21:00, Th 10:00-19:00, Fr,Su 10:00-20:00`,
      `Best Buy Muskegon, MI\n${disclaimer}\nStore Hours\nMondayDec. 288:00 AM - 10:00 PMTuesdayDec. 2910:00 AM - 9:00 PM`,
      `${disclaimer} Best Buy Muskegon, MI Store Hours: Tuesday: 10:00 AM - 9:00 PM Geek Squad Store Hours: Tuesday: 11:00 AM - 7:00 PM`,
    ];
    for (const description of moreVariants) {
      const out = formatStoreHoursSearchResult(turn, [{ title, url, description }]);
      expect.soft(out, description).toContain("10:00 AM - 9:00 PM");
      expect.soft(out, description).not.toContain("couldn't verify");
    }
    // Conflicting official crawls: the exact dated entry outranks
    // stale compact holiday hours from another official result.
    const conflict = formatStoreHoursSearchResult(turn, [
      { title, url, description: "Best Buy, 5425 Harvey St, Muskegon, MI 49444. Hours: Mo,Tu,We,Su 08:00-22:00, Th 08:00-19:00, Fr 00:00-00:00, Sa 09:00-22:00" },
      { title, url, description: variants[1] },
      { title: "Best Buy - Muskegon, MI - Hours", url: "https://www.storeopeninghours.com/best-buy-muskegon-mi", description: "Best Buy Muskegon, MI Tuesday: 11:00 AM - 7:00 PM" },
    ]);
    expect(conflict).toContain("10:00 AM - 9:00 PM");
    expect(conflict).not.toContain("storeopeninghours");
    // The disclaimer alone carries no schedule and verifies nothing,
    // and a Geek Squad ask still cannot read the store schedule.
    expect(formatStoreHoursSearchResult(turn, [{ title, url, description: `Best Buy Muskegon, MI. ${disclaimer}` }])).toContain("couldn't verify");
    const geekTurn = resolveStoreHoursTurn("when does Geek Squad in Muskegon open tomorrow?", [], now, "America/Detroit");
    if (!geekTurn || geekTurn.kind !== "search") throw new Error("expected search");
    expect(formatStoreHoursSearchResult(geekTurn, [{ title, url, description: variants[0] }])).toContain("couldn't verify");
  });

  it("bounded candidate matrix: businesses, locations, unavailable evidence", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    const ask = (q: string) => {
      const turn = resolveStoreHoursTurn(q, [], now, "America/Detroit");
      if (!turn || turn.kind !== "search") throw new Error(`expected search: ${q}`);
      return turn;
    };
    const cases: Array<[string, Array<{title:string;url:string;description:string}>, string]> = [
      ["when does Target in Grand Rapids open tomorrow?",
        [{ title: "Target Grand Rapids, MI", url: "https://www.target.com/store-locator/find-stores", description: "Target Grand Rapids, Michigan Tuesday: 8:00 AM - 10:00 PM" }],
        "8:00 AM - 10:00 PM"],
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        [{ title: "Walmart Pharmacy Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi/pharmacy", description: "Walmart Pharmacy Muskegon, Michigan Tuesday: 9:00 AM - 7:00 PM" },
         { title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi", description: "Walmart Muskegon, Michigan Tuesday: 6:00 AM - 11:00 PM" }],
        "9:00 AM - 7:00 PM"],
      ["when does Trader Joe's in Ann Arbor open tomorrow?",
        [{ title: "Trader Joe's Ann Arbor hours", url: "https://www.storeopeninghours.com/trader-joes-ann-arbor", description: "Trader Joe's Ann Arbor, Michigan Tuesday: 8:00 AM - 8:00 PM" },
         { title: "Trader Joe's Ann Arbor, MI", url: "https://locations.traderjoes.com/mi/ann-arbor/", description: "Trader Joe's Ann Arbor, Michigan Tuesday: 9:00 AM - 9:00 PM" }],
        "9:00 AM - 9:00 PM"],
      ["when does Costco in Lake in the Hills, Illinois open tomorrow?",
        [{ title: "Costco Lake in the Hills, IL", url: "https://www.costco.com/warehouse-locations/lake-in-the-hills-il-1047.html", description: "Costco Lake in the Hills, Illinois Tuesday: 10:00 AM - 8:30 PM" },
         { title: "Costco Lake Zurich, IL", url: "https://www.costco.com/warehouse-locations/lake-zurich-il-371.html", description: "Costco Lake Zurich, Illinois Tuesday: 9:00 AM - 8:30 PM" }],
        "10:00 AM - 8:30 PM"],
      // Unavailable evidence stays unavailable: no guessing.
      ["when does Best Buy in Muskegon open tomorrow?",
        [{ title: "Best Buy in Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/5425-harvey-st-480.html", description: "Best Buy Muskegon, MI. Shop TVs, computers, appliances and more. Geek Squad hours may vary from Store hours." }],
        "couldn't verify"],
      ["when does Best Buy in Muskegon open tomorrow?",
        [{ title: "Best Buy in Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/5425-harvey-st-480.html", description: "Best Buy Muskegon Store Hours MondayDec. 218:00 AM - 10:00 PMTuesdayDec. 228:00 AM - 10:00 PM" }],
        "couldn't verify"],
      ["when does Best Buy in Muskegon open tomorrow?",
        [{ title: "Best Buy in Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/5425-harvey-st-480.html", description: "Best Buy Muskegon, MI Hours: Mo,Tu,We 10:00-21:00" },
         { title: "Best Buy in Muskegon, MI", url: "https://www.bestbuy.com/store-details/00160/muskegon-mi", description: "Best Buy Muskegon, MI Hours: Mo,Tu,We 08:00-22:00" }],
        "couldn't verify"],
      ["when does Best Buy in Muskegon open tomorrow?",
        [{ title: "Best Buy in Grand Rapids, MI", url: "https://stores.bestbuy.com/mi/grand-rapids/store.html", description: "Best Buy Grand Rapids, Michigan Tuesday: 10:00 AM - 9:00 PM" }],
        "couldn't verify"],
    ];
    for (const [q, results, expected] of cases) {
      expect.soft(formatStoreHoursSearchResult(ask(q), results), q).toContain(expected);
    }
  });

  it("audit matrix: disclaimer variants, departments, holiday, store-specific", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    const ask = (q: string) => { const t = resolveStoreHoursTurn(q, [], now, "America/Detroit"); if (!t || t.kind !== "search") throw new Error(q); return t; };
    const bb = { title: "Best Buy in Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/5425-harvey-st-480.html" };
    const dated = "Store Hours MondayDec. 288:00 AM - 10:00 PMTuesdayDec. 2910:00 AM - 9:00 PM";
    const cases: Array<[string, {title:string;url:string;description:string}, string]> = [
      ["when does Best Buy in Muskegon open tomorrow?", { ...bb, description: `Geek Squad hours differ from store hours Best Buy Muskegon, MI ${dated}` }, "10:00 AM - 9:00 PM"],
      ["when does Best Buy in Muskegon open tomorrow?", { ...bb, description: `Geek Squad hours may differ from the store's hours Best Buy Muskegon, MI ${dated}` }, "10:00 AM - 9:00 PM"],
      ["when does Best Buy in Muskegon open tomorrow?", { ...bb, description: `Geek Squad hours vary by location Best Buy Muskegon, MI ${dated}` }, "10:00 AM - 9:00 PM"],
      ["when does Walmart in Muskegon open tomorrow?", { title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi", description: "Pharmacy hours may vary from store hours Walmart Muskegon, Michigan Tuesday: 6:00 AM - 11:00 PM" }, "6:00 AM - 11:00 PM"],
      ["when does Walmart pharmacy in Muskegon open tomorrow?", { title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi", description: "Pharmacy hours may vary from store hours Walmart Muskegon, Michigan Tuesday: 6:00 AM - 11:00 PM" }, "couldn't verify"],
      ["when does Geek Squad in Muskegon open tomorrow?", { ...bb, description: "Geek Squad hours may vary from Store hours Best Buy Muskegon, MI Store Hours: Tuesday: 10:00 AM - 9:00 PM Geek Squad Store Hours: Tuesday: 11:00 AM - 7:00 PM" }, "11:00 AM - 7:00 PM"],
      ["when does Best Buy in Muskegon open tomorrow?", { ...bb, description: "Best Buy Muskegon, MI Holiday Hours TuesdayDec. 298:00 AM - 10:00 PM Store Hours Tuesday: 10:00 AM - 9:00 PM" }, "8:00 AM - 10:00 PM"],
      ["when does Best Buy in Muskegon open tomorrow?", { title: "Best Buy in Grand Rapids, MI", url: "https://stores.bestbuy.com/mi/grand-rapids/store.html", description: `Geek Squad hours may vary from Store hours Best Buy Grand Rapids, Michigan ${dated}` }, "couldn't verify"],
    ];
    for (const [q, r, expected] of cases) expect.soft(formatStoreHoursSearchResult(ask(q), [r]), q).toContain(expected);
  });

  it("review matrix: department word inside a business name is not a department ask", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    const ask = (q: string) => { const t = resolveStoreHoursTurn(q, [], now, "America/Detroit"); if (!t || t.kind !== "search") throw new Error(q); return t; };
    const cases: Array<[string, {title:string;url:string;description:string}, string]> = [
      // "Auto" is part of the store's name, not a department inside
      // another store: the store's own opening schedule verifies.
      ["when does NAPA Auto Parts in Muskegon open tomorrow?",
        { title: "NAPA Auto Parts in Muskegon, MI", url: "https://www.napaonline.com/en/mi/muskegon/store/123", description: "NAPA Auto Parts Muskegon, Michigan. The store opens Tuesday at 7:30 AM and closes at 6:00 PM." },
        "7:30 AM"],
      ["when does NAPA Auto Parts in Muskegon open tomorrow?",
        { title: "NAPA Muskegon, MI", url: "https://www.napaonline.com/en/mi/muskegon/store/123", description: "NAPA Auto Parts Muskegon, Michigan. Main Store Hours: Tuesday: 7:30 AM - 6:00 PM" },
        "7:30 AM - 6:00 PM"],
      ["when does Advance Auto Parts in Muskegon open tomorrow?",
        { title: "Advance Auto Parts Muskegon, MI", url: "https://stores.advanceautoparts.com/mi/muskegon/123", description: "Advance Auto Parts Muskegon, Michigan. Store Hours: Tuesday: 7:30 AM - 9:00 PM" },
        "7:30 AM - 9:00 PM"],
      ["when does O'Reilly Auto Parts in Muskegon open tomorrow?",
        { title: "O'Reilly Auto Parts Muskegon, MI", url: "https://locations.oreillyauto.com/mi/muskegon/123", description: "O'Reilly Auto Parts Muskegon, Michigan. The store is open Tuesday: 7:30 AM - 10:00 PM" },
        "7:30 AM - 10:00 PM"],
      // A trailing department word is still a department ask: the
      // main store's schedule alone never verifies it, its own does.
      ["when does Walmart auto center in Muskegon open tomorrow?",
        { title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi", description: "Walmart Muskegon, Michigan Tuesday: 6:00 AM - 11:00 PM" },
        "couldn't verify"],
      ["when does Walmart auto center in Muskegon open tomorrow?",
        { title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi", description: "Walmart Muskegon, Michigan Store Hours: Tuesday: 6:00 AM - 11:00 PM Auto Center Hours: Tuesday: 7:00 AM - 7:00 PM" },
        "7:00 AM - 7:00 PM"],
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        { title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi", description: "Walmart Muskegon, Michigan Pharmacy Hours: Tuesday: 9:00 AM - 7:00 PM Store Hours: Tuesday: 6:00 AM - 11:00 PM" },
        "9:00 AM - 7:00 PM"],
    ];
    for (const [q, r, expected] of cases) expect.soft(formatStoreHoursSearchResult(ask(q), [r]), q).toContain(expected);
  });

  it("review matrix: Walmart auto care center is a department ask", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    const ask = (q: string) => { const t = resolveStoreHoursTurn(q, [], now, "America/Detroit"); if (!t || t.kind !== "search") throw new Error(q); return t; };
    const wm = { title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi" };
    const cases: Array<[string, {title:string;url:string;description:string}, string]> = [
      // The main store's schedule alone never verifies the
      // auto care center, in any casing or phrasing.
      ["when does Walmart auto care center in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Tuesday: 6:00 AM - 11:00 PM" },
        "couldn't verify"],
      ["when does walmart auto care center in muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Store Hours: Tuesday: 6:00 AM - 11:00 PM" },
        "couldn't verify"],
      ["what are the hours for Walmart auto care center in Muskegon tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Store Hours: Tuesday: 6:00 AM - 11:00 PM" },
        "couldn't verify"],
      // Its own schedule beside the store's verifies, whichever
      // heading the snippet uses for the department.
      ["when does Walmart auto care center in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Store Hours: Tuesday: 6:00 AM - 11:00 PM Auto Care Center Hours: Tuesday: 7:00 AM - 7:00 PM" },
        "7:00 AM - 7:00 PM"],
      ["when does Walmart auto care center in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Auto Center Hours: Tuesday: 7:00 AM - 7:00 PM Store Hours: Tuesday: 6:00 AM - 11:00 PM" },
        "7:00 AM - 7:00 PM"],
      // The department's own page verifies from its schedule.
      ["when does Walmart auto care center in Muskegon open tomorrow?",
        { title: "Walmart Auto Care Center in Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi/auto-care-center", description: "Walmart Auto Care Center Muskegon, Michigan Tuesday: 7:00 AM - 7:00 PM" },
        "7:00 AM - 7:00 PM"],
      // The disclaimer alone is not department evidence, and it
      // does not poison the main store's own schedule.
      ["when does Walmart auto care center in Muskegon open tomorrow?",
        { ...wm, description: "Auto Care Center hours may vary from store hours Walmart Muskegon, Michigan Tuesday: 6:00 AM - 11:00 PM" },
        "couldn't verify"],
      ["when does Walmart in Muskegon open tomorrow?",
        { ...wm, description: "Auto Care Center hours may vary from store hours Walmart Muskegon, Michigan Tuesday: 6:00 AM - 11:00 PM" },
        "6:00 AM - 11:00 PM"],
    ];
    for (const [q, r, expected] of cases) expect.soft(formatStoreHoursSearchResult(ask(q), [r]), q).toContain(expected);
    // The extracted business keeps the whole department name.
    expect.soft(ask("when does Walmart auto care center in Muskegon open tomorrow?").business.toLowerCase()).toContain("auto care center");
  });

  it("review matrix: department URL slug identifies the department page", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    const ask = (q: string) => { const t = resolveStoreHoursTurn(q, [], now, "America/Detroit"); if (!t || t.kind !== "search") throw new Error(q); return t; };
    const cases: Array<[string, {title:string;url:string;description:string}, string]> = [
      // Generic title: only the URL slug names the department.
      // Its unlabeled schedule is the department's and verifies
      // the department ask.
      ["when does Walmart auto care center in Muskegon open tomorrow?",
        { title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi/auto-care-center", description: "Walmart Muskegon, Michigan Tuesday: 7:00 AM - 7:00 PM" },
        "7:00 AM - 7:00 PM"],
      ["when does Walmart auto center in Muskegon open tomorrow?",
        { title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi/auto_center", description: "Walmart Muskegon, Michigan Tuesday: 7:00 AM - 7:00 PM" },
        "7:00 AM - 7:00 PM"],
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        { title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi/pharmacy", description: "Walmart Muskegon, Michigan Tuesday: 9:00 AM - 7:00 PM" },
        "9:00 AM - 7:00 PM"],
      ["when does Walmart vision center in Muskegon open tomorrow?",
        { title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi/vision-center", description: "Walmart Muskegon, Michigan Tuesday: 9:00 AM - 8:00 PM" },
        "9:00 AM - 8:00 PM"],
      // The same department page never verifies the main store:
      // its unlabeled schedule belongs to the department.
      ["when does Walmart in Muskegon open tomorrow?",
        { title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi/auto-care-center", description: "Walmart Muskegon, Michigan Tuesday: 7:00 AM - 7:00 PM" },
        "couldn't verify"],
      ["when does Walmart in Muskegon open tomorrow?",
        { title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi/pharmacy", description: "Walmart Muskegon, Michigan Tuesday: 9:00 AM - 7:00 PM" },
        "couldn't verify"],
      // An explicit main-store schedule riding on the department
      // page is still genuine store evidence.
      ["when does Walmart in Muskegon open tomorrow?",
        { title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi/auto-care-center", description: "Walmart Muskegon, Michigan Main Store Hours: Tuesday: 6:00 AM - 11:00 PM Auto Care Center Hours: Tuesday: 7:00 AM - 7:00 PM" },
        "6:00 AM - 11:00 PM"],
      // A different department's page does not verify this ask.
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        { title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi/auto-care-center", description: "Walmart Muskegon, Michigan Tuesday: 7:00 AM - 7:00 PM" },
        "couldn't verify"],
    ];
    for (const [q, r, expected] of cases) expect.soft(formatStoreHoursSearchResult(ask(q), [r]), q).toContain(expected);
  });

  it("review matrix: Garden Grove city and brand department traps", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    const ask = (q: string) => { const t = resolveStoreHoursTurn(q, [], now, "America/Detroit"); if (!t || t.kind !== "search") throw new Error(q); return t; };
    const cases: Array<[string, {title:string;url:string;description:string}, string]> = [
      // Garden Grove is the city, never a garden department.
      ["when does Best Buy in Garden Grove open tomorrow?",
        { title: "Best Buy Garden Grove, CA", url: "https://stores.bestbuy.com/ca/garden-grove/123.html", description: "Best Buy Garden Grove, California. Store Hours: Tuesday: 10:00 AM - 9:00 PM" },
        "10:00 AM - 9:00 PM"],
      ["Best Buy Garden Grove hours tomorrow",
        { title: "Best Buy Garden Grove, CA", url: "https://stores.bestbuy.com/ca/garden-grove/123.html", description: "Best Buy Garden Grove, California Tuesday: 10:00 AM - 9:00 PM" },
        "10:00 AM - 9:00 PM"],
      ["when does Walmart in Garden Grove open tomorrow?",
        { title: "Walmart Garden Grove, CA", url: "https://www.walmart.com/store/123-garden-grove-ca", description: "Walmart Garden Grove, California Store Hours: Tuesday: 6:00 AM - 11:00 PM Garden Center Hours: Tuesday: 7:00 AM - 8:00 PM" },
        "6:00 AM - 11:00 PM"],
      // Department words inside brand names are the store itself.
      ["when does Discount Tire in Muskegon open tomorrow?",
        { title: "Discount Tire Muskegon, MI", url: "https://www.discounttire.com/store/mi/muskegon/s/123", description: "Discount Tire Muskegon, Michigan. Store Hours: Tuesday: 8:00 AM - 6:00 PM" },
        "8:00 AM - 6:00 PM"],
      ["when does Olive Garden in Muskegon open tomorrow?",
        { title: "Olive Garden Muskegon, MI", url: "https://www.olivegarden.com/locations/mi/muskegon/123", description: "Olive Garden Muskegon, Michigan Tuesday: 11:00 AM - 10:00 PM" },
        "11:00 AM - 10:00 PM"],
      ["when does CVS Pharmacy in Muskegon open tomorrow?",
        { title: "CVS Pharmacy Muskegon, MI", url: "https://www.cvs.com/store-locator/muskegon-mi", description: "CVS Pharmacy Muskegon, Michigan Store Hours: Tuesday: 8:00 AM - 10:00 PM Pharmacy Hours: Tuesday: 9:00 AM - 7:00 PM" },
        "8:00 AM - 10:00 PM"],
      // Genuine departments still read only their own schedule.
      ["when does Walmart garden center in Muskegon open tomorrow?",
        { title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi", description: "Walmart Muskegon, Michigan Store Hours: Tuesday: 6:00 AM - 11:00 PM Garden Center Hours: Tuesday: 7:00 AM - 8:00 PM" },
        "7:00 AM - 8:00 PM"],
      ["when does Walmart tire center in Muskegon open tomorrow?",
        { title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi", description: "Walmart Muskegon, Michigan Store Hours: Tuesday: 6:00 AM - 11:00 PM" },
        "couldn't verify"],
    ];
    for (const [q, r, expected] of cases) expect.soft(formatStoreHoursSearchResult(ask(q), [r]), q).toContain(expected);
    expect.soft(ask("when does Best Buy in Garden Grove open tomorrow?").place).toContain("Garden Grove");
    expect.soft(ask("when does Discount Tire in Muskegon open tomorrow?").business.toLowerCase()).toContain("discount tire");
    expect.soft(ask("when does Olive Garden in Muskegon open tomorrow?").business.toLowerCase()).toContain("olive garden");
    expect.soft(ask("when does CVS Pharmacy in Muskegon open tomorrow?").business.toLowerCase()).toContain("cvs pharmacy");
  });

  it("review matrix: wrong tire chain and CVS pharmacy counter", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    const ask = (q: string) => { const t = resolveStoreHoursTurn(q, [], now, "America/Detroit"); if (!t || t.kind !== "search") throw new Error(q); return t; };
    const cases: Array<[string, Array<{title:string;url:string;description:string}>, string]> = [
      // A different chain whose name contains the asked brand is
      // never evidence for it.
      ["when does Discount Tire in Muskegon open tomorrow?",
        [{ title: "Mavis Discount Tire Muskegon, MI", url: "https://www.mavistire.com/store/muskegon-mi", description: "Mavis Discount Tire Muskegon, Michigan Tuesday: 8:00 AM - 6:00 PM" }],
        "couldn't verify"],
      ["when does Discount Tire in Muskegon open tomorrow?",
        [{ title: "Tire Discounters Muskegon, MI", url: "https://www.tirediscounters.com/locations/muskegon-mi", description: "Tire Discounters Muskegon, Michigan Tuesday: 8:00 AM - 6:00 PM" }],
        "couldn't verify"],
      ["when does Discount Tire in Muskegon open tomorrow?",
        [{ title: "Mavis Discount Tire Muskegon, MI", url: "https://www.mavistire.com/store/muskegon-mi", description: "Mavis Discount Tire Muskegon, Michigan Tuesday: 7:00 AM - 8:00 PM" },
         { title: "Discount Tire Muskegon, MI", url: "https://www.discounttire.com/store/mi/muskegon/s/123", description: "Discount Tire Muskegon, Michigan Tuesday: 8:00 AM - 6:00 PM" }],
        "8:00 AM - 6:00 PM"],
      // The pharmacy counter schedule is not the CVS store schedule,
      // wherever it rides in the snippet.
      ["when does CVS Pharmacy in Muskegon open tomorrow?",
        [{ title: "CVS Pharmacy Muskegon, MI", url: "https://www.cvs.com/store-locator/muskegon-mi", description: "CVS Pharmacy Muskegon, Michigan Pharmacy counter hours: Tuesday: 9:00 AM - 7:00 PM. Store Hours: Tuesday: 8:00 AM - 10:00 PM" }],
        "8:00 AM - 10:00 PM"],
      ["when does CVS Pharmacy in Muskegon open tomorrow?",
        [{ title: "CVS Pharmacy Muskegon, MI", url: "https://www.cvs.com/store-locator/muskegon-mi", description: "CVS Pharmacy Muskegon, Michigan Pharmacy Hours: Tuesday: 9:00 AM - 7:00 PM Store Hours: Tuesday: 8:00 AM - 10:00 PM" }],
        "8:00 AM - 10:00 PM"],
      ["when does CVS Pharmacy in Muskegon open tomorrow?",
        [{ title: "CVS Pharmacy Muskegon, MI", url: "https://www.cvs.com/store-locator/muskegon-mi", description: "CVS Pharmacy Muskegon, Michigan Pharmacy counter hours: Tuesday: 9:00 AM - 7:00 PM; Wednesday: 9:00 AM - 7:00 PM" }],
        "couldn't verify"],
      // A department schedule first does not become the main store's.
      ["when does Walmart in Muskegon open tomorrow?",
        [{ title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi", description: "Walmart Muskegon, Michigan Garden Center Hours: Tuesday: 7:00 AM - 8:00 PM Store Hours: Tuesday: 6:00 AM - 11:00 PM" }],
        "6:00 AM - 11:00 PM"],
      // Brand-name headings still head the store's own schedule.
      ["when does CVS Pharmacy in Muskegon open tomorrow?",
        [{ title: "CVS Pharmacy Muskegon, MI", url: "https://www.cvs.com/store-locator/muskegon-mi", description: "CVS Pharmacy Muskegon, Michigan CVS Pharmacy Hours: Tuesday: 8:00 AM - 10:00 PM" }],
        "8:00 AM - 10:00 PM"],
      ["when does Olive Garden in Muskegon open tomorrow?",
        [{ title: "Olive Garden Muskegon, MI", url: "https://www.olivegarden.com/locations/mi/muskegon/123", description: "Olive Garden Muskegon, Michigan Olive Garden Hours: Tuesday: 11:00 AM - 10:00 PM" }],
        "11:00 AM - 10:00 PM"],
      ["when does Discount Tire in Muskegon open tomorrow?",
        [{ title: "Discount Tire Muskegon, MI", url: "https://www.discounttire.com/store/mi/muskegon/s/123", description: "Discount Tire Muskegon, Michigan Discount Tire Hours: Tuesday: 8:00 AM - 6:00 PM" }],
        "8:00 AM - 6:00 PM"],
    ];
    for (const [q, rs, expected] of cases) expect.soft(formatStoreHoursSearchResult(ask(q), rs), q).toContain(expected);
  });

  it("review matrix: mixed pharmacy snippets and CVS shorthand", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    const ask = (q: string) => { const t = resolveStoreHoursTurn(q, [], now, "America/Detroit"); if (!t || t.kind !== "search") throw new Error(q); return t; };
    const walmart = { title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi" };
    const cases: Array<[string, Array<{title:string;url:string;description:string}>, string]> = [
      // Mixed snippet, department ask: pharmacy schedule wins.
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        [{ ...walmart, description: "Walmart Muskegon, Michigan Store Hours: Tuesday: 6:00 AM - 11:00 PM Pharmacy Hours: Tuesday: 9:00 AM - 7:00 PM" }],
        "9:00 AM - 7:00 PM"],
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        [{ title: "Walmart Pharmacy Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi/pharmacy", description: "Walmart Pharmacy Muskegon, Michigan Store Hours: Tuesday: 6:00 AM - 11:00 PM Pharmacy Hours: Tuesday: 9:00 AM - 7:00 PM" }],
        "9:00 AM - 7:00 PM"],
      // Mixed snippet, main-store ask: store schedule wins, with
      // and without the literal "Store Hours" heading.
      ["when does Walmart in Muskegon open tomorrow?",
        [{ ...walmart, description: "Walmart Muskegon, Michigan Tuesday: 6:00 AM - 11:00 PM Pharmacy Hours: Tuesday: 9:00 AM - 7:00 PM" }],
        "6:00 AM - 11:00 PM"],
      ["when does Walmart in Muskegon open tomorrow?",
        [{ ...walmart, description: "Walmart Muskegon, Michigan The store is open Tuesday: 6:00 AM - 11:00 PM and pharmacy hours: Tuesday: 9:00 AM - 7:00 PM" }],
        "6:00 AM - 11:00 PM"],
      // Pharmacy-only evidence never verifies the main store.
      ["when does Walmart in Muskegon open tomorrow?",
        [{ ...walmart, description: "Walmart Muskegon, Michigan Pharmacy Hours: Tuesday: 9:00 AM - 7:00 PM" }],
        "couldn't verify"],
      // CVS shorthand ask reads the full brand heading.
      ["when does CVS in Muskegon open tomorrow?",
        [{ title: "CVS Pharmacy Muskegon, MI", url: "https://www.cvs.com/store-locator/muskegon-mi", description: "CVS Pharmacy Muskegon, Michigan CVS Pharmacy Hours: Tuesday: 8:00 AM - 10:00 PM" }],
        "8:00 AM - 10:00 PM"],
      // Slash brand heading heads the store's own schedule.
      ["when does CVS Pharmacy in Muskegon open tomorrow?",
        [{ title: "CVS/pharmacy Muskegon, MI", url: "https://www.cvs.com/store-locator/muskegon-mi", description: "CVS/pharmacy Muskegon, Michigan CVS/pharmacy Hours: Tuesday: 8:00 AM - 10:00 PM" }],
        "8:00 AM - 10:00 PM"],
      // Department word completing other brands heads the store.
      ["when does Tire Discounters in Muskegon open tomorrow?",
        [{ title: "Tire Discounters Muskegon, MI", url: "https://www.tirediscounters.com/locations/muskegon-mi", description: "Tire Discounters Muskegon, Michigan Tire Hours: Tuesday: 8:00 AM - 6:00 PM" }],
        "8:00 AM - 6:00 PM"],
      ["when does Bank of America in Muskegon open tomorrow?",
        [{ title: "Bank of America Muskegon, MI", url: "https://locators.bankofamerica.com/mi/muskegon/123", description: "Bank of America Muskegon, Michigan Bank Hours: Tuesday: 9:00 AM - 5:00 PM" }],
        "9:00 AM - 5:00 PM"],
    ];
    for (const [q, rs, expected] of cases) expect.soft(formatStoreHoursSearchResult(ask(q), rs), q).toContain(expected);
    // Older unresolved claims, executed: brand department words
    // and the Mavis/Discount Tire chain boundary.
    const brandCases: Array<[string, {title:string;url:string;description:string}, string]> = [
      ["when does Belle Tire in Muskegon open tomorrow?",
        { title: "Belle Tire Muskegon, MI", url: "https://www.belletire.com/locations/mi/muskegon/123", description: "Belle Tire Muskegon, Michigan Main Store Hours: Tuesday: 8:00 AM - 6:00 PM" },
        "8:00 AM - 6:00 PM"],
      ["when does America's Tire in Muskegon open tomorrow?",
        { title: "America's Tire Muskegon, MI", url: "https://www.americastire.com/store/mi/muskegon/s/123", description: "America's Tire Muskegon, Michigan The store opens Tuesday at 8:00 AM and closes at 6:00 PM" },
        "8:00 AM - 6:00 PM"],
      ["when does Mavis Discount Tire in Albany open tomorrow?",
        { title: "Discount Tire Albany, NY", url: "https://www.discounttire.com/store/ny/albany/s/123", description: "Discount Tire Albany, New York Tuesday: 8:00 AM - 6:00 PM" },
        "couldn't verify"],
    ];
    for (const [q, r, expected] of brandCases) expect.soft(formatStoreHoursSearchResult(ask(q), [r]), q).toContain(expected);
    expect.soft(ask("when does Mavis Discount Tire in Albany open tomorrow?").business.toLowerCase()).toContain("mavis");
  });

  it("segment ownership audit: pharmacy, store, and Mavis boundaries", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    const ask = (q: string) => { const t = resolveStoreHoursTurn(q, [], now, "America/Detroit"); if (!t || t.kind !== "search") throw new Error(q); return t; };
    const wm = { title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi" };
    const wmPharm = { title: "Walmart Pharmacy Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi/pharmacy" };
    const cvs = { title: "CVS Pharmacy Muskegon, MI", url: "https://www.cvs.com/store-locator/muskegon-mi" };
    const cases: Array<[string, {title:string;url:string;description:string}, string]> = [
      // Continuation segments inherit the department label even
      // when the department word does not repeat.
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Pharmacy Hours: Monday: 9:00 AM - 7:00 PM; Tuesday: 9:00 AM - 7:00 PM Store Hours: Monday: 6:00 AM - 11:00 PM; Tuesday: 6:00 AM - 11:00 PM" },
        "9:00 AM - 7:00 PM"],
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Pharmacy Hours: Monday: 9:00 AM - 7:00 PM. Tuesday: 9:00 AM - 7:00 PM. Store Hours: Monday: 6:00 AM - 11:00 PM. Tuesday: 6:00 AM - 11:00 PM." },
        "9:00 AM - 7:00 PM"],
      ["when does Walmart in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Pharmacy Hours: Monday: 9:00 AM - 7:00 PM. Tuesday: 9:00 AM - 7:00 PM. Store Hours: Monday: 6:00 AM - 11:00 PM. Tuesday: 6:00 AM - 11:00 PM." },
        "6:00 AM - 11:00 PM"],
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Pharmacy Hours:; Tuesday: 9:00 AM - 7:00 PM" },
        "9:00 AM - 7:00 PM"],
      // A department mention is not a department schedule:
      // services during store hours and a store heading under a
      // department name never verify the department.
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Pharmacy services available during store hours Tuesday: 6:00 AM - 11:00 PM" },
        "couldn't verify"],
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Pharmacy Muskegon, Michigan Store Hours: Tuesday: 6:00 AM - 11:00 PM" },
        "couldn't verify"],
      ["when does Walmart optical in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Pharmacy Hours: Tuesday: 9:00 AM - 7:00 PM Optical services during store hours Tuesday: 6:00 AM - 11:00 PM" },
        "couldn't verify"],
      // On the department page, an unlabeled schedule riding
      // before the department heading, or after a reset, is not
      // automatically the department's.
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        { ...wmPharm, description: "Walmart Muskegon, Michigan Tuesday: 6:00 AM - 11:00 PM Pharmacy Hours: Monday: 9:00 AM - 7:00 PM" },
        "couldn't verify"],
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        { ...wmPharm, description: "Walmart Muskegon, Michigan Pharmacy Hours: Monday: 9:00 AM - 7:00 PM. Visit us soon. Tuesday: 6:00 AM - 11:00 PM" },
        "couldn't verify"],
      // A second department's schedule after the asked
      // department's heading is not the asked department's.
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Store Hours: Tuesday: 6:00 AM - 11:00 PM Pharmacy Hours: Monday: 9:00 AM - 7:00 PM Optical Hours: Tuesday: 10:00 AM - 8:00 PM" },
        "couldn't verify"],
      ["when does Walmart optical in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Store Hours: Tuesday: 6:00 AM - 11:00 PM Pharmacy Hours: Monday: 9:00 AM - 7:00 PM Optical Hours: Tuesday: 10:00 AM - 8:00 PM" },
        "10:00 AM - 8:00 PM"],
      // Department prose schedules own their segment, with and
      // without a following store schedule in the same segment.
      ["when does Walmart in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Pharmacy opens Tuesday at 9:00 AM and closes at 7:00 PM" },
        "couldn't verify"],
      ["when does Walmart in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Pharmacy: Tuesday: 9:00 AM - 7:00 PM" },
        "couldn't verify"],
      ["when does Walmart in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Pharmacy opens Tuesday at 9:00 AM and closes at 7:00 PM the store opens Tuesday at 6:00 AM and closes at 11:00 PM" },
        "6:00 AM"],
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Pharmacy opens Tuesday at 9:00 AM and closes at 7:00 PM the store opens Tuesday at 6:00 AM and closes at 11:00 PM" },
        "9:00 AM"],
      ["when does Walmart in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Pharmacy Hours: Tuesday: 9:00 AM - 7:00 PM the store opens Tuesday at 6:00 AM and closes at 11:00 PM" },
        "6:00 AM"],
      ["when does CVS in Muskegon open tomorrow?",
        { ...cvs, description: "CVS Pharmacy Muskegon, Michigan Pharmacy counter opens Tuesday at 9:00 AM and closes at 7:00 PM the store opens Tuesday at 8:00 AM and closes at 10:00 PM" },
        "8:00 AM"],
      ["when does CVS in Muskegon open tomorrow?",
        { ...cvs, description: "CVS Pharmacy Muskegon, Michigan Pharmacy counter opens Tuesday at 9:00 AM and closes at 7:00 PM" },
        "couldn't verify"],
      // A closed store schedule before a department heading is
      // still the store's schedule.
      ["when does Walmart in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Tuesday: Closed Pharmacy Hours: Tuesday: 9:00 AM - 7:00 PM" },
        "closed on Tuesday"],
      // A competing chain mentioned in passing does not poison a
      // genuine result, and a competing segment beside a genuine
      // segment does not claim the answer.
      ["when does Discount Tire in Muskegon open tomorrow?",
        { title: "Discount Tire Muskegon, MI", url: "https://www.discounttire.com/store/mi/muskegon/s/123", description: "Discount Tire Muskegon, Michigan near Mavis Discount Tire. Tuesday: 8:00 AM - 6:00 PM" },
        "8:00 AM - 6:00 PM"],
      ["when does Discount Tire in Muskegon open tomorrow?",
        { title: "Tire stores Muskegon, MI", url: "https://www.example.com/tire-stores-muskegon", description: "Mavis Discount Tire Muskegon, Michigan Tuesday: 7:00 AM - 8:00 PM Discount Tire Muskegon, Michigan Tuesday: 8:00 AM - 6:00 PM" },
        "8:00 AM - 6:00 PM"],
      ["when does Mavis Discount Tire in Muskegon open tomorrow?",
        { title: "Mavis Tires & Brakes Muskegon, MI", url: "https://www.mavistire.com/store/muskegon-mi", description: "Mavis Tires & Brakes Muskegon, Michigan Tuesday: 7:00 AM - 8:00 PM" },
        "7:00 AM - 8:00 PM"],
      // A tire-center heading at a tire brand heads the store.
      ["when does Discount Tire in Muskegon open tomorrow?",
        { title: "Discount Tire Muskegon, MI", url: "https://www.discounttire.com/store/mi/muskegon/s/123", description: "Discount Tire Muskegon, Michigan Tire Center Hours: Tuesday: 8:00 AM - 6:00 PM" },
        "8:00 AM - 6:00 PM"],
      // Continuations follow the last owner in a mixed segment,
      // in either order.
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Store Hours: Monday: 6:00 AM - 11:00 PM Pharmacy Hours: Monday: 9:00 AM - 7:00 PM; Tuesday: 9:00 AM - 7:00 PM" },
        "9:00 AM - 7:00 PM"],
      ["when does Walmart in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Pharmacy Hours: Monday: 9:00 AM - 7:00 PM Store Hours: Monday: 6:00 AM - 11:00 PM; Tuesday: 6:00 AM - 11:00 PM" },
        "6:00 AM - 11:00 PM"],
      // A name-adjacent department schedule answers the
      // department ask and never the main store.
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Pharmacy Muskegon, Michigan Tuesday: 9:00 AM - 7:00 PM" },
        "9:00 AM - 7:00 PM"],
      ["when does Walmart in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Pharmacy Muskegon, Michigan Tuesday: 9:00 AM - 7:00 PM" },
        "couldn't verify"],
      // A department Store Hours heading heads the department.
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Pharmacy Store Hours: Tuesday: 9:00 AM - 7:00 PM" },
        "9:00 AM - 7:00 PM"],
      ["when does Walmart in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Pharmacy Store Hours: Tuesday: 9:00 AM - 7:00 PM" },
        "couldn't verify"],
      // Geek Squad and store prose in one segment each own
      // their part.
      ["when does Best Buy in Muskegon open tomorrow?",
        { title: "Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/store.html", description: "Best Buy Muskegon, Michigan Geek Squad hours: Tuesday: 11:00 AM - 7:00 PM the store opens Tuesday at 10:00 AM and closes at 9:00 PM" },
        "10:00 AM"],
      ["when does Geek Squad in Muskegon open tomorrow?",
        { title: "Best Buy Muskegon, MI", url: "https://stores.bestbuy.com/mi/muskegon/store.html", description: "Best Buy Muskegon, Michigan Geek Squad hours: Tuesday: 11:00 AM - 7:00 PM the store opens Tuesday at 10:00 AM and closes at 9:00 PM" },
        "11:00 AM - 7:00 PM"],
      // Reverse chain order in an aggregator segment, and a
      // competing title still rejects the whole result.
      ["when does Mavis Discount Tire in Muskegon open tomorrow?",
        { title: "Tire stores Muskegon, MI", url: "https://www.example.com/tire-stores-muskegon", description: "Discount Tire Muskegon, Michigan Tuesday: 8:00 AM - 6:00 PM Mavis Discount Tire Muskegon, Michigan Tuesday: 7:00 AM - 8:00 PM" },
        "7:00 AM - 8:00 PM"],
      ["when does Discount Tire in Muskegon open tomorrow?",
        { title: "Mavis Discount Tire Muskegon, MI", url: "https://www.example.com/mavis-muskegon", description: "Mavis Discount Tire Muskegon, Michigan Tuesday: 7:00 AM - 8:00 PM Discount Tire Muskegon, Michigan Tuesday: 8:00 AM - 6:00 PM" },
        "couldn't verify"],
    ];
    for (const [q, r, expected] of cases) expect.soft(formatStoreHoursSearchResult(ask(q), [r]), `${q} :: ${r.description}`).toContain(expected);
  });

  it("review round: chain continuations, pharmacy page heading, named pharmacy heading", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    const ask = (q: string) => { const t = resolveStoreHoursTurn(q, [], now, "America/Detroit"); if (!t || t.kind !== "search") throw new Error(q); return t; };
    const wm = { title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi" };
    const wmPharmPage = { title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi/pharmacy" };
    const tireList = { title: "Tire stores Muskegon, MI", url: "https://www.example.com/tire-stores-muskegon" };
    const cases: Array<[string, {title:string;url:string;description:string}, string]> = [
      // An unlabeled schedule after a competing-chain segment is
      // that chain's continuation, never the asked chain's.
      ["when does Discount Tire in Muskegon open tomorrow?",
        { ...tireList, description: "Discount Tire Muskegon, Michigan; Mavis Discount Tire Muskegon, Michigan; Tuesday: 7:00 AM - 8:00 PM" },
        "couldn't verify"],
      ["when does Discount Tire in Muskegon open tomorrow?",
        { ...tireList, description: "Mavis Discount Tire Muskegon, Michigan; Tuesday: 7:00 AM - 8:00 PM; Discount Tire Muskegon, Michigan; Tuesday: 8:00 AM - 6:00 PM" },
        "8:00 AM - 6:00 PM"],
      ["when does Discount Tire in Muskegon open tomorrow?",
        { ...tireList, description: "Discount Tire Muskegon, Michigan; Tuesday: 8:00 AM - 6:00 PM; Mavis Discount Tire Muskegon, Michigan; Wednesday: 7:00 AM - 8:00 PM" },
        "8:00 AM - 6:00 PM"],
      ["when does Mavis Discount Tire in Muskegon open tomorrow?",
        { ...tireList, description: "Mavis Discount Tire Muskegon, Michigan; Discount Tire Muskegon, Michigan; Tuesday: 8:00 AM - 6:00 PM" },
        "couldn't verify"],
      ["when does Mavis Discount Tire in Muskegon open tomorrow?",
        { ...tireList, description: "Discount Tire Muskegon, Michigan; Tuesday: 8:00 AM - 6:00 PM; Mavis Discount Tire Muskegon, Michigan; Tuesday: 7:00 AM - 8:00 PM" },
        "7:00 AM - 8:00 PM"],
      // Both chains named as subjects before one schedule is
      // ambiguous; a passing mention is not ownership.
      ["when does Discount Tire in Muskegon open tomorrow?",
        { ...tireList, description: "Discount Tire and Mavis Discount Tire Muskegon, Michigan; Tuesday: 7:00 AM - 8:00 PM" },
        "couldn't verify"],
      ["when does Discount Tire in Muskegon open tomorrow?",
        { title: "Discount Tire Muskegon, MI", url: "https://www.discounttire.com/store/mi/muskegon/s/123", description: "Discount Tire Muskegon, Michigan near Mavis Discount Tire; Tuesday: 8:00 AM - 6:00 PM" },
        "8:00 AM - 6:00 PM"],
      ["when does Discount Tire in Muskegon open tomorrow?",
        { ...tireList, description: "Mavis Discount Tire Muskegon, Michigan near Discount Tire; Tuesday: 7:00 AM - 8:00 PM" },
        "couldn't verify"],
      // On the pharmacy page a bare Store Hours heading heads
      // the pharmacy's list, continuations included; it never
      // verifies the main store.
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        { ...wmPharmPage, description: "Walmart Muskegon, Michigan Store Hours: Tuesday: 9:00 AM - 7:00 PM" },
        "9:00 AM - 7:00 PM"],
      ["when does Walmart pharmacy in Muskegon open Wednesday?",
        { ...wmPharmPage, description: "Walmart Muskegon, Michigan Store Hours: Tuesday: 9:00 AM - 7:00 PM; Wednesday: 9:00 AM - 7:00 PM" },
        "9:00 AM - 7:00 PM"],
      ["when does Walmart in Muskegon open tomorrow?",
        { ...wmPharmPage, description: "Walmart Muskegon, Michigan Store Hours: Tuesday: 9:00 AM - 7:00 PM" },
        "couldn't verify"],
      // An explicit main-store schedule on the pharmacy page
      // still does not verify the pharmacy.
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        { ...wmPharmPage, description: "Walmart Muskegon, Michigan Main Store Hours: Tuesday: 6:00 AM - 11:00 PM" },
        "couldn't verify"],
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        { ...wmPharmPage, description: "Walmart Muskegon, Michigan The store opens Tuesday at 6:00 AM and closes at 11:00 PM" },
        "couldn't verify"],
      // A named department heading after the store heading is
      // the department's schedule, in either order.
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Store Hours: Tuesday: 6:00 AM - 11:00 PM Walmart Pharmacy Hours: Tuesday: 9:00 AM - 7:00 PM" },
        "9:00 AM - 7:00 PM"],
      ["when does Walmart in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Store Hours: Tuesday: 6:00 AM - 11:00 PM Walmart Pharmacy Hours: Tuesday: 9:00 AM - 7:00 PM" },
        "6:00 AM - 11:00 PM"],
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Walmart Pharmacy Hours: Tuesday: 9:00 AM - 7:00 PM Store Hours: Tuesday: 6:00 AM - 11:00 PM" },
        "9:00 AM - 7:00 PM"],
      ["when does Walmart auto center in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Store Hours: Tuesday: 6:00 AM - 11:00 PM Walmart Auto Center Hours: Tuesday: 7:00 AM - 7:00 PM" },
        "7:00 AM - 7:00 PM"],
      ["when does Walmart pharmacy in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Store Hours: Tuesday: 6:00 AM - 11:00 PM" },
        "couldn't verify"],
    ];
    for (const [q, r, expected] of cases) expect.soft(formatStoreHoursSearchResult(ask(q), [r]), `${q} :: ${r.description}`).toContain(expected);
  });

  it("auto center heading ownership matrix", async () => {
    const { resolveStoreHoursTurn, formatStoreHoursSearchResult } = await import("@/lib/litt-intelligence/tool-executor");
    const now = new Date("2026-12-28T08:02:00-05:00");
    const ask = (q: string) => { const t = resolveStoreHoursTurn(q, [], now, "America/Detroit"); if (!t || t.kind !== "search") throw new Error(q); return t; };
    const dt = { title: "Discount Tire Muskegon, MI", url: "https://www.discounttire.com/store/mi/muskegon/s/123" };
    const mavis = { title: "Mavis Discount Tire Muskegon, MI", url: "https://www.mavistire.com/store/muskegon-mi" };
    const wm = { title: "Walmart Muskegon, MI", url: "https://www.walmart.com/store/2865-muskegon-mi" };
    const cases: Array<[string, {title:string;url:string;description:string}, string]> = [
      // Review case: a department heading after the chain name
      // owns its continuations; the chain name alone must not
      // relabel them as main-store hours.
      ["when does Discount Tire in Muskegon open tomorrow?",
        { ...dt, description: "Discount Tire Muskegon, Michigan Auto Center Hours: Monday: 9:00 AM - 7:00 PM; Tuesday: 9:00 AM - 7:00 PM" },
        "couldn't verify"],
      ["when does Discount Tire in Muskegon open tomorrow?",
        { ...dt, description: "Discount Tire Muskegon, Michigan Auto Care Center Hours: Monday: 9:00 AM - 7:00 PM; Tuesday: 9:00 AM - 7:00 PM" },
        "couldn't verify"],
      ["when does Mavis Discount Tire in Muskegon open tomorrow?",
        { ...mavis, description: "Mavis Discount Tire Muskegon, Michigan Auto Center Hours: Monday: 9:00 AM - 7:00 PM; Tuesday: 9:00 AM - 7:00 PM" },
        "couldn't verify"],
      // Genuine chain continuations and explicit store headings
      // still verify the store.
      ["when does Discount Tire in Muskegon open tomorrow?",
        { ...dt, description: "Discount Tire Muskegon, Michigan; Monday: 8:00 AM - 6:00 PM; Tuesday: 8:00 AM - 6:00 PM" },
        "8:00 AM - 6:00 PM"],
      ["when does Discount Tire in Muskegon open tomorrow?",
        { ...dt, description: "Discount Tire Muskegon, Michigan Store Hours: Monday: 8:00 AM - 6:00 PM; Tuesday: 8:00 AM - 6:00 PM" },
        "8:00 AM - 6:00 PM"],
      ["when does Discount Tire in Muskegon open tomorrow?",
        { ...dt, description: "Discount Tire Muskegon, Michigan Tire Center Hours: Monday: 8:00 AM - 6:00 PM; Tuesday: 8:00 AM - 6:00 PM" },
        "8:00 AM - 6:00 PM"],
      // Mixed headings: continuations follow the last heading.
      ["when does Discount Tire in Muskegon open tomorrow?",
        { ...dt, description: "Discount Tire Muskegon, Michigan Store Hours: Monday: 8:00 AM - 6:00 PM Auto Center Hours: Monday: 9:00 AM - 7:00 PM; Tuesday: 9:00 AM - 7:00 PM" },
        "couldn't verify"],
      ["when does Discount Tire in Muskegon open tomorrow?",
        { ...dt, description: "Discount Tire Muskegon, Michigan Auto Center Hours: Monday: 9:00 AM - 7:00 PM Store Hours: Monday: 8:00 AM - 6:00 PM; Tuesday: 8:00 AM - 6:00 PM" },
        "8:00 AM - 6:00 PM"],
      // The same heading answers a department ask, never the
      // main store, in either order.
      ["when does Walmart auto center in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Auto Center Hours: Monday: 7:00 AM - 7:00 PM; Tuesday: 7:00 AM - 7:00 PM Store Hours: Monday: 6:00 AM - 11:00 PM; Tuesday: 6:00 AM - 11:00 PM" },
        "7:00 AM - 7:00 PM"],
      ["when does Walmart in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Auto Center Hours: Monday: 7:00 AM - 7:00 PM; Tuesday: 7:00 AM - 7:00 PM Store Hours: Monday: 6:00 AM - 11:00 PM; Tuesday: 6:00 AM - 11:00 PM" },
        "6:00 AM - 11:00 PM"],
      ["when does Walmart auto care center in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Store Hours: Monday: 6:00 AM - 11:00 PM; Tuesday: 6:00 AM - 11:00 PM Auto Center Hours: Monday: 7:00 AM - 7:00 PM; Tuesday: 7:00 AM - 7:00 PM" },
        "7:00 AM - 7:00 PM"],
      ["when does Walmart in Muskegon open tomorrow?",
        { ...wm, description: "Walmart Muskegon, Michigan Auto Center Hours: Monday: 7:00 AM - 7:00 PM; Tuesday: 7:00 AM - 7:00 PM" },
        "couldn't verify"],
    ];
    for (const [q, r, expected] of cases) expect.soft(formatStoreHoursSearchResult(ask(q), [r]), `${q} :: ${r.description}`).toContain(expected);
  });
});
