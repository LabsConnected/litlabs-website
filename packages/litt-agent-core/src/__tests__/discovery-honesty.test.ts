/**
 * Discovery honesty — an empty result is never proof of absence.
 *
 * The defect class: a Windows discovery query whose output was empty or
 * unparseable was reported as `success: true` with `items: []`. A model
 * (and the operator) then read that as "no services / no scheduled tasks
 * exist" — a false negative about the machine. The parser must instead
 * report an UNPROVEN discovery and say so.
 *
 * These are pure tests on purpose: the rules are a parsing decision, so
 * they run on every platform and do not depend on this host's service
 * table.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { interpretQueryOutput } from "../windows-tools.js";

describe("interpretQueryOutput — absence must be proven", () => {
  it("treats EMPTY unfiltered output as a discovery failure, never an empty success", () => {
    const result = interpretQueryOutput("", "services");
    assert.equal(result.success, false);
    assert.equal(result.data.code, "DISCOVERY_EMPTY_OUTPUT");
    assert.match(result.message, /not evidence that no services exist/i);
    assert.match(result.message, /Do not report that none exist/i);
  });

  it("treats unparseable output as a failure, not an empty list", () => {
    const result = interpretQueryOutput("WARNING: access denied\r\n", "scheduled tasks");
    assert.equal(result.success, false);
    assert.equal(result.data.code, "DISCOVERY_UNPARSED");
    assert.match(result.message, /absence of scheduled tasks is NOT established/i);
  });

  it("treats a zero-item unfiltered result as unproven", () => {
    const result = interpretQueryOutput("[]", "services");
    assert.equal(result.success, false);
    assert.equal(result.data.code, "DISCOVERY_EMPTY_UNPROVEN");
    assert.match(result.message, /NOT as proof that none exist/i);
  });

  it("treats a zero-item FILTERED result as an honest no-match, not absence", () => {
    const result = interpretQueryOutput("", "services", { filtered: true });
    assert.equal(result.success, true);
    assert.equal(result.data.count, 0);
    assert.equal(result.data.filtered, true);
    assert.match(result.message, /no match for the filter/i);
    assert.doesNotMatch(result.message, /no services exist/i);
  });

  it("parses a single object into one item", () => {
    const result = interpretQueryOutput(
      JSON.stringify({ Name: "Spooler", DisplayName: "Print Spooler", Status: "Running" }),
      "services",
    );
    assert.equal(result.success, true);
    assert.equal(result.data.count, 1);
    assert.equal(result.data.parsed, true);
    assert.equal((result.data.items as Array<{ Name: string }>)[0].Name, "Spooler");
  });

  it("parses an array and honours the item limit without hiding the total", () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({ Name: `svc${i}` }));
    const result = interpretQueryOutput(JSON.stringify(rows), "services", { limit: 2 });
    assert.equal(result.success, true);
    assert.equal(result.data.count, 2);
    assert.equal(result.data.total, 5);
    assert.match(result.message, /services: 2 of 5/);
  });
});
