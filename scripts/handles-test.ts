// Drag handles: where the arrow of each feature sits and what dragging it sets. Run with `npm run test:handles`.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import opencascade from 'replicad-opencascadejs';
import { init, meshBodies, rebuild } from '../src/kernel/kernel.js';
import type { MeshPart } from '../src/kernel/types';
import type { Feature } from '../src/model/document';
import { handleFor, settle, type ArrowHandle, type TurnHandle } from '../src/partstudio/handles';

const require = createRequire(import.meta.url);
await init(opencascade, readFileSync(require.resolve('replicad-opencascadejs/wasm')));
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail !== undefined ? `  ${JSON.stringify(detail)}` : ''}`);
};
const is = (v: { toArray(): number[] } | undefined, w: number[]) => !!v && v.toArray().every((x, i) => Math.abs(x - w[i]) < 1e-4);

// a 40 x 30 x 10 plate with a hole
const sketch = { id: 's', type: 'sketch', name: 'Sketch 1', plane: 'XY', offset: 5, ents: [{ id: 'r', t: 'rect', p: [[0, 0], [40, 30]] }, { id: 'c', t: 'circle', c: [10, 10], r: 4 }, { id: 'far', t: 'line', p: [[0, 0], [900, 0]], construction: true }] };
const extrude = { id: 'x', type: 'extrude', name: 'Extrude 1', sketch: 's', depth: 10, op: 'new' };
const base = [sketch, extrude] as unknown as Feature[];
const built = rebuild(base);
const part = meshBodies(built.bodies)[0] as unknown as MeshPart;
const shape = built.bodies[0].shape;
const of = (f: object) => handleFor(f as Feature, base, null, [part]);

const ex = of(extrude) as ArrowHandle;
check('extrude: from the middle of the outline, along the sketch normal', is(ex.at, [20, 15, 5]) && is(ex.dir, [0, 0, 1]) && ex.value === 10, ex);
check('...dragging through the sketch turns it round', JSON.stringify([ex.patch(12), ex.patch(-3)]) === '[{"depth":12,"flip":false},{"depth":3,"flip":true}]');
check('...a turned one points the other way', of({ ...extrude, flip: true })!.value === -10);
const sym = of({ ...extrude, symmetric: true, flip: true }) as ArrowHandle;
check('...a symmetric one moves half as far', sym.scale === 0.5 && sym.value === 10 && sym.min === 0);
check('...no sketch, no arrow', of({ ...extrude, sketch: 'gone' }) === null);

const rv = of({ id: 'v', type: 'revolve', sketch: 's', axis: 'x', angle: 90, op: 'new' }) as TurnHandle;
check('revolve: round the sketch axis', is(rv.axis, [1, 0, 0]) && is(rv.origin, [20, 0, 5]) && is(rv.at, [20, 15, 5]) && rv.max === 360, rv);

const top = shape.faces.findIndex((f: any) => f.geomType === 'PLANE' && f.center.z > 14.9);
const hole = shape.faces.findIndex((f: any) => f.geomType === 'CYLINDRE');
const edge = part.edges.findIndex((e) => { const p = [...e]; return part.edgeKinds![part.edges.indexOf(e)] === 'LINE' && p.every((v, i) => (i % 3 === 1 ? Math.abs(v) < 1e-4 : i % 3 === 2 ? Math.abs(v - 15) < 1e-4 : true)); });
const r2 = Math.SQRT1_2;
const fi = of({ id: 'f', type: 'fillet', radius: 2, edges: [{ b: 'x', e: edge }] }) as ArrowHandle;
check('fillet: on the edge, straight out between its faces', is(fi.at, [20, 0, 15]) && is(fi.dir, [0, -r2, r2]), fi);
check('...nothing picked, no arrow', of({ id: 'f', type: 'fillet', radius: 2, edges: [] }) === null);
const inward = of({ id: 'h', type: 'shell', thickness: 2, side: 'in', faces: [{ b: 'x', f: top }] }) as ArrowHandle;
const outward = of({ id: 'h', type: 'shell', thickness: 2, side: 'out', faces: [{ b: 'x', f: top }] }) as ArrowHandle;
const toMiddle = (h: ArrowHandle) => (20 - h.at.x) * h.dir.x + (15 - h.at.y) * h.dir.y;
check('shell: from the rim into the face, or out of it', toMiddle(inward) > 0 && toMiddle(outward) < 0 && Math.abs(inward.dir.z) < 1e-6 && Math.abs(inward.at.z - 15) < 1e-4, [inward, outward]);
const mf = of({ id: 'm', type: 'moveFace', mode: 'offset', distance: 3, faces: [{ b: 'x', f: top }] }) as ArrowHandle;
check('move face: out of the face', is(mf.dir, [0, 0, 1]) && Math.abs(mf.at.z - 15) < 1e-4, mf);
const mh = of({ id: 'm', type: 'moveFace', mode: 'offset', distance: 1, faces: [{ b: 'x', f: hole }] }) as ArrowHandle;
check('...in a hole, towards its middle', (10 - mh.at.x) * mh.dir.x + (10 - mh.at.y) * mh.dir.y > 3, mh);
const mt = of({ id: 'm', type: 'moveFace', mode: 'translate', dir: 'x', flip: true, distance: 1, faces: [{ b: 'x', f: top }] }) as ArrowHandle;
check('...or along the picked direction', is(mt.dir, [-1, 0, 0]));
const pl = of({ id: 'p', type: 'plane', base: 'XZ', offset: -4 }) as ArrowHandle;
check('plane: off its base, either way', pl.value === -4 && JSON.stringify(pl.patch(7)) === '{"offset":7}');
check('a draft has none yet', of({ id: 'd', type: 'draft', faces: [], angle: 3, fixedAt: 'bottom' }) === null);

check('values land on round steps', settle(ex, 12.3, 0.5) === 12.5 && settle(ex, -7.04, 0.1) === -7);
check('never zero where nothing could be built', settle(ex, 0.1, 1) === 1 && settle(ex, -0.1, 1) === -1 && settle(fi, -8, 1) === 1 && settle(pl, 0.1, 1) === 0);
check('an angle stops at a full turn', settle(rv, 400, 5) === 360 && settle(rv, -20, 5) === 5);
console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
