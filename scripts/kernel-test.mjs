// Smoke test for the modeling kernel in Node: rebuilds a sample part, exports it as STEP,
// and imports that STEP back. Run with `npm run test:kernel`.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as R from 'replicad';
import opencascade from 'replicad-opencascadejs';
import { init, rebuild, meshBodies, importStep } from '../src/kernel/kernel.js';

const require = createRequire(import.meta.url);
const wasm = readFileSync(require.resolve('replicad-opencascadejs/wasm'));
await init(opencascade, wasm);

let failed = 0;
const check = (ok, msg) => { console.log((ok ? 'ok   ' : 'FAIL ') + msg); if (!ok) failed++; };

const features = [
  { id: 'pl', type: 'plane', name: 'Plane 1', base: 'XY', offset: 10 },
  { id: 'sk1', type: 'sketch', name: 'Sketch 1', plane: 'XY', offset: 0, ents: [
    { id: 'r1', t: 'rect', p: [[-40, -25], [40, 25]] },
    { id: 'c1', t: 'circle', c: [-25, -10], r: 5 },
    { id: 'k1', t: 'line', p: [[-50, 0], [50, 0]], construction: true }] },
  { id: 'ex1', type: 'extrude', name: 'Extrude 1', sketch: 'sk1', depth: 10, op: 'new' },
  { id: 'sk2', type: 'sketch', name: 'Sketch 2', planeRef: 'pl', ents: [{ id: 'r2', t: 'rect', p: [[-40, 15], [40, 25]] }] },
  { id: 'ex2', type: 'extrude', name: 'Extrude 2', sketch: 'sk2', depth: 40, op: 'add' },
  { id: 'sk3', type: 'sketch', name: 'Sketch 3', plane: 'XY', offset: 0, ents: [{ id: 'r3', t: 'rect', p: [[60, -10], [80, 10]] }] },
  { id: 'ex3', type: 'extrude', name: 'Extrude 3', sketch: 'sk3', depth: 30, op: 'new' },
  { id: 'fi1', type: 'fillet', name: 'Fillet 1', radius: 2, edges: [{ b: 'ex1', e: 0 }] },
  { id: 'sh1', type: 'shell', name: 'Shell 1', thickness: 1, faces: [{ b: 'ex3', f: 0 }] },
];
const { bodies, status } = rebuild(features);
for (const f of features) check(status[f.id]?.ok, `${f.name}: ${status[f.id]?.error ?? 'built'}`);
check(bodies.length === 2, `two parts (got ${bodies.length})`);
const meshes = meshBodies(bodies);
check(meshes.every((m) => m.triangles.length > 0 && m.connectors.length > 1), 'meshes and connectors');
check(meshes.every((m, i) => m.faceGroups.map((g) => g.faceId).join() === bodies[i].shape.faces.map((_, k) => k).join()), 'face groups carry face indices');

// sketch on a face: faces are picked on the model as built just before the sketch, like the UI does
{
  const faceWhere = (shape, want) => shape.faces.findIndex((f) => f.geomType === 'PLANE' && want(f.center, f.normalAt(f.center)));
  const base = features.slice(0, 3);
  const top = faceWhere(rebuild(base).bodies[0].shape, (c, n) => n.z > 0.99 && Math.abs(c.z - 10) < 1e-6);
  const step1 = [...base,
    { id: 'skf', type: 'sketch', name: 'Sketch F', plane: 'XY', offset: 0, face: { b: 'ex1', f: top }, ents: [{ id: 'c', t: 'circle', c: [20, 0], r: 4 }] },
    { id: 'exf', type: 'extrude', name: 'Extrude F', sketch: 'skf', depth: 5, op: 'add' }];
  const side = faceWhere(rebuild(step1).bodies[0].shape, (c, n) => n.y < -0.99);
  check(top >= 0 && side >= 0, `found top (${top}) and side (${side}) faces`);
  const onFace = [...step1,
    { id: 'sks', type: 'sketch', name: 'Sketch S', plane: 'XY', offset: 0, face: { b: 'ex1', f: side }, ents: [{ id: 'c', t: 'circle', c: [0, 5], r: 2 }] },
    { id: 'exs', type: 'extrude', name: 'Extrude S', sketch: 'sks', depth: 3, op: 'add' }];
  const r = rebuild(onFace);
  check(r.status.skf.ok && r.status.exf.ok && r.status.sks.ok && r.status.exs.ok, 'sketch on faces + extrude: ' + JSON.stringify([r.status.skf.error, r.status.exf.error, r.status.sks.error, r.status.exs.error]));
  const fr = r.status.skf.frame;
  check(fr && Math.abs(fr.o[2] - 10) < 1e-6 && fr.n[2] > 0.99, 'top face frame at z=10 facing up: ' + JSON.stringify(fr));
  const bb = r.bodies[0].shape.boundingBox.bounds;
  check(Math.abs(bb[1][2] - 15) < 1e-3, `boss rises to z=15 (got ${bb[1][2]})`);
  check(Math.abs(bb[0][1] + 28) < 1e-3, `side boss reaches y=-28 (got ${bb[0][1]})`);
  const sf = r.status.sks.frame;
  check(sf && sf.y[2] > 0.99 && Math.abs(sf.o[1] + 25) < 1e-6, 'side face sketch is upright: ' + JSON.stringify(sf));
}

// arcs and splines chain into profiles: a D shape (line + arc, traversed in either order) and a spline lid
{
  const D = { id: 'skd', type: 'sketch', name: 'D', plane: 'XY', offset: 0, ents: [
    { id: 'l', t: 'line', p: [[10, -10], [10, 10]] },
    { id: 'a', t: 'arc', c: [10, 0], p: [[10, 10], [10, -10]] }] }; // CCW from top to bottom through x = 0
  const S = { id: 'sks', type: 'sketch', name: 'S', plane: 'XY', offset: 0, ents: [
    { id: 'b', t: 'line', p: [[40, 0], [60, 0]] },
    { id: 's', t: 'spline', pts: [[60, 0], [58, 8], [50, 12], [42, 8], [40, 0]] }] };
  const r = rebuild([D, { id: 'exd', type: 'extrude', name: 'E', sketch: 'skd', depth: 5, op: 'new' }, S, { id: 'exs', type: 'extrude', name: 'E2', sketch: 'sks', depth: 5, op: 'new' }]);
  check(r.status.exd.ok && r.status.exs.ok, 'arc and spline profiles extrude: ' + JSON.stringify([r.status.exd.error, r.status.exs.error]));
  const bb = r.bodies[0]?.shape.boundingBox.bounds;
  check(bb && Math.abs(bb[0][0]) < 1e-3 && Math.abs(bb[1][0] - 10) < 1e-3, 'D shape spans x 0..10: ' + JSON.stringify(bb));
  const vol = (sh) => R.measureVolume(sh);
  check(Math.abs(vol(r.bodies[0].shape) - Math.PI * 100 / 2 * 5) < 0.5, 'D volume is a half disc');
  check(r.bodies.length === 2 && vol(r.bodies[1].shape) > 300, 'spline lid volume ' + (r.bodies[1] && vol(r.bodies[1].shape)));
}

// converted (U) edges stay linked: they re-project from the model edge on every rebuild
{
  const box = (w) => [
    { id: 'skb', type: 'sketch', name: 'B', plane: 'XY', offset: 0, ents: [{ id: 'r', t: 'rect', p: [[0, 0], [w, 10]] }] },
    { id: 'exb', type: 'extrude', name: 'E', sketch: 'skb', depth: 5, op: 'new' },
  ];
  const first = rebuild(box(20));
  const edges = first.bodies[0].shape.edges;
  // the top edge along x at y = 10, z = 5, and the top edge along y at x = 20 (moves when the box widens)
  const find = (fn) => edges.findIndex((e) => { const a = e.startPoint, b = e.endPoint; return fn([a.x, a.y, a.z], [b.x, b.y, b.z]); });
  const iy = find((a, b) => Math.abs(a[2] - 5) < 1e-6 && Math.abs(b[2] - 5) < 1e-6 && Math.abs(a[0] - 20) < 1e-6 && Math.abs(b[0] - 20) < 1e-6);
  check(iy >= 0, 'found the x = 20 top edge: ' + iy);
  const sk = { id: 'sku', type: 'sketch', name: 'U', plane: 'XY', offset: 5, ents: [{ id: 'u', t: 'line', p: [[20, 0], [20, 10]], fixed: true, src: { b: 'exb', e: iy } }] };
  const wide = rebuild([...box(30), sk]);
  const g = wide.status.sku.projected?.u;
  check(g && g.t === 'line' && g.p.every((p) => Math.abs(p[0] - 30) < 1e-6), 'linked edge follows the box to x = 30: ' + JSON.stringify(g));
  const gone = rebuild([...box(20), { ...sk, ents: [{ ...sk.ents[0], src: { b: 'nope', e: 0 } }] }]);
  check(gone.status.sku.ok && gone.status.sku.projected?.u === null && !!gone.status.sku.warning, 'missing edge keeps the sketch building, with a warning');
}

const b2 = rebuild([...features, { id: 'bo', type: 'boolean', name: 'Boolean 1', op: 'union', targets: ['ex1'], tools: ['ex3'] }]);
check(b2.status.bo.ok && b2.bodies.length === 1, 'boolean union merges two parts');

// STEP round trip: export both parts, import, expect two solids back.
const blob = R.exportSTEP(bodies.map((b) => ({ shape: b.shape, name: b.name })));
const bytes = new Uint8Array(await blob.arrayBuffer());
if (process.env.WRITE_STEP) writeFileSync(process.env.WRITE_STEP, bytes); // sample file for browser tests
const parts = await importStep(bytes, 'roundtrip.step');
check(parts.length === 2, `STEP import gives one part per solid (got ${parts.length})`);
check(parts.every((p) => p.vertices.length > 0), 'imported parts are meshed');
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
