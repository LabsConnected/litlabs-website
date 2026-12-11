// Verify the installed cockpit answers `/nexus` read-only and still exits cleanly.
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import path from "node:path";

const repo = path.resolve(import.meta.dirname, "..", "..");
const req = createRequire(pathToFileURL(path.join(repo, "terminal-server", "package.json")));
const pty = req("node-pty");

const child = pty.spawn(process.execPath, ["dist/index.js"], {
  cols: 120,
  rows: 40,
  cwd: path.join(repo, "packages", "litt-cli"),
  env: { ...process.env, LITT_LOCAL_ONLY: "1", LITT_PERF: "0", TERM: "xterm-256color" },
});

let out = "";
let sent = false;
let exited = false;
child.onData((d) => {
  out += d;
  if (!sent && /What do you want to build\?/.test(out)) {
    sent = true;
    setTimeout(() => child.write("/nexus"), 400);
    setTimeout(() => child.write("\r"), 700);
  }
  if (sent && !exited && /NEXUS/i.test(out) && /\b(STOP|KEEP|ON-DEMAND)\b/.test(out)) {
    exited = true;
    setTimeout(() => child.write("/exit"), 500);
    setTimeout(() => child.write("\r"), 900);
  }
});
child.onExit(({ exitCode }) => {
  console.log(`exit=${exitCode}`);
  console.log(`saw_nexus_summary=${/NEXUS/i.test(out)}`);
  console.log(`saw_verdicts=${/\b(STOP|KEEP|ON-DEMAND)\b/.test(out)}`);
  process.exit(exitCode === 0 && sent && /NEXUS/i.test(out) ? 0 : 1);
});
setTimeout(() => {
  console.log("timeout: cockpit never exited");
  console.log(out.slice(-800));
  child.kill();
  process.exit(2);
}, 60_000);
