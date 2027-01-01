import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isReservationSweepEnabled,
  startReservationSweeper,
  stopReservationSweeper,
  sweepExpiredReservations,
} from "./billing-reservation-sweep";

afterEach(() => {
  stopReservationSweeper();
  vi.restoreAllMocks();
});

const ENABLED = { BILLING_RESERVATION_SWEEP_ENABLED: "1" };

describe("sweepExpiredReservations", () => {
  it("never calls the RPC without the explicit opt-in (no unintended charge)", async () => {
    // The October #684 migration redefines expire_stale_reservations()
    // to settle abandoned approvals; default-off must mean no call.
    const rpc = vi.fn(async () => ({ data: 3, error: null }));
    await expect(sweepExpiredReservations({ rpc }, {})).resolves.toBeNull();
    await expect(
      sweepExpiredReservations({ rpc }, { BILLING_RESERVATION_SWEEP_ENABLED: "0" }),
    ).resolves.toBeNull();
    await expect(
      sweepExpiredReservations({ rpc }, { BILLING_RESERVATION_SWEEP_ENABLED: "true" }),
    ).resolves.toBeNull();
    expect(rpc).not.toHaveBeenCalled();
    expect(isReservationSweepEnabled({})).toBe(false);
    expect(isReservationSweepEnabled(ENABLED)).toBe(true);
  });

  it("calls expire_stale_reservations and returns the expired count", async () => {
    const rpc = vi.fn(async () => ({ data: 3, error: null }));
    await expect(sweepExpiredReservations({ rpc }, ENABLED)).resolves.toBe(3);
    expect(rpc).toHaveBeenCalledWith("expire_stale_reservations");
  });

  it("returns null (never throws) when the RPC errors", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const rpc = vi.fn(async () => ({ data: null, error: { message: "boom" } }));
    await expect(sweepExpiredReservations({ rpc }, ENABLED)).resolves.toBeNull();
  });

  it("returns null (never throws) when the client throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const rpc = vi.fn(async () => {
      throw new Error("network down");
    });
    await expect(sweepExpiredReservations({ rpc }, ENABLED)).resolves.toBeNull();
  });
});

describe("startReservationSweeper", () => {
  it("does not start at all without the explicit opt-in", () => {
    expect(startReservationSweeper(60_000, {})).toBe(false);
    expect(startReservationSweeper(60_000)).toBe(false);
  });

  it("is idempotent per process and stoppable when enabled", () => {
    // No admin Supabase in tests: the startup sweep is a no-op skip.
    expect(startReservationSweeper(60_000, ENABLED)).toBe(true);
    expect(startReservationSweeper(60_000, ENABLED)).toBe(false);
    stopReservationSweeper();
    expect(startReservationSweeper(60_000, ENABLED)).toBe(true);
  });
});
