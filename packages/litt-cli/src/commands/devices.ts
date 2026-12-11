/**
 * `litt devices` — registered machines and four independent health probes.
 *
 * The cockpit has had `/devices` for a while, but the CLI never registered
 * a top-level `devices` command: `litt devices` only appeared to exist
 * because the auth gate fired before dispatch and printed "Authentication
 * required". Once signed in it said "Unknown command: devices". This
 * command is the terminal equivalent of the cockpit view — same registry,
 * same probes, same separation of connection / execution / filesystem /
 * inference.
 *
 * Read-only: probes are echo + pwd/read on each device; nothing is written.
 */

import { header, c } from "../lib/utils.js";
import { loadDeviceRegistry } from "../lib/device-registry.js";
import { probeDevice, type DeviceHealth } from "../lib/device-bridge.js";
import { formatDeviceHealth } from "../lib/cross-device-lane.js";

export async function devicesCommand(args: string[]): Promise<number> {
  const json = args.includes("--json");
  const registry = loadDeviceRegistry();

  if (!json) {
    header("LiTT Devices");
    console.log(`${c.dim}Probing ${registry.devices.length} registered device(s), read-only…${c.reset}`);
  }

  const healths: DeviceHealth[] = await Promise.all(
    registry.devices.map((device) => probeDevice(device)),
  );

  if (json) {
    console.log(
      JSON.stringify(
        {
          localId: registry.localId,
          thisProcessRunsOn: registry.localId === "pc" ? "Windows PC" : "Android phone",
          devices: healths,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  for (const health of healths) {
    console.log("");
    console.log(formatDeviceHealth(health));
  }

  console.log("");
  console.log(
    `${c.dim}connection, execution, filesystem and inference are probed independently — ` +
      `a reachable model endpoint never implies a reachable repository.${c.reset}`,
  );
  console.log(
    `${c.dim}this process runs on: ${registry.localId === "pc" ? "Windows PC" : "Android phone"}${c.reset}`,
  );
  return 0;
}
