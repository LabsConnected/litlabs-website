// A genuine orphan (parent gone) must stop as a tree and restart from its
// persisted command line.
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, unlinkSync } from "node:fs";
import net from "node:net";
import path from "node:path";

const pidsFile = new URL("./orphan-pids.txt", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const fixture = path.resolve(import.meta.dirname, "fixture-tree.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const listening = () => new Promise((resolve) => {
  const s = net.connect({ host: "127.0.0.1", port: 8888 });
  s.on("connect", () => { s.destroy(); resolve(true); });
  s.on("error", () => resolve(false));
});

try { unlinkSync(pidsFile); } catch {}
// Launcher exits after spawning, so the fixture's parent pid is dead.
const launcher = `
const { spawn } = require("node:child_process");
const c = spawn(process.execPath, [${JSON.stringify(fixture)}, ${JSON.stringify(pidsFile)}], { detached: true, stdio: "ignore", windowsHide: true });
c.unref();
setTimeout(() => process.exit(0), 400);
`;
spawnSync(process.execPath, ["-e", launcher], { timeout: 20_000 });
for (let i = 0; i < 50; i++) { if (await listening()) break; await sleep(100); }
const [parent, child] = readFileSync(pidsFile, "utf8").trim().split(/\s+/).map(Number);

const stop = spawnSync(process.execPath, ["dist/index.js", "nexus", "stop", String(parent), "--yes", "--force"], { encoding: "utf8", timeout: 180_000 });
await sleep(600);
console.log(`orphan parent=${parent} child=${child}`);
console.log(`stop exit=${stop.status} parentAlive=${alive(parent)} childAlive=${alive(child)} listening=${await listening()}`);
console.log(stop.stdout.split("\n").filter((l) => /orphaned|identity|tree|force-killed|stopped/.test(l)).join("\n"));

const cwd = path.resolve(import.meta.dirname, "..", "..", "packages", "litt-cli");
const restart = spawnSync(
  process.execPath,
  ["dist/index.js", "nexus", "restart", String(parent), "--yes", "--cwd", cwd, "--env", "LITT_TEST_MARK=marker-1"],
  { encoding: "utf8", timeout: 180_000 },
);
const beforeRestart = readFileSync(pidsFile, "utf8");
for (let i = 0; i < 50; i++) {
  if (readFileSync(pidsFile, "utf8") !== beforeRestart) break;
  await sleep(100);
}
const after = readFileSync(pidsFile, "utf8").trim().split(/\s+/);
const envMark = after[2] ?? "";
const newParent = Number(after[0]);
const actualArgv = spawnSync("powershell.exe", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${newParent}").CommandLine`], { encoding: "utf8" }).stdout.trim();
const argvPreserved = /fixture-tree\.mjs/.test(actualArgv) && /orphan-pids\.txt/.test(actualArgv);
console.log(`restart exit=${restart.status} listening=${await listening()} envMarker=${envMark} newPid=${newParent} alive=${alive(newParent)}`);
console.log(restart.stdout.split("\n").filter((l) => /restart|stopped|working directory|env:/.test(l)).join("\n"));
console.log(`actualArgv=${actualArgv}`);
console.log(`argvPreserved=${argvPreserved}`);
console.log(`envValueHidden=${!restart.stdout.includes("marker-1")}`);

const ps = spawnSync("powershell.exe", ["-NoProfile", "-Command", "Get-NetTCPConnection -LocalPort 8888 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess"], { encoding: "utf8" });
for (const pid of ps.stdout.trim().split(/\s+/).filter(Boolean).map(Number)) {
  spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"]);
}
const envOk = envMark === "marker-1" && !restart.stdout.includes("marker-1");
process.exit(
  stop.status === 0 && restart.status === 0 && !alive(parent) && !alive(child) && envOk && argvPreserved
    ? 0
    : 1,
);
