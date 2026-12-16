import { describe, expect, it } from "vitest";
import {
  PREVIEW_SERVICE_SLEEPING_CODE,
  PREVIEW_SERVICE_SLEEPING_MESSAGE,
  isSleptServiceError,
  isSleptServiceResponse,
  isSleptServiceText,
  sleptServiceError,
} from "./slept-service-error";

const RAILWAY_SLEPT =
  '{"status":"error","code":404,"message":"Application not found","request_id":"_Spweab6SFyFNH4q0_TJvA"}';

describe("slept service classification", () => {
  it("recognizes Railway's slept-application edge payload", () => {
    expect(isSleptServiceText(RAILWAY_SLEPT)).toBe(true);
    expect(isSleptServiceResponse(404, RAILWAY_SLEPT)).toBe(true);
    expect(
      isSleptServiceText(`Preview start failed (404): ${RAILWAY_SLEPT}`),
    ).toBe(true);
  });

  it("does not classify genuine workspace/file misses as slept", () => {
    expect(isSleptServiceText('{"error":"Workspace not found"}')).toBe(false);
    expect(isSleptServiceText('{"error":"File not found"}')).toBe(false);
    expect(isSleptServiceResponse(404, '{"error":"Path not found"}')).toBe(false);
    expect(isSleptServiceResponse(500, RAILWAY_SLEPT)).toBe(false);
  });

  it("creates a plain coded availability error", () => {
    const error = sleptServiceError();
    expect(error.message).toBe(PREVIEW_SERVICE_SLEEPING_MESSAGE);
    expect(error.message).not.toContain("Application not found");
    expect((error as Error & { code?: string }).code).toBe(
      PREVIEW_SERVICE_SLEEPING_CODE,
    );
    expect(isSleptServiceError(error)).toBe(true);
  });
});
