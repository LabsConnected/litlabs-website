import { describe, expect, it } from "vitest";
import { assessFullLoveHtml, FULL_LOVE_PROMPT } from "./full-love";
describe("full-love standard",()=>{
 it("prompt carries Larry standard",()=>{expect(FULL_LOVE_PROMPT).toContain("6+ detailed service cards");expect(FULL_LOVE_PROMPT).toContain("phone-size screenshot");});
 it("thin page fails",()=>{expect(assessFullLoveHtml("<!DOCTYPE html><html><section>Hi</section></html>").length).toBeGreaterThan(5);});
 it("full page passes",()=>{
  const imgs=Array.from({length:6},(_,i)=>`<img data-litt-image="plumber ${i}" alt="plumber">`).join("");
  const secs=["Services","Gallery","How it works","Why choose us","Service area","FAQ Questions"].map(s=>`<section><h2>${s}</h2></section>`).join("");
  const html=`<!DOCTYPE html><html><style>.n{position:sticky}</style><button class="nav-toggle" aria-label="Menu"></button>${imgs}<section>hero</section>${secs}<section><form></form></section><footer>x</footer></html>`;
  expect(assessFullLoveHtml(html)).toEqual([]);
 });
});
