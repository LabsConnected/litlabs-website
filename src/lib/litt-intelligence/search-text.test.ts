import { describe, it, expect } from "vitest";
import { cleanSearchText, trimToAnswerLead } from "./search-text";

/**
 * Presentation-tranche hygiene tests (Larry tightening directive,
 * 2026-11-29): provider highlight markup rendered literally in chat —
 * the staging reply showed the park's number as
 * "<strong>(616) 847-1309</strong>". No raw tag may survive.
 */

describe("cleanSearchText", () => {
  it("strips Brave highlight tags from snippets", () => {
    expect(
      cleanSearchText(
        "Grand Haven State Park can be reached at <strong>(616) 847-1309</strong> daily.",
      ),
    ).toBe("Grand Haven State Park can be reached at (616) 847-1309 daily.");
  });

  it("strips tags with attributes and closing tags", () => {
    expect(
      cleanSearchText(
        '<a href="https://example.com">Read more</a> about <em class="hl">hours</em>',
      ),
    ).toBe("Read more about hours");
  });

  it("does not let entity-encoded tags reappear as literal tag text", () => {
    expect(cleanSearchText("&lt;strong&gt;616-847-1309&lt;/strong&gt;")).toBe(
      "616-847-1309",
    );
  });

  it("decodes named and numeric entities", () => {
    expect(
      cleanSearchText(
        "Fish &amp; Chips &quot;special&quot; &#39;today&#39; &#8212; 5&#37; off",
      ),
    ).toBe("Fish & Chips \"special\" 'today' — 5% off");
  });

  it("keeps decoded angle brackets that are content, not markup", () => {
    expect(cleanSearchText("Grand Haven &lt; Campground &gt; guide")).toBe(
      "Grand Haven < Campground > guide",
    );
  });

  it("collapses whitespace left behind by removed markup", () => {
    expect(cleanSearchText("a  <strong>b</strong>\n   c")).toBe("a b c");
  });

  it("leaves plain text untouched", () => {
    expect(cleanSearchText("Phone: 616-847-1309.")).toBe("Phone: 616-847-1309.");
  });
});

describe("trimToAnswerLead", () => {
  it("returns short text whole (after cleaning)", () => {
    expect(trimToAnswerLead("Call <strong>616-847-1309</strong> today.")).toBe(
      "Call 616-847-1309 today.",
    );
  });

  it("cuts at the last complete sentence inside the cap", () => {
    const text =
      "Grand Haven State Park is a 48-acre park on Lake Michigan. " +
      "It has a sandy beach, a campground with 174 sites, and a pier. " +
      "This final sentence is deliberately made long enough to push the " +
      "whole text beyond the cap so the trim has to choose a boundary.";
    const lead = trimToAnswerLead(text, 130);
    expect(lead).toBe(
      "Grand Haven State Park is a 48-acre park on Lake Michigan. " +
        "It has a sandy beach, a campground with 174 sites, and a pier.",
    );
  });

  it("falls back to a word boundary with an ellipsis when no sentence fits", () => {
    const text =
      "one two three four five six seven eight nine ten eleven twelve " +
      "thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty";
    const lead = trimToAnswerLead(text, 40);
    expect(lead.endsWith("…")).toBe(true);
    expect(lead.length).toBeLessThanOrEqual(41);
    expect(lead).not.toContain("  ");
  });
});
