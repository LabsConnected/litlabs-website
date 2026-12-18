import { describe, it, expect } from "vitest";
import { callLLMWithTools, deterministicComposeResponse } from "./llm-tool-calling";
import { repairSitePlan, validateSitePlan } from "./site-compose";
import { getPack } from "./topic-packs";

const tools = [{ id: "site.compose", name: "Compose Site", description: "x", parameters: {} }] as never[];
const ask = [{ role: "user", content: "Make a website for a dog grooming business in Spring Lake, Michigan, blue, with services, prices and a booking button." }] as never[];

describe("instant approval plan (Larry 2026-12-13)", () => {
  it("precomputes the compose plan with no model wait on BUILD step one", async () => {
    const t0 = Date.now();
    const res = await callLLMWithTools("sys", ask, tools, { fastFirstStep: true });
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(1000);
    expect(res.toolCalls?.[0]?.toolId).toBe("site.compose");
    expect((res.toolCalls?.[0]?.inputs as { title?: string })?.title).toBe("Spring Lake Dog Grooming");
  });
  it("does not precompute for non-build asks or after a compose ran", () => {
    expect(deterministicComposeResponse([{ role: "user", content: "hello there" }] as never[], tools)).toBeNull();
    expect(deterministicComposeResponse([...ask, { role: "tool", content: "site.compose done" }] as never[], tools)).toBeNull();
  });
  it("plans the brief's own design: dark theme, green accent (2026-12-18 live defect)", () => {
    const brief =
      "Build a one-page website for a dog grooming business in Spring Lake, Michigan. " +
      "Services with prices, about section, photo gallery, hours, and a booking form with " +
      "name, phone, dog breed, and preferred date. Dark design with green accents.";
    const res = deterministicComposeResponse([{ role: "user", content: brief }] as never[], tools);
    const inputs = res?.toolCalls?.[0]?.inputs as { theme?: string; accentHue?: number };
    expect(inputs.theme).toBe("dark");
    expect(inputs.accentHue).toBeGreaterThanOrEqual(120);
    expect(inputs.accentHue).toBeLessThanOrEqual(170);
    expect(inputs.accentHue).not.toBe(210);
  });
  it("keeps today's default when the brief states no design", () => {
    const res = deterministicComposeResponse(
      [{ role: "user", content: "Build a website for a dog grooming business in Spring Lake with services and a booking form." }] as never[],
      tools,
    );
    const inputs = res?.toolCalls?.[0]?.inputs as { theme?: string; accentHue?: number };
    expect(inputs.theme).toBe("ocean");
    expect(inputs.accentHue).toBe(210);
  });
  it("repaired plan passes pack validation (pet name bounce regression)", () => {
    const res = deterministicComposeResponse(ask, tools);
    const inputs = res?.toolCalls?.[0]?.inputs as Record<string, unknown>;
    const pack = getPack("pets-animals");
    expect(pack).toBeTruthy();
    const repaired = repairSitePlan(inputs, pack!);
    const v = validateSitePlan(repaired, { pack: pack! });
    expect(v.errors).toEqual([]);
    expect(v.ok).toBe(true);
  });
});
