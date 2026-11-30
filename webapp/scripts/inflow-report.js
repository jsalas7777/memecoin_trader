// How each inflow state and signal did afterwards, from data/flowlog.jsonl (written by server.js).
//   node scripts/inflow-report.js [path/to/flowlog.jsonl]
// Samples of the same coin 30s apart overlap heavily, so "n" overstates how much independent
// evidence there is. The "coins" column counts distinct coins. The halves split the log by time:
// a signal that only works in one half is probably noise.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const file = process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "data", "flowlog.jsonl");
const S = [];
for await (const line of readline.createInterface({ input: fs.createReadStream(file) })) {
  if (!line.trim()) continue;
  const s = JSON.parse(line);
  if (s.ret?.[5] != null) S.push(s);
}
S.sort((a, b) => a.t - b.t);
if (!S.length) { console.log("no scored samples yet"); process.exit(0); }
const mid = S[Math.floor(S.length / 2)].t;

const med = (x) => { const y = [...x].sort((a, b) => a - b); return y[Math.floor(y.length / 2)]; };
const p = (v) => `${v >= 0 ? "+" : ""}${(v * 100).toFixed(0)}%`.padStart(5);
const sh = (x, f) => `${((x.filter(f).length / x.length) * 100).toFixed(0)}%`.padStart(4);
function line(name, L) {
  if (L.length < 20) { console.log(`${name.padEnd(34)} n ${String(L.length).padStart(6)}  (too few)`); return; }
  const r5 = L.map((s) => s.ret[5]), r15 = L.map((s) => s.ret[15] ?? s.ret[5]);
  const h1 = L.filter((s) => s.t < mid), h2 = L.filter((s) => s.t >= mid);
  const up = (A) => (A.length >= 10 ? sh(A.map((s) => s.ret[5]), (v) => v > 0) : "  – ");
  console.log(`${name.padEnd(34)} n ${String(L.length).padStart(6)} coins ${String(new Set(L.map((s) => s.mint)).size).padStart(5)}` +
    ` | up5 ${sh(r5, (v) => v > 0)} med5 ${p(med(r5))} med15 ${p(med(r15))}` +
    ` | peak+30% ${sh(L, (s) => s.peak >= 0.3)} fell-30% ${sh(L, (s) => s.trough <= -0.3)}` +
    ` | halves ${up(h1)} → ${up(h2)}`);
}

console.log(`${S.length} samples, ${new Date(S[0].t).toISOString()} → ${new Date(S.at(-1).t).toISOString()}\n`);
line("ALL", S);
console.log("\nby state");
for (const st of ["building", "spike", "selling", "mixed", "quiet"]) line(st, S.filter((s) => s.st === st));
console.log("\nbuilding by breadth");
for (const br of ["broad", "normal", "concentrated"]) line(`building + ${br}`, S.filter((s) => s.st === "building" && s.br === br));
console.log("\nsignals");
for (let k = 0; k <= 5; k++) line(`steady ${k}/5`, S.filter((s) => s.steady === k));
line("absorbed", S.filter((s) => s.ab));
line("not absorbed, net60 >= 1", S.filter((s) => !s.ab && s.net60 >= 1));
const buckets = (key, cuts) => cuts.forEach((lo, i) => { const hi = cuts[i + 1] ?? Infinity; line(`${key} ${lo}–${hi}`, S.filter((s) => s[key] != null && s[key] >= lo && s[key] < hi)); });
buckets("ratio", [0, 1, 3, 10, 20]);
buckets("net10", [-Infinity, 0, 1.5, 3, 6]);
buckets("top5", [0, 0.3, 0.6]);
buckets("seen", [0, 120, 600, 1200]);
buckets("mc0", [0, 10_000, 30_000, 100_000, 1_000_000]);
