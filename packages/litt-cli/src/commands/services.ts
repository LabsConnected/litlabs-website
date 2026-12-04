/**
 * litt services — inspect and ensure local services LiTT depends on.
 *
 *   litt services                  — status table (probe only, never starts)
 *   litt services ensure [id...]   — ensure services are running
 *                                    (default: all auto-ensure services;
 *                                    `litt-bridge` only when named or
 *                                    LITT_ENSURE_BRIDGE=1)
 *   litt services ensure --all     — every registered service, including
 *                                    non-auto ones like litt-bridge
 *
 * This command is the human-facing surface of the shared service
 * manager (src/lib/services/). Startup scripts and scheduled tasks are
 * expected to converge on `litt services ensure` (or the manager API)
 * rather than growing their own launchers.
 */

import { fail, header, label, value, c } from "../lib/utils.js";
import { getService, listServices } from "../lib/services/registry.js";
import {
  ensureService,
  probeAllServices,
  type ServiceId,
} from "../lib/services/index.js";
import type { RuntimeSession } from "../lib/runtime-session.js";

const STATE_GLYPH: Record<string, string> = {
  healthy: value("up", c.green),
  started: value("started", c.green),
  starting: value("starting", c.yellow),
  "in-flight": value("in-flight", c.dim),
  cooldown: value("cooldown", c.yellow),
  unsupported: value("unsupported", c.dim),
  guarded: value("guarded", c.dim),
  disabled: value("disabled", c.dim),
  unavailable: value("down", c.red),
};

function printStatus(): Promise<number> {
  return probeAllServices().then((entries) => {
    header("Local Services");
    for (const entry of entries) {
      const state = entry.healthy ? value("up", c.green) : value("down", c.red);
      const auto = entry.autoEnsure ? "" : ` ${c.dim}(manual)${c.reset}`;
      console.log(`${label(entry.id + ":")} ${state}${auto}`);
      console.log(`  ${c.dim}${entry.requiredFor}${c.reset}`);
      console.log(`  ${c.dim}${entry.detail}${c.reset}`);
      if (!entry.platformSupported) {
        console.log(`  ${c.dim}not manageable on ${process.platform}${c.reset}`);
      }
    }
    return entries.every((e) => e.healthy || !e.platformSupported) ? 0 : 1;
  });
}

async function printEnsure(ids: ServiceId[], all: boolean): Promise<number> {
  header("Ensuring Services");
  let worst = 0;
  const targets = all
    ? listServices().map((s) => s.id as ServiceId)
    : ids.length > 0
      ? ids
      : listServices().filter((s) => s.autoEnsure).map((s) => s.id as ServiceId);

  for (const id of targets) {
    const service = getService(id);
    if (!service) {
      fail(`unknown service '${id}' — known: ${listServices().map((s) => s.id).join(", ")}`);
      worst = 1;
      continue;
    }
    const result = await ensureService(id);
    const glyph = STATE_GLYPH[result.state] ?? result.state;
    console.log(`${label(service.title + ":")} ${glyph} ${c.dim}(${result.elapsedMs}ms)${c.reset}`);
    console.log(`  ${c.dim}${result.detail}${c.reset}`);
    if (result.state === "unavailable" || result.state === "cooldown" || result.state === "unsupported") {
      worst = 1;
    }
  }
  return worst;
}

export async function servicesCommand(args: string[], _session?: RuntimeSession): Promise<number> {
  const sub = args[0];

  if (!sub || sub === "status") {
    if (args.includes("--help") || args.includes("-h")) {
      console.log("litt services [status|ensure [id...] [--all]]");
      return 0;
    }
    return printStatus();
  }

  if (sub === "ensure") {
    const rest = args.slice(1).filter((a) => a !== "--all");
    const all = args.includes("--all");
    const ids = rest.filter((a): a is ServiceId => getService(a) !== null);
    const unknown = rest.filter((a) => getService(a) === null);
    for (const u of unknown) {
      fail(`unknown service '${u}' — known: ${listServices().map((s) => s.id).join(", ")}`);
    }
    if (unknown.length > 0 && ids.length === 0 && !all) return 1;
    return printEnsure(ids, all);
  }

  fail(`unknown services subcommand: ${sub}`);
  console.error(`${c.dim}usage: litt services [status|ensure [id...] [--all]]${c.reset}`);
  return 1;
}
