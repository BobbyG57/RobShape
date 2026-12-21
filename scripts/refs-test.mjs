// Stable references (src/kernel/refs.js): fillets, sketches on faces and other picks stay on the same
// face or edge when earlier features change, and report "Missing item" when it is gone.
// Run with `npm run test:refs`.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import opencascade from 'replicad-opencascadejs';
import { init, rebuild } from '../src/kernel/kernel.js';

const require = createRequire(import.meta.url);
await init(opencascade, readFileSync(require.resolve('replicad-opencascadejs/wasm')));

let failed = 0;
const check = (ok, msg) => { console.log((ok ? 'ok   ' : 'FAIL ') + msg); if (!ok) failed++; };
const near = (a, b, tol = 1e-6) => Math.abs(a - b) < tol;

const plate = (depth, extra = []) => [
  { id: 'sk1', type: 'sketch', name: 'Sketch 1', plane: 'XY', offset: 0, ents: [{ id: 'r1', t: 'rect', p: [[-40, -25], [40, 25]] }, ...extra] },
  { id: 'ex1', type: 'extrude', name: 'Extrude 1', sketch: 'sk1', depth, op: 'new' },
];
const edgeWhere = (shape, want) => shape.edges.findIndex((e) => { const p = e.pointAt(0.5); return want([p.x, p.y, p.z], e); });
const faceWhere = (shape, want) => shape.faces.findIndex((f) => want([f.center.x, f.center.y, f.center.z], f));
/** the rounded face a fillet made along an X-direction edge at (y, z) */
const filletAlongX = (shape, y, z) => shape.faces.some((f) => f.geomType === 'CYLINDRE' && Math.abs(f.center.y - y) < 3 && Math.abs(f.center.z - z) < 3);
/** take the references the kernel wrote back (status.fixed), like the editor does */
const adopt = (features, status) => features.map((f) => status[f.id]?.fixed ?? f);

// 1. a reference picked before signatures existed keeps its index and gets a signature
const base = plate(10);
const shape0 = rebuild(base).bodies[0].shape;
const topFront = edgeWhere(shape0, (p, e) => e.geomType === 'LINE' && near(p[1], -25) && near(p[2], 10));
const topBack = edgeWhere(shape0, (p, e) => e.geomType === 'LINE' && near(p[1], 25) && near(p[2], 10));
const vertical = edgeWhere(shape0, (p) => near(p[0], 40) && near(p[1], -25));
const top = faceWhere(shape0, (c, f) => f.geomType === 'PLANE' && near(c[2], 10));
check(topFront >= 0 && topBack >= 0 && vertical >= 0 && top >= 0, `found the picks (edges ${topFront}, ${topBack}, ${vertical}, face ${top})`);
const fillet = { id: 'fi', type: 'fillet', name: 'Fillet 1', radius: 3, edges: [{ b: 'ex1', e: topFront }] };
// picks are made on the model as it is just before the feature, like the editor does
const afterFillet = rebuild([...base, fillet]).bodies[0].shape;
const corner = edgeWhere(afterFillet, (p) => near(p[0], 40) && near(p[1], 25));
const picks = [fillet, { id: 'ch', type: 'chamfer', name: 'Chamfer 1', radius: 2, edges: [{ b: 'ex1', e: corner }] }];
let feats = [...base, ...picks];
let r = rebuild(feats);
check(r.status.fi.ok && r.status.ch.ok, 'legacy fillet and chamfer build');
check(r.status.fi.fixed?.edges[0].s?.k === 'LINE' && r.status.fi.fixed.edges[0].e === topFront, 'legacy reference keeps its index and gains a signature');
feats = adopt(feats, r.status);
r = rebuild(feats);
check(!r.status.fi.fixed && !r.status.ch.fixed, 'signed references that still match change nothing');

// 2. a deeper extrude: the top edge moved up 15 mm, the fillet follows it
{
  const changed = [...plate(25), ...feats.slice(2)];
  const out = rebuild(changed);
  check(out.status.fi.ok && filletAlongX(out.bodies[0].shape, -22, 22), 'depth 10 -> 25: fillet still on the top front edge');
  check(!filletAlongX(out.bodies[0].shape, 22, 22), '...and not on the top back edge');
}

// 3. rounding more corners earlier renumbers every edge after it: the chamfer is found again
{
  const corners = (shape, xs) => xs.map(([x, y]) => edgeWhere(shape, (p) => near(p[0], x) && near(p[1], y)));
  const fv = { id: 'fv', type: 'fillet', name: 'Corners', radius: 4, edges: corners(shape0, [[40, -25]]).map((e) => ({ b: 'ex1', e })) };
  const mid = rebuild([...base, fv]).bodies[0].shape;
  const backEdge = edgeWhere(mid, (p, e) => e.geomType === 'LINE' && near(p[1], 25) && near(p[2], 10));
  let f3 = [...base, fv, { id: 'cb', type: 'chamfer', name: 'Back chamfer', radius: 2, edges: [{ b: 'ex1', e: backEdge }] }];
  f3 = adopt(f3, rebuild(f3).status);
  const more = { ...f3[2], edges: corners(shape0, [[40, -25], [40, 25], [-40, -25], [-40, 25]]).map((e) => ({ b: 'ex1', e })) };
  const changed = [...base, more, f3[3]];
  const after = rebuild([...base, more]).bodies[0].shape;
  const newBack = edgeWhere(after, (p, e) => e.geomType === 'LINE' && near(p[1], 25) && near(p[2], 10));
  const out = rebuild(changed);
  const chamferFace = (sh) => sh.faces.some((f) => { if (f.geomType !== 'PLANE') return false; const n = f.normalAt(f.center); return n.y > 0.5 && n.z > 0.5 && f.center.y > 22; });
  check(out.status.cb.ok && chamferFace(out.bodies[0].shape), `four corners rounded (back edge ${backEdge} -> ${newBack}): chamfer stays on the top back edge`);
  check(newBack === backEdge || out.status.cb.fixed?.edges[0].e === newBack, 'the new edge number is written back');
  const legacy = rebuild([...base, more, { ...f3[3], edges: [{ b: 'ex1', e: backEdge }] }]);
  const legacyRight = legacy.status.cb.ok && chamferFace(legacy.bodies[0].shape);
  console.log(`      (without signatures edge ${backEdge} ${legacyRight ? 'would still have been right' : 'would have chamfered the wrong edge or failed'})`);
}

// 4. a sketch on the top face follows the face when the extrude gets deeper
{
  const onTop = [...base, { id: 'skf', type: 'sketch', name: 'Sketch 2', plane: 'XY', offset: 0, face: { b: 'ex1', f: top }, ents: [{ id: 'c', t: 'circle', c: [0, 0], r: 4 }] }];
  const signed = adopt(onTop, rebuild(onTop).status);
  check(signed[2].face.s?.k === 'PLANE', 'face reference signed');
  const deeper = [...plate(30), signed[2]];
  const out = rebuild(deeper);
  check(out.status.skf.ok && near(out.status.skf.frame.o[2], 30), `sketch on the top face moved up with it (z = ${out.status.skf.frame?.o[2]})`);
}

// 5. an edge that no longer exists: the feature says "Missing item" instead of rounding another edge
{
  const notch = [
    ...base,
    { id: 'sk2', type: 'sketch', name: 'Sketch 2', plane: 'XY', offset: 0, ents: [{ id: 'n', t: 'rect', p: [[30, 15], [50, 35]] }] },
    { id: 'ex2', type: 'extrude', name: 'Cut', sketch: 'sk2', depth: 10, op: 'remove' },
  ];
  const sh = rebuild(notch).bodies[0].shape;
  const notchEdge = edgeWhere(sh, (p, e) => e.geomType === 'LINE' && near(p[0], 30) && near(p[1], 15) && near(p[2], 5));
  let nf = [...notch, { id: 'fn', type: 'fillet', name: 'Fillet notch', radius: 1, edges: [{ b: 'ex1', e: notchEdge }] }];
  const first = rebuild(nf);
  check(notchEdge >= 0 && first.status.fn.ok, `fillet on the notch's inside corner builds (edge ${notchEdge})`);
  nf = adopt(nf, first.status);
  const gone = nf.map((f) => (f.id === 'ex2' ? { ...f, suppressed: true } : f));
  const out = rebuild(gone);
  check(!out.status.fn.ok && out.status.fn.missing === 1 && /Missing item/.test(out.status.fn.error), `notch removed: ${out.status.fn.error}`);
}

// 6. two edges on the same feature, mirrored: each stays on its own side
{
  const two = [...base, { id: 'f2', type: 'fillet', name: 'Fillet 2', radius: 2, edges: [{ b: 'ex1', e: topFront }, { b: 'ex1', e: topBack }] }];
  const signed = adopt(two, rebuild(two).status);
  const out = rebuild([...plate(18, [{ id: 'c1', t: 'circle', c: [10, 0], r: 4 }]), signed[2]]);
  const sh = out.bodies[0].shape;
  check(out.status.f2.ok && filletAlongX(sh, -23, 16) && filletAlongX(sh, 23, 16), 'both mirrored edges keep their fillets after depth and hole changes');
}

// 7. a hole moved 15 mm: the chamfer on its top edge goes with it
{
  const at = (x) => plate(10, [{ id: 'c1', t: 'circle', c: [x, 0], r: 6 }]);
  const sh = rebuild(at(-10)).bodies[0].shape;
  const rim = edgeWhere(sh, (p, e) => e.geomType === 'CIRCLE' && near(p[2], 10));
  let f7 = [...at(-10), { id: 'hc', type: 'chamfer', name: 'Hole chamfer', radius: 1, edges: [{ b: 'ex1', e: rim }] }];
  f7 = adopt(f7, rebuild(f7).status);
  const out = rebuild([...at(5), f7[2]]);
  const cone = out.bodies[0]?.shape.faces.find((f) => f.geomType === 'CONE');
  check(out.status.hc.ok && cone && near(cone.center.x, 5, 0.01), `hole moved from x -10 to 5: chamfer follows (cone at x ${cone?.center.x.toFixed(2)})`);
}

console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
