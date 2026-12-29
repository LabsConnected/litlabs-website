/**
 * Pick the active connection for a provider from rows ordered newest-first.
 * Terminal records (disconnected / revoked status, or the revoked flag) are
 * never active, so a newer revoked record cannot shadow an older active one.
 */
export function findActiveUserConnection<
  T extends { provider: string; status: string; revoked?: boolean },
>(connections: readonly T[], provider: string): T | undefined {
  return connections.find(
    (c) =>
      c.provider === provider &&
      c.status !== "disconnected" &&
      c.status !== "revoked" &&
      !c.revoked,
  );
}
