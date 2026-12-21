// Failures that point at their cause: a fillet, chamfer or shell that fails names the edges or faces
// behind it (status.cause) and a size that works. Run with `npm run test:failures`.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import opencascade from 'replicad-opencascadejs';
import { init, rebuild } from '../src/kernel/kernel.js';

const require = createRequire(import.meta.url);
await init(opencascade, readFileSync(require.resolve('replicad-opencascadejs/wasm')));

let failed = 0;
const check = (ok, msg) => { console.log((ok ? 'ok   ' : 'FAIL ') + msg); if (!ok) failed++; };
const near = (a, b, tol = 1e-6) => Math.abs(a - b) < tol;
const edgeWhere = (shape, want) => shape.edges.findIndex((e) => { const p = e.pointAt(0.5); return want([p.x, p.y, p.z], e); });
const faceWhere = (shape, want) => shape.faces.findIndex((f) => want([f.center.x, f.center.y, f.center.z], f));

// a 80 x 50 x 10 plate with a 2 mm step cut into the top front
const plate = [
  { id: 'sk1', type: 'sketch', name: 'Sketch 1', plane: 'XY', offset: 0, ents: [{ id: 'r1', t: 'rect', p: [[-40, -25], [40, 25]] }] },
  { id: 'ex1', type: 'extrude', name: 'Extrude 1', sketch: 'sk1', depth: 10, op: 'new' },
  { id: 'sk2', type: 'sketch', name: 'Sketch 2', plane: 'XY', offset: 10, ents: [{ id: 'r2', t: 'rect', p: [[-20, -25], [20, -23]] }] },
  { id: 'ex2', type: 'extrude', name: 'Step', sketch: 'sk2', depth: 1, flip: true, op: 'remove' },
];
const s0 = rebuild(plate).bodies[0].shape;
const backTop = edgeWhere(s0, (p, e) => e.geomType === 'LINE' && near(p[1], 25) && near(p[2], 10));
const stepEdge = edgeWhere(s0, (p, e) => e.geomType === 'LINE' && near(p[1], -23) && near(p[2], 10));
check(backTop >= 0 && stepEdge >= 0, `found edges (back top ${backTop}, step ${stepEdge})`);

// 1. one edge too small for the radius: only that edge is blamed, with a radius that works
{
  const f = { id: 'fi', type: 'fillet', name: 'Fillet 1', radius: 3, edges: [{ b: 'ex1', e: backTop }, { b: 'ex1', e: stepEdge }] };
  const st = rebuild([...plate, f]).status.fi;
  console.log('     ' + st.error);
  check(!st.ok && st.cause?.edges?.length === 1 && st.cause.edges[0].e === stepEdge, 'fillet blames only the step edge');
  check(st.cause.edges[0].max > 0 && st.cause.edges[0].max < 3, `...and finds a radius that works (${st.cause.edges[0].max} mm)`);
  const ok = rebuild([...plate, { ...f, radius: st.cause.edges[0].max }]).status.fi;
  check(ok.ok, '...which really builds');
}

// 2. a chamfer that fails on its only edge
{
  const f = { id: 'ch', type: 'chamfer', name: 'Chamfer 1', radius: 4, edges: [{ b: 'ex1', e: stepEdge }] };
  const st = rebuild([...plate, f]).status.ch;
  console.log('     ' + st.error);
  check(!st.ok && st.cause?.edges?.[0]?.e === stepEdge && /Chamfer fails on this edge/.test(st.error), 'chamfer names its edge');
}

// 3. an outward shell on a box rounded all over with 1 mm fillets: OpenCascade fails at 2 mm.
//    The rounds are blamed, a thinner wall and shelling inward are offered.
{
  const box = [plate[0], { ...plate[1], depth: 20 }];
  const sb = rebuild(box).bodies[0].shape;
  const upper = sb.edges.map((e, i) => i).filter((i) => !near(sb.edges[i].pointAt(0.5).z, 0));
  const fv = { id: 'fv', type: 'fillet', name: 'Rounds', radius: 1, edges: upper.map((e) => ({ b: 'ex1', e })) };
  const sf = rebuild([...box, fv]).bodies[0].shape;
  const bottom = faceWhere(sf, (c, f) => f.geomType === 'PLANE' && near(c[2], 0));
  const sh = { id: 'sh', type: 'shell', name: 'Shell 1', thickness: 2, outward: true, faces: [{ b: 'ex1', f: bottom }] };
  const st = rebuild([...box, fv, sh]).status.sh;
  console.log('     ' + st.error);
  const rounds = st.cause?.faces?.filter((x) => near(x.r, 1, 1e-3)).length;
  check(!st.ok && rounds === 12, `shell blames the 12 rounded faces (${rounds})`);
  check(st.cause.max > 0 && st.cause.max < 2, `...finds a wall that works (${st.cause.max} mm)`);
  check(rebuild([...box, fv, { ...sh, thickness: st.cause.max }]).status.sh.ok, '...which really builds');
  check(st.cause.flip && rebuild([...box, fv, { ...sh, outward: false }]).status.sh.ok, '...and offers shelling inward, which builds');
}

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
