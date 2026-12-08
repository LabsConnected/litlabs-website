#!/usr/bin/env node
/**
 * Brain Bridge entrypoint.
 *
 *   node tools/brain-bridge/server.mjs
 *
 * Refuses to start unless both auth layers are configured (see lib/config.mjs).
 * Bind and upstream stay loopback-only. Stop the process (or the scheduled task
 * / service that runs it) to kill the bridge.
 */

import { pathToFileURL } from "node:url";
import { loadConfig } from "./lib/config.mjs";
import { createBridgeServer } from "./lib/proxy.mjs";

export function startBridge(env = process.env, deps = {}) {
  const config = loadConfig(env);
  const server = createBridgeServer(config, deps);

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.bindPort, config.bindHost, () => {
      const address = server.address();
      const line = {
        ts: new Date().toISOString(),
        event: "bridge_started",
        host: address.address,
        port: address.port,
        upstream: config.upstream,
        models: config.allowedModels,
        access_team: config.accessTeamDomain,
        max_concurrent_inference: config.maxConcurrentInference ?? 1,
        max_queue: config.maxQueue,
      };
      process.stdout.write(`${JSON.stringify(line)}\n`);
      resolve({ server, config });
    });
  });
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  startBridge()
    .then(({ server }) => {
      let stopping = false;
      const stop = (signal) => {
        if (stopping) return;
        stopping = true;
        process.stdout.write(
          `${JSON.stringify({ ts: new Date().toISOString(), event: "bridge_stopping", signal })}\n`,
        );
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 5000).unref();
      };
      process.on("SIGINT", () => stop("SIGINT"));
      process.on("SIGTERM", () => stop("SIGTERM"));
    })
    .catch((error) => {
      process.stderr.write(`[brain-bridge] refused to start: ${error.message}\n`);
      process.exit(1);
    });
}
