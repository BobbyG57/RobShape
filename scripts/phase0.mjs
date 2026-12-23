// Phase 0 bench: runs a real STEP part through RobShape's kernel the way the app does
// (Import feature -> features -> STEP), and writes the results for an independent check in FreeCAD.
// Usage: node scripts/phase0.mjs <part.step> <outDir>
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as R from 'replicad';
import opencascade from 'replicad-opencascadejs';
import { init, rebuild, readStep, cylinderOf } from '../src/kernel/kernel.js';

const [, , file, out = '/tmp/p0/out'] = process.argv;
mkdirSync(out, { recursive: true });
const require = createRequire(import.meta.url);
await init(opencascade, readFileSync(require.resolve('replicad-opencascadejs/wasm')));

const report = { file, checks: [] };
const log = (name, ok, detail) => { report.checks.push({ name, ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + JSON.stringify(detail) : '')); };
const bb = (s) => s.boundingBox.bounds;
const size = (s) => { const [a, b] = bb(s); return b.map((v, i) => v - a[i]); };
const vol = (s) => R.measureVolume(s);

const read = readStep(readFileSync(file));
const imports = new Map([['F', read]]);
const imp = { id: 'im', type: 'import', name: 'Import 1', file: 'F', fileName: file };
const base = rebuild([imp], { imports });
if (!base.status.im.ok) { log('import', false, base.status.im); process.exit(1); }
// the part under test: the biggest solid in the file
const bodies = base.bodies.map((b) => ({ b, v: vol(b.shape) })).sort((x, y) => y.v - x.v);
const part = bodies[0].b;
const P = part.id;
report.part = { name: part.name, solids: base.bodies.length, volume: bodies[0].v, size: size(part.shape), bounds: bb(part.shape), faces: part.shape.faces.length, edges: part.shape.edges.length };
log('import', true, report.part);

const faceIdx = (shape, want) => shape.faces.map((f, i) => ({ f, i })).filter(({ f }) => f.geomType === 'PLANE' && want(f, f.normalAt(f.center)));
const area = (f) => R.measureArea(f);
const run = (name, feats) => {
  const t = Date.now();
  let r;
  try { r = rebuild([imp, ...feats], { imports }); } catch (e) { log(name, false, String(e)); return null; }
  const bad = feats.filter((f) => !r.status[f.id]?.ok).map((f) => `${f.name}: ${r.status[f.id]?.error}`);
  const body = r.bodies.find((b) => b.id === P);
  let valid = false;
  try { valid = body && body.shape.wrapped && new (R.getOC().BRepCheck_Analyzer)(body.shape.wrapped, true, false).IsValid(); } catch { valid = false; }
  const before = vol(part.shape), after = body && vol(body.shape);
  const changed = body && Math.abs(after - before) > 1e-3;
  const ok = !bad.length && valid && changed;
  log(name, ok, { errors: bad, warnings: feats.map((f) => r.status[f.id]?.warning).filter(Boolean), valid, changed, volume: body && vol(body.shape), faces: body?.shape.faces.length, ms: Date.now() - t });
  return ok ? r : null;
};

const [[x0, y0, z0], [x1, y1, z1]] = bb(part.shape);
const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;

// 1. Fillet where faces intersect: every edge of the top rim face (the biggest upward flat face at the top),
//    which meets walls, ribs and existing fillets; then the bottom face. Smaller sizes are tried if one fails.
const edgesOf = (face) => part.shape.edges.map((e, i) => ({ e, i })).filter(({ e }) => face.f.edges.some((x) => x.isSame(e))).map(({ i }) => ({ b: P, e: i }));
const rim = faceIdx(part.shape, (f, n) => n.z > 0.99).sort((a, b) => b.f.center.z - a.f.center.z || area(b.f) - area(a.f))[0];
const bottom = faceIdx(part.shape, (f, n) => n.z < -0.99).sort((a, b) => a.f.center.z - b.f.center.z || area(b.f) - area(a.f))[0];
let fillet = null;
report.filletFaces = {};
// sharp edges picked by FreeCAD (sharp.json, one flat face's non-tangent edges next to existing fillets), matched by midpoint
try {
  const { mids } = JSON.parse(readFileSync(`${out}/sharp.json`, 'utf8'));
  const refs = mids.map((m) => part.shape.edges.findIndex((e) => { const p = e.pointAt(0.5); return Math.hypot(p.x - m[0], p.y - m[1], p.z - m[2]) < 1e-5; }));
  if (refs.every((i) => i >= 0)) for (const r of [1, 0.5]) {
    const f = { id: 'fi', type: 'fillet', name: `Fillet R${r} on ${refs.length} sharp edges of one face, next to existing fillets`, radius: r, edges: refs.map((e) => ({ b: P, e })) };
    if (!fillet && run(f.name, [f])) fillet = f;
    if (r !== 0.5) continue;
    // each sharp edge on its own at R0.5, compared with FreeCAD on the same edges
    const single = refs.map((e) => { try { const r = rebuild([imp, { id: 'f1', type: 'fillet', name: 'one', radius: 0.5, edges: [{ b: P, e }] }], { imports }); const b = r.bodies.find((x) => x.id === P); return !!(r.status.f1.ok && new (R.getOC().BRepCheck_Analyzer)(b.shape.wrapped, true, false).IsValid()); } catch { return false; } });
    const fc = JSON.parse(readFileSync(`${out}/sharp.json`, 'utf8')).single || [];
    report.singleEdgeFillets = { robshape: single.filter(Boolean).length, freecad: fc.filter(Boolean).length, of: single.length, onlyFreeCAD: single.map((v, i) => !v && fc[i]).filter(Boolean).length };
    log('Single-edge R0.5 fillets on the sharp edges (RobShape vs FreeCAD)', report.singleEdgeFillets.robshape >= report.singleEdgeFillets.freecad, report.singleEdgeFillets);
  } else log('match sharp edges', false, refs);
} catch { /* no sharp.json */ }
for (const [where, fc] of [['top rim', rim], ['bottom', bottom]]) for (const r of [1, 0.5]) {
  if (fillet || !fc) continue;
  report.filletFaces[where] = { x: fc.f.center.x, y: fc.f.center.y, z: fc.f.center.z };
  const f = { id: 'fi', type: 'fillet', name: `Fillet R${r} on the ${edgesOf(fc).length} edges of the ${where} face`, radius: r, edges: edgesOf(fc) };
  if (run(f.name, [f])) fillet = f;
}

// 2. Boolean: a second body (a 30 mm cube over one corner, cutting through walls and fillets) subtracted from the part
const cut = [
  { id: 'skb', type: 'sketch', name: 'Cutter sketch', plane: 'XY', offset: z1 - 15, ents: [{ id: 'r', t: 'rect', p: [[x1 - 15, cy - 15], [x1 + 15, cy + 15]] }] },
  { id: 'exb', type: 'extrude', name: 'Cutter', sketch: 'skb', depth: 30, op: 'new' },
  { id: 'bo', type: 'boolean', name: 'Boolean subtract', op: 'subtract', targets: [P], tools: ['exb'] },
];
run('Boolean subtract (30 mm cube over the top edge)', cut);

// 3. Shell: remove the topmost upward flat face, 1 mm walls inward
const topF = faceIdx(part.shape, (f, n) => n.z > 0.99).sort((a, b) => b.f.center.z - a.f.center.z || area(b.f) - area(a.f))[0];
const botF = faceIdx(part.shape, (f, n) => n.z < -0.99).sort((a, b) => a.f.center.z - b.f.center.z || area(b.f) - area(a.f))[0];
let shell = null;
for (const [where, fc] of [['top', topF], ['bottom', botF]]) for (const t of [1, 0.5]) for (const outward of [false, true]) {
  if (shell || !fc) continue;
  const s = { id: 'sh', type: 'shell', name: `Shell ${t} mm ${outward ? 'outward' : 'inward'} (${where} face removed)`, thickness: t, side: outward ? 'out' : 'in', faces: [{ b: P, f: fc.i }] };
  if (run(s.name, [s])) shell = s;
}
const xyz = (v) => v && { x: v.x, y: v.y, z: v.z };
report.shellFaces = { top: xyz(topF?.f.center), bottom: xyz(botF?.f.center) };
shell = shell || { id: 'sh', type: 'shell', name: 'Shell 1 mm (top face removed)', thickness: 1, faces: topF ? [{ b: P, f: topF.i }] : [] };

// 4. A known dimension added as real geometry: a Ø10.000 mm hole straight through the part at its centre
const hole = [
  { id: 'skh', type: 'sketch', name: 'Hole sketch', plane: 'XY', offset: z0 - 1, ents: [{ id: 'c', t: 'circle', c: [cx, cy], r: 5 }] },
  { id: 'exh', type: 'extrude', name: 'Hole Ø10 through', sketch: 'skh', depth: z1 - z0 + 2, op: 'remove' },
];
// everything on the same part, in order: fillet -> boolean -> shell -> hole
const all = [...(fillet ? [fillet] : []), ...cut, shell, ...hole];
const fin = run('All edits on the same part (fillet, boolean, shell, hole)', all) || run('Edits that still build together (boolean, hole)', [...cut, ...hole]);

// 5. Change existing dimensions (direct edits): an existing round hole 1 mm bigger, then the top face 1 mm higher.
//    Face references are indices into the part as it is before each feature, like the app's picks.
{
  const holes = part.shape.faces.map((f, i) => ({ f, i })).filter(({ f }) => f.geomType === 'CYLINDRE' && cylinderOf(f).hole);
  let hole = null;
  for (const { i } of holes) {
    const r = rebuild([imp, { id: 'h', type: 'moveFace', name: 'probe', mode: 'offset', distance: -0.5, faces: [{ b: P, f: i }] }], { imports });
    if (r.status.h.ok) { hole = { i, d: 2 * cylinderOf(part.shape.faces[i]).r }; break; }
  }
  const feats = [];
  if (hole) feats.push({ id: 'mh', type: 'moveFace', name: `Hole Ø${hole.d.toFixed(3)} -> Ø${(hole.d + 1).toFixed(3)}`, mode: 'offset', distance: -0.5, faces: [{ b: P, f: hole.i }] });
  const mid = rebuild([imp, ...feats], { imports }).bodies.find((b) => b.id === P).shape;
  const c0 = topF && topF.f.center;
  const ti = c0 ? mid.faces.findIndex((f) => f.geomType === 'PLANE' && Math.hypot(f.center.x - c0.x, f.center.y - c0.y, f.center.z - c0.z) < 1e-6) : -1;
  if (ti >= 0) feats.push({ id: 'mt', type: 'moveFace', name: 'Top face up 1 mm', mode: 'offset', distance: 1, faces: [{ b: P, f: ti }] });
  report.direct = { hole, holeCandidates: holes.length };
  const r = run('Direct edits: ' + feats.map((f) => f.name).join(', '), feats);
  if (r) {
    const body = r.bodies.find((b) => b.id === P);
    report.direct.volume = vol(body.shape);
    report.direct.size = size(body.shape);
    const blob = R.exportSTEP([{ shape: body.shape, name: part.name }]);
    writeFileSync(`${out}/direct.step`, new Uint8Array(await blob.arrayBuffer()));
  }
}

// export what built, plus the untouched import, as STEP
const write = (name, shape) => { const blob = R.exportSTEP([{ shape, name }]); return blob.arrayBuffer().then((a) => { writeFileSync(`${out}/${name}.step`, new Uint8Array(a)); return `${out}/${name}.step`; }); };
report.exports = {};
report.exports.unchanged = await write('unchanged', part.shape);
if (fin) {
  const body = fin.bodies.find((b) => b.id === P);
  report.edited = { volume: vol(body.shape), size: size(body.shape), bounds: bb(body.shape) };
  report.exports.edited = await write('edited', body.shape);
}
// re-import in RobShape: sizes must come back exactly
for (const [k, p] of Object.entries(report.exports)) {
  const back = readStep(readFileSync(p));
  const s = [...back.solids.values()][0].shape;
  if (k === 'edited' && !report.edited) continue;
  const want = k === 'unchanged' ? report.part.size : report.edited.size;
  const got = size(s);
  const err = Math.max(...got.map((v, i) => Math.abs(v - want[i])));
  log(`RobShape re-import of ${k} export keeps size`, err < 1e-6, { got, maxErr: err });
}
writeFileSync(`${out}/robshape-report.json`, JSON.stringify(report, null, 2));
