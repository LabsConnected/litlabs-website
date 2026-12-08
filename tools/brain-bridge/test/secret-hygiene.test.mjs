import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const BRIDGE_DIR = join(ROOT, "tools", "brain-bridge");

const PATTERNS = [
  { name: "JWT", re: /eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/ },
  { name: "shared secret assignment", re: /BRIDGE_SECRET\s*=\s*["']?[A-Fa-f0-9]{32,}/ },
  { name: "access client secret", re: /CF-Access-Client-Secret["']?\s*:\s*["'][A-Za-z0-9_-]{20,}/i },
  { name: "service token secret", re: /client_secret["']?\s*:\s*["'][A-Za-z0-9_-]{24,}/ },
];

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(mjs|js|json|md|ps1|yml|yaml|ts)$/.test(entry)) out.push(full);
  }
  return out;
}

test("no credential-shaped values are committed with the bridge", () => {
  const files = [
    ...walk(BRIDGE_DIR),
    join(ROOT, "n8n", "workflows", "09-brain-connection-proof.json"),
    join(ROOT, "n8n", "workflows", "10-agent-dispatch.json"),
    join(ROOT, ".devin", "BRAIN-BRIDGE-STATUS-2026-12-06.md"),
    join(ROOT, ".devin", "tasks", "TASK-BRAIN-001.md"),
  ];

  const hits = [];
  for (const file of files) {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const { name, re } of PATTERNS) {
      if (re.test(text)) hits.push(`${file.replace(ROOT, "<repo>")} matched ${name}`);
    }
  }
  assert.deepEqual(hits, []);
});

test("no secret-bearing files are stored under the bridge directory", () => {
  const offenders = walk(BRIDGE_DIR).filter((file) =>
    /(?:^|[\\/])(?:bridge\.secret|tunnel\.token|access-token\.json|health\.json)$/.test(file),
  );
  assert.deepEqual(offenders, []);
});
