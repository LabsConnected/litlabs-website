import { describe, expect, it } from "vitest";
import { isUntrustedLocalRequest } from "../terminal-server/isolation-policy";

const env = { LITT_TAILNET_TERMINAL_HOSTS: "litreeceo.tail04f279.ts.net,100.107.123.73" };

describe("tailnet terminal guard (Larry phone+PC approval)", () => {
  it("allows exact tailnet host with tailnet forwarded client", () => {
    expect(isUntrustedLocalRequest(
      { host: "litreeceo.tail04f279.ts.net:4001", "x-forwarded-for": "100.96.125.123", "x-forwarded-host": "litreeceo.tail04f279.ts.net:4001" },
      env,
    )).toBe(false);
  });
  it("allows direct tailnet IP host", () => {
    expect(isUntrustedLocalRequest({ host: "100.107.123.73:4001" }, env)).toBe(false);
  });
  it("blocks non-allowlisted host and public forwarded client", () => {
    expect(isUntrustedLocalRequest({ host: "evil.example.com" }, env)).toBe(true);
    expect(isUntrustedLocalRequest(
      { host: "litreeceo.tail04f279.ts.net", "x-forwarded-for": "8.8.8.8" }, env,
    )).toBe(true);
    expect(isUntrustedLocalRequest(
      { host: "litreeceo.tail04f279.ts.net", "cf-ray": "x" }, env,
    )).toBe(true);
  });
  it("loopback with proxy headers still blocked; plain loopback allowed", () => {
    expect(isUntrustedLocalRequest({ host: "localhost:4001" }, env)).toBe(false);
    expect(isUntrustedLocalRequest({ host: "localhost:4001", "x-forwarded-for": "100.96.125.123" }, env)).toBe(true);
  });
});
