import {describe,it,expect} from "vitest";
import {supabaseAuthorityAlert} from "./supabase-authority";
describe("supabase authority",()=>{
 it("prod sky-candle ok, staging alerts",()=>{
  expect(supabaseAuthorityAlert("https://rokbfvuoqildggnhappy.supabase.co","production")).toBeNull();
  expect(supabaseAuthorityAlert("https://txsalzljvglbrnldikco.supabase.co","production")).toContain("mismatch");
  expect(supabaseAuthorityAlert("https://txsalzljvglbrnldikco.supabase.co","development")).toBeNull();
 });
});
