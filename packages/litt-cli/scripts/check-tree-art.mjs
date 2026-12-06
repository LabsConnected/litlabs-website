import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../src/ink/litt-tree.tsx", import.meta.url), "utf8");
const GLYPH = { "#": "█", "+": "█", o: "▪", T: "█", " ": " ", ".": " " };
for (const name of ["TREE_HERO", "TREE_COMPACT", "TREE_MARK", "TREE_NANO"]) {
  const m = src.match(new RegExp("export const " + name + "[^=]*= \\[([\\s\\S]*?)\\];"));
  const rows = [...m[1].matchAll(/"([^"]*)"/g)].map((x) => x[1]);
  console.log(`=== ${name} ===`);
  for (const r of rows) console.log(r.split("").map((c) => GLYPH[c] ?? "?").join(""));
  console.log("");
}
