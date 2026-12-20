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
