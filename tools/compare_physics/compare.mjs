#!/usr/bin/env node
// Plays the same drops in Godot (headless) and in blood/physics (wasm) and compares them. Godot has the
// outlines as drawn, blood the smoothed ones (see gen_physics_shapes.py), so expect piles to differ a little.
//
//   tools/compare_physics/build.sh /tmp/sim.wasm
//   node tools/compare_physics/compare.mjs /tmp/sim.wasm --project DIR   # both engines
//   node tools/compare_physics/compare.mjs /tmp/sim.wasm --bench         # wasm step times only
//   node tools/compare_physics/compare.mjs /tmp/sim.wasm --before OLD.wasm OLD.json
//
// The last one compares two builds of blood/physics, to see what new art does to the piles. Make
// OLD.wasm with the older checkout's build.sh and OLD.json with its gen_physics_shapes.py --json.
//
// The Godot half needs `godot` 4.7 on PATH, and in DIR a checkout from before the Godot game was
// removed from this repository, imported with `godot --headless --path DIR --import`. It runs in
// several Godot processes at once, to finish in about a minute. --keep keeps Godot's output.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const root = flag("--project");
const FLOOR = 1264;

// ---------- blood ----------
async function load(file) {
  const { instance } = await WebAssembly.instantiate(readFileSync(file), { env: { env_now: () => performance.now() } });
  instance.exports.__wasm_call_ctors();
  return instance.exports;
}
const sim = await load(args[0]);

function runBlood({ spawns, steps }, wasm = sim) {
  const n = spawns.length, maxEvents = 20000;
  const sizes = [n * 8 * 4, steps * n * 7 * 4, maxEvents * 5 * 4, steps * 8];
  const at = sizes.map((s) => wasm.blood_alloc(s, 16) >>> 0);
  if (at.some((p) => p === 0)) throw new Error("out of wasm memory");
  new Float32Array(wasm.memory.buffer, at[0], n * 8).set(spawns.flat());
  const count = wasm.sim_run(at[0], n * 8, steps, at[1], steps * n * 7, at[2], maxEvents * 5, at[3], steps);
  const mem = wasm.memory.buffer;
  const flat = new Float32Array(mem, at[1], steps * n * 7).slice();
  const ev = new Float32Array(mem, at[2], count * 5).slice();
  const times = new Float64Array(mem, at[3], steps).slice();
  at.forEach((p, i) => wasm.blood_free(p, sizes[i]));
  const states = [];
  for (let s = 0; s < steps; s++) {
    const alive = spawns.filter((r) => r[0] <= s).length;
    states.push(Array.from({ length: alive }, (_, i) => Array.from(flat.subarray((s * n + i) * 7, (s * n + i + 1) * 7))));
  }
  const events = Array.from({ length: count }, (_, i) => Array.from(ev.subarray(i * 5, i * 5 + 5)));
  return { states, events, times };
}

// ---------- scenarios ----------
function random(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const HALF_W = [32.5, 43, 56.9, 69.3, 64.8, 95.8, 119.7, 161, 160.6];
function drops(seed, count, tiers, every) {
  const r = random(seed);
  return Array.from({ length: count }, (_, i) => {
    const t = tiers[Math.floor(r() * tiers.length)];
    const lo = 82 + HALF_W[t] + 4, hi = 638 - HALF_W[t] - 4;
    return [i * every, t, lo + r() * (hi - lo), 340, 0, (r() - 0.5) * 57.6, 240, (r() - 0.5) * 4];
  });
}
const scenarios = [];
for (let t = 0; t < 9; t++) scenarios.push({ name: `drop ${t}`, steps: 720, spawns: [[0, t, 360, 340, 0, 0, 240, 0]] });
for (const t of [0, 1, 3, 4, 7]) scenarios.push({ name: `tumble ${t}`, steps: 960, spawns: [[0, t, 300, 340, 0.6, 60, 240, 2]] });
for (let seed = 1; seed <= 12; seed++) scenarios.push({ name: `pile of 25, seed ${seed}`, steps: 2400, spawns: drops(seed, 25, [0, 1, 1, 2, 2, 3, 3, 4], 50) });
scenarios.push({ name: "tall stack", steps: 1200, spawns: [[0, 7, 360, 1100, 0, 0, 0, 0], [60, 4, 360, 850, 0, 0, 0, 0], [120, 3, 360, 650, 0, 0, 0, 0], [180, 2, 360, 500, 0, 0, 0, 0]] });

// ---------- measures ----------
let shapes = null;
function pieces(tier, [x, y, a], who) {
  const c = Math.cos(a), s = Math.sin(a);
  const t = shapes[tier];
  if (t.circle) return [{ x, y, r: t.circle }];
  return (who === "godot" ? t.drawn : t.hulls).map((h) => ({ pts: h.map(([px, py]) => [x + c * px - s * py, y + s * px + c * py]) }));
}
const span = (p, nx, ny) => {
  if (p.r) { const d = p.x * nx + p.y * ny; return [d - p.r, d + p.r]; }
  let lo = Infinity, hi = -Infinity;
  for (const [x, y] of p.pts) { const d = x * nx + y * ny; lo = Math.min(lo, d); hi = Math.max(hi, d); }
  return [lo, hi];
};
function depth(p, q) {
  const axes = [];
  for (const h of [p, q]) if (h.pts) h.pts.forEach(([x, y], i) => { const [u, v] = h.pts[(i + 1) % h.pts.length]; axes.push([v - y, x - u]); });
  if (p.r && q.r) axes.push([p.x - q.x, p.y - q.y]);
  else if (p.r) q.pts.forEach(([x, y]) => axes.push([p.x - x, p.y - y]));
  else if (q.r) p.pts.forEach(([x, y]) => axes.push([q.x - x, q.y - y]));
  let best = Infinity;
  for (const [ax, ay] of axes) {
    const l = Math.hypot(ax, ay) || 1, a = span(p, ax / l, ay / l), b = span(q, ax / l, ay / l);
    best = Math.min(best, a[1] - b[0], b[1] - a[0]);
    if (best <= 0) return 0;
  }
  return best;
}
const mass = (t) => Math.max(1, shapes[t].w * shapes[t].h / 1000);
function measure(run, sc, who) {
  const last = run.states.at(-1), tiers = sc.spawns.map((s) => s[1]);
  const placed = last.map((b, i) => pieces(tiers[i], b, who));
  const floorPiece = { pts: [[-100, FLOOR], [900, FLOOR], [900, FLOOR + 80], [-100, FLOOR + 80]] };
  let overlap = 0;
  for (let i = 0; i < placed.length; i++) for (const p of placed[i]) {
    overlap = Math.max(overlap, depth(p, floorPiece));
    for (let j = i + 1; j < placed.length; j++) for (const q of placed[j]) overlap = Math.max(overlap, depth(p, q));
  }
  const energy = (s) => s.reduce((e, b, i) => e + 0.5 * mass(tiers[i]) * (b[3] ** 2 + b[4] ** 2), 0);
  const top = Math.min(...placed.flat().map((p) => span(p, 0, 1)[0]));
  // first step from which every body stays below 5 px/s
  let settled = run.states.length;
  while (settled > 0 && run.states[settled - 1].every((b) => Math.hypot(b[3], b[4]) < 5)) settled--;
  const after = sc.spawns.at(-1)[0];
  return { top, overlap, energy: energy(last), settle: (settled - after) / 120, asleep: last.filter((b) => b[6]).length };
}
/** Highest point after the first impact, above the final rest height. */
function bounce(run) {
  const ys = run.states.map((s) => s[0][1]), vy = run.states.map((s) => s[0][4]);
  const hit = vy.findIndex((v, i) => i > 0 && v < vy[i - 1] - 50);
  return ys.at(-1) - Math.min(...ys.slice(hit));
}
const f = (x, d = 2) => x.toFixed(d).padStart(9);

// ---------- bench ----------
function bench() {
  console.log("wasm step times under node, 40 bodies dropped one per 10 steps, 3000 steps each");
  for (const [name, tiers] of [["mixed 0-4", [0, 1, 2, 3, 4]], ["all chips", [1]], ["all cupcakes", [4]], ["cakes 7-8", [7, 8]]]) {
    const sc = { steps: 3000, spawns: drops(9, 40, tiers, 10) };
    runBlood(sc);
    const { times, states } = runBlood(sc);
    const busy = Array.from(times).sort((a, b) => a - b);
    const awake = states.filter((s) => s.some((b) => !b[6])).length;
    console.log(`${name.padEnd(26)} median ${f(busy[busy.length >> 1], 3)} ms  p99 ${f(busy[Math.floor(busy.length * 0.99)], 3)} ms  worst ${f(busy.at(-1), 3)} ms  (${awake} of ${busy.length} steps awake)`);
  }
}

/** The pile of world_tests.blood's "the same drops always end the same", hashed the same way. */
function checkSameAsNative() {
  const xs = [150, 420, 300, 560, 230], tiers = [2, 0, 4, 1, 3, 1, 2];
  const spawns = Array.from({ length: 25 }, (_, i) => [i * 50, tiers[i % 7], xs[i % 5], 340, 0, 20, 240, i % 2 ? -1.5 : 1.5]);
  const last = runBlood({ spawns, steps: 25 * 50 + 1200 }).states.at(-1);
  let hash = 14695981039346656037n;
  for (const b of last) for (const bits of new Uint32Array(Float32Array.from(b.slice(0, 3)).buffer)) hash = ((hash ^ BigInt(bits)) * 1099511628211n) & 0xffffffffffffffffn;
  const want = readFileSync(resolve(here, "../../blood/physics/world_tests.blood"), "utf8").match(/assert hash == (\d+)/)[1];
  console.log(`wasm ends the test pile ${String(hash) === want ? "bit for bit like" : "DIFFERENTLY from"} native (${hash})`);
  if (String(hash) !== want) process.exitCode = 1;
}

/** Every scenario's run in Godot, shared out over a few processes, longest first. */
async function runGodot() {
  if (!existsSync(join(root, ".godot/imported"))) throw new Error(`${root} is not imported: run godot --headless --path ${root} --import`);
  const jobs = Array.from({ length: 6 }, () => ({ steps: 0, ids: [] }));
  for (const i of scenarios.keys().toArray().sort((a, b) => scenarios[b].steps - scenarios[a].steps)) {
    const job = jobs.reduce((a, b) => (b.steps < a.steps ? b : a));
    job.steps += scenarios[i].steps;
    job.ids.push(i);
  }
  const runs = [];
  await Promise.all(jobs.map(async ({ ids }, k) => {
    const list = join(tmp, `scenarios${k}.json`), out = join(tmp, `godot${k}.json`);
    writeFileSync(list, JSON.stringify(ids.map((i) => scenarios[i])));
    const child = spawn("godot", ["--headless", "--path", root, "--fixed-fps", "120", "res://tools/compare_physics/godot_runner.tscn", "--", list, out], { stdio: ["ignore", "ignore", "inherit"] });
    const code = await new Promise((done, fail) => child.on("error", fail).on("exit", done));
    if (code !== 0) throw new Error(`godot exited with ${code}`);
    JSON.parse(readFileSync(out)).forEach((run, n) => (runs[ids[n]] = run));
  }));
  return runs;
}

/** How high piles stand and how desserts come to rest, with the shapes before and after a change. */
async function compareBuilds(oldWasm, oldJson) {
  const builds = [["before", await load(oldWasm), JSON.parse(readFileSync(oldJson))], ["after", sim, shapes]];
  const turned = (a) => Math.abs(Math.atan2(Math.sin(a), Math.cos(a))) * 180 / Math.PI;
  console.log("60 piles of 25        top y    spread   overlap px   settle s   contacts");
  for (const [name, wasm, table] of builds) {
    shapes = table;
    const all = Array.from({ length: 60 }, (_, k) => {
      const sc = { steps: 2400, spawns: drops(k + 1, 25, [0, 1, 1, 2, 2, 3, 3, 4], 50) };
      const run = runBlood(sc, wasm);
      return { ...measure(run, sc), contacts: run.events.length };
    });
    const mean = (key) => all.reduce((n, m) => n + m[key], 0) / all.length;
    const spread = Math.sqrt(all.reduce((n, m) => n + (m.top - mean("top")) ** 2, 0) / all.length);
    console.log(`${name.padEnd(16)} ${f(mean("top"), 1)} ${f(spread, 1)}    ${f(Math.max(...all.map((m) => m.overlap)))}  ${f(mean("settle"))}  ${f(mean("contacts"), 0)}`);
  }
  console.log("\n300 drops each, how they come to rest: upright, on the side, upside down (%)");
  for (let t = 0; t < 9; t++) {
    for (const [name, wasm] of builds) {
      const r = random(t + 1), count = [0, 0, 0];
      for (let i = 0; i < 300; i++) {
        const spawn = [0, t, 360, 500, (r() - 0.5) * 6.28, (r() - 0.5) * 200, 240, (r() - 0.5) * 4];
        const a = turned(runBlood({ spawns: [spawn], steps: 1200 }, wasm).states.at(-1)[0][2]);
        count[a < 45 ? 0 : a < 135 ? 1 : 2]++;
      }
      console.log(`tier ${t} ${name.padEnd(8)} ${count.map((n) => f(n / 3, 0)).join("")}`);
    }
  }
}

if (args.includes("--bench")) {
  checkSameAsNative();
  bench();
  process.exit();
}
const tmp = mkdtempSync(join(tmpdir(), "compare-physics-"));
const jsonShapes = join(tmp, "shapes.json");
execFileSync("python3", [join(here, "../gen_physics_shapes.py"), "--check", "--json", jsonShapes]);
shapes = JSON.parse(readFileSync(jsonShapes));
if (args.includes("--before")) {
  await compareBuilds(...args.slice(args.indexOf("--before") + 1));
  process.exit();
}
const godot = await runGodot();
if (args.includes("--keep")) console.log("kept", tmp);

console.log("One dessert               first hit   bounce px   rest y        settle s     path diff px");
scenarios.forEach((sc, i) => {
  if (sc.spawns.length > 1) return;
  const g = godot[i], b = runBlood(sc);
  const G = measure(g, sc, "godot"), B = measure(b, sc, "blood");
  const diff = Math.max(...b.states.map((s, k) => Math.hypot(s[0][0] - g.states[k][0][0], s[0][1] - g.states[k][0][1])));
  console.log(`${sc.name.padEnd(18)} godot ${f(g.events[0][0], 0)}   ${f(bounce(g))}   ${f(g.states.at(-1)[0][1])}   ${f(G.settle)}`);
  console.log(`${"".padEnd(18)} blood ${f(b.events[0][0], 0)}   ${f(bounce(b))}   ${f(b.states.at(-1)[0][1])}   ${f(B.settle)}   ${f(diff)}`);
});
console.log("\nPiles                          top y   overlap px   energy    settle s   asleep   contacts");
const sums = { godot: [0, 0, 0], blood: [0, 0, 0] };
scenarios.forEach((sc, i) => {
  if (sc.spawns.length === 1) return;
  const b = runBlood(sc);
  for (const [who, run] of [["godot", godot[i]], ["blood", b]]) {
    const m = measure(run, sc, who);
    // Godot tells both bodies of a pair, blood tells once
    const begins = run.events.filter((e) => who === "blood" || e[2] < e[1]).length;
    console.log(`${(who === "godot" ? sc.name : "").padEnd(20)} ${who} ${f(m.top, 1)}   ${f(m.overlap)}   ${f(m.energy, 3)}   ${f(m.settle)}   ${String(m.asleep).padStart(3)}/${sc.spawns.length}   ${begins}`);
    if (sc.spawns.length === 25) [m.top, m.overlap, begins].forEach((v, k) => (sums[who][k] += v / 12));
  }
});
for (const who of ["godot", "blood"]) console.log(`mean of 12 piles     ${who} ${f(sums[who][0], 1)}   ${f(sums[who][1])}   contacts ${f(sums[who][2], 0)}`);
console.log("\nSpeed Dessert._on_body_entered sees at the first floor hit, and blood's before/after");
scenarios.slice(0, 9).forEach((sc, i) => {
  const b = runBlood(sc);
  console.log(`${sc.name}: godot ${f(godot[i].events[0][3])}   blood before ${f(b.events[0][3])}, after ${f(b.events[0][4])}`);
});
console.log();
checkSameAsNative();
bench();
