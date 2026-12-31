import { afterEach, describe, expect, it, vi } from "vitest";
import {
  startReservationSweeper,
  stopReservationSweeper,
  sweepExpiredReservations,
} from "./billing-reservation-sweep";

afterEach(() => {
  stopReservationSweeper();
  vi.restoreAllMocks();
});

describe("sweepExpiredReservations", () => {
  it("calls expire_stale_reservations and returns the expired count", async () => {
    const rpc = vi.fn(async () => ({ data: 3, error: null }));
    await expect(sweepExpiredReservations({ rpc })).resolves.toBe(3);
    expect(rpc).toHaveBeenCalledWith("expire_stale_reservations");
  });

  it("returns null (never throws) when the RPC errors", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const rpc = vi.fn(async () => ({ data: null, error: { message: "boom" } }));
    await expect(sweepExpiredReservations({ rpc })).resolves.toBeNull();
  });

  it("returns null (never throws) when the client throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const rpc = vi.fn(async () => {
      throw new Error("network down");
    });
    await expect(sweepExpiredReservations({ rpc })).resolves.toBeNull();
  });
});

describe("startReservationSweeper", () => {
  it("is idempotent per process and stoppable", () => {
    // No admin Supabase in tests: the startup sweep is a no-op skip.
    expect(startReservationSweeper(60_000)).toBe(true);
    expect(startReservationSweeper(60_000)).toBe(false);
    stopReservationSweeper();
    expect(startReservationSweeper(60_000)).toBe(true);
  });
});
