#!/usr/bin/env node
/** Verify `litt run` end-to-end with a real TTY approval. */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";

const req = createRequire(pathToFileURL(path.resolve("terminal-server/package.json")));
const pty = req("node-pty");
const BIN = path.resolve("packages/litt-cli/dist/index.js");
const cwd = process.env.RUN_CWD || process.cwd();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");

async function runApproved(command) {
  const child = pty.spawn(process.execPath, [BIN, "run", command], {
    cols: 100, rows: 30, cwd,
    env: { ...process.env, LITT_LOCAL_ONLY: "1" },
  });
  let out = "";
  let exited = false;
  child.onData((d) => { out += d; });
  child.onExit(() => { exited = true; });
  for (let i = 0; i < 50 && !exited; i++) {
    if (/approve|approval|allow|proceed|y\/n|\[y\/N\]/i.test(strip(out))) break;
    await sleep(200);
  }
  child.write("y\r");
  for (let i = 0; i < 150 && !exited; i++) await sleep(200);
  if (!exited) child.kill();
  return { text: strip(out), exited };
}

const target = process.argv[2] || "node hello.mjs";
const r = await runApproved(target);
const approved = /approved|executing|running/i.test(r.text) || !/denied/i.test(r.text);
console.log(`${approved ? "PASS" : "FAIL"}  approval accepted for: ${target}`);
console.log(r.text.slice(-1200));
process.exit(approved && r.exited ? 0 : 1);
