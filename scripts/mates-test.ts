// Mates stay on the same face, hole, corner or edge when their part is edited (src/assembly/mateRefs.ts),
// and report a lost connector instead of jumping to another one. Run with `npm run test:mates`.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import opencascade from 'replicad-opencascadejs';
// @ts-expect-error plain JS kernel
import { init, rebuild, meshBodies } from '../src/kernel/kernel.js';
import { findConnector, frameNow, updateMateRefs, type PartNow } from '../src/assembly/mateRefs';
import { solve } from '../src/assembly/solver';
import { emptyAssembly, type Assembly, type Instance, type MateConnector, type RsDocument } from '../src/model/document';
import type { Connector, MeshPart } from '../src/kernel/types';

const require = createRequire(import.meta.url);
await init(opencascade, readFileSync(require.resolve('replicad-opencascadejs/wasm')));

let failed = 0;
const check = (ok: unknown, msg: string) => { console.log((ok ? 'ok   ' : 'FAIL ') + msg); if (!ok) failed++; };
const near = (a: number[], b: number[], tol = 1e-4) => a.every((v, i) => Math.abs(v - b[i]) < tol);
const at = (c?: { origin: number[] }) => (c ? `(${c.origin.map((v) => +v.toFixed(2)).join(', ')})` : 'lost');

type F = Record<string, unknown>;
const mesh = (features: F[]): MeshPart => {
  const r = rebuild(features);
  const bad = Object.entries(r.status).filter(([, s]) => !(s as { ok: boolean }).ok);
  if (bad.length) throw new Error('test part failed: ' + JSON.stringify(bad));
  return meshBodies(r.bodies)[0];
};
const circle = (id: string, x: number, y: number, r = 4) => ({ id, t: 'circle', c: [x, y], r });
const rect = (id: string, x0: number, y0: number, x1: number, y1: number) => ({ id, t: 'rect', p: [[x0, y0], [x1, y1]] });
/** plate with holes, optionally with a notch cut before them (renumbers every face and edge) */
const plate = (w: number, d: number, h: number, holes: unknown[], extra: F[] = []): F[] => [
  { id: 'sk1', type: 'sketch', name: 'S1', plane: 'XY', offset: 0, ents: [rect('r', -w / 2, -d / 2, w / 2, d / 2)] },
  { id: 'ex1', type: 'extrude', name: 'E1', sketch: 'sk1', depth: h, op: 'new' },
  ...extra,
  ...(holes.length ? [
    { id: 'sk2', type: 'sketch', name: 'S2', plane: 'XY', offset: 0, ents: holes },
    { id: 'ex2', type: 'extrude', name: 'E2', sketch: 'sk2', depth: h, op: 'remove' },
  ] : []),
];
const notch = (h: number): F[] => [
  { id: 'nk', type: 'sketch', name: 'N', plane: 'XY', offset: 0, ents: [rect('n', -60, -5, -35, 5)] },
  { id: 'nx', type: 'extrude', name: 'NX', sketch: 'nk', depth: h, op: 'remove' },
];
const find = (m: MeshPart, re: RegExp, origin: number[], z?: number[]): Connector => {
  const c = m.connectors.find((x) => re.test(x.id) && near(x.origin, origin) && (!z || near(x.z, z)));
  if (!c) throw new Error(`no connector ${re} at ${origin}: ${m.connectors.map((x) => x.id + at(x)).join(' ')}`);
  return c;
};
const inst = (id: string, part: string, fixed = false): Instance => ({ id, name: id, source: { kind: 'studio', tab: 'ps', part }, fixed, T: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] });
const docOf = (asm: Assembly): RsDocument => ({ version: 1, name: 't', tabs: [asm], imports: [] });
const asmOf = (d: RsDocument) => d.tabs[0] as Assembly;
/** an assembly whose only reference is to `conn` on part A; signs it on mesh m */
function signed(m: MeshPart, conn: string) {
  const asm = emptyAssembly('A');
  asm.instances = [inst('A', 'a', true), inst('B', 'b')];
  asm.mates = [{ id: 'm', name: 'Fastened 1', type: 'fastened', a: { inst: 'A', conn }, b: { inst: 'B', conn: 'origin' }, flip: false, rot90: 0, value: 0 }];
  return updateMateRefs(docOf(asm), only(m))!;
}
const only = (m: MeshPart, complete = true) => (i: Instance): PartNow | undefined => (i.id === 'A' ? { mesh: m, current: true, complete } : undefined);
const ref = (d: RsDocument) => asmOf(d).mates[0].a;
const resolve = (d: RsDocument, m: MeshPart) => findConnector(m, ref(d).conn, ref(d).s);

const UP = [0, 0, 1];
const four = [circle('a', -30, -15), circle('b', 30, -15), circle('c', 30, 15), circle('d', -30, 15)];
const base = mesh(plate(80, 50, 10, four));

// 1. older files: a mate without a signature keeps its connector and gets one
const topHole = find(base, /^f\d+e\d+$/, [30, 15, 10], UP);
const hole = signed(base, topHole.id);
check(ref(hole).conn === topHole.id && ref(hole).s?.k === 'e' && !!ref(hole).s?.f, `older mate keeps ${topHole.id} and gets a signature`);
check(updateMateRefs(hole, only(base)) === null, 'a second look at the same part changes nothing');

// 2. edits that renumber or move things: every kind of connector lands on the right place
const kinds: [string, RegExp, number[], (w: number, d: number, h: number) => number[]][] = [
  ['hole centre on top', /^f\d+e\d+$/, [30, 15, 10], (_w, _d, h) => [30, 15, h]],
  ['top corner', /^f\d+p\d+[se]$/, [40, 25, 10], (w, d, h) => [w / 2, d / 2, h]],
  ['top edge midpoint', /^f\d+m\d+$/, [0, 25, 10], (_w, d, h) => [0, d / 2, h]],
  ['side face centre', /^f\d+$/, [40, 0, 5], (w, _d, h) => [w / 2, 0, h / 2]],
  ['circle centre (pre-PR 6 id)', /^e\d+$/, [30, 15, 10], (_w, _d, h) => [30, 15, h]],
];
const edits: [string, MeshPart, number, number, number][] = [
  ['notch cut earlier', mesh(plate(80, 50, 10, four, notch(10))), 80, 50, 10],
  ['10 -> 25 mm thick', mesh(plate(80, 50, 25, four)), 80, 50, 25],
  ['80 -> 120 mm wide', mesh(plate(120, 50, 10, four)), 120, 50, 10],
  ['thicker, deeper and notched', mesh(plate(80, 70, 20, four, notch(20))), 80, 70, 20],
];
let wrongBefore = 0;
for (const [what, re, origin, want] of kinds) {
  const c = find(base, re, origin, /side|pre-PR/.test(what) ? undefined : UP);
  const d = signed(base, c.id);
  for (const [edit, m, w, dp, h] of edits) {
    const got = resolve(d, m);
    const goal = want(w, dp, h);
    check(got && near(got.origin, goal) && near(got.z, c.z), `${what}, ${edit}: ${at(got)}`);
    const byId = m.connectors.find((x) => x.id === c.id);
    if (!byId || !near(byId.origin, goal)) wrongBefore++;
    const next = updateMateRefs(d, only(m)) ?? d;
    if (!near(resolve(next, m)?.origin ?? [], goal) || updateMateRefs(next, only(m)) !== null) check(false, `${what}, ${edit}: written back`);
  }
}
check(wrongBefore > 0, `(by number alone ${wrongBefore} of ${kinds.length * edits.length} of these would be wrong)`);

// 3. a hole that moves is followed; one that is deleted is lost, not swapped for its neighbour
{
  const moved = mesh(plate(80, 50, 10, [four[0], four[1], circle('c', 25, 12), four[3]]));
  check(near(resolve(hole, moved)?.origin ?? [], [25, 12, 10]), `hole moved 6 mm: ${at(resolve(hole, moved))}`);
  const bigger = mesh(plate(80, 50, 10, [four[0], four[1], circle('c', 30, 15, 6), four[3]]));
  check(near(resolve(hole, bigger)?.origin ?? [], [30, 15, 10]), 'hole resized: still on it');
  const gone = mesh(plate(80, 50, 10, four.filter((c) => c.id !== 'c')));
  check(!resolve(hole, gone), 'hole deleted: lost');
  check(updateMateRefs(hole, only(gone)) === null, '...and the document keeps the old reference, so undo brings it back');

  const pair = [circle('a', 0, 0, 1.5), circle('b', 5, 0, 1.5)];
  const two = mesh(plate(80, 50, 10, pair));
  const d = signed(two, find(two, /^f\d+e\d+$/, [0, 0, 10], UP).id);
  const one = mesh(plate(80, 50, 10, [pair[1]]));
  check(!resolve(d, one), 'one of two holes 5 mm apart deleted: lost, not moved to the other');
  const shifted = mesh(plate(80, 50, 10, [circle('a', 1, 0, 1.5), pair[1]]));
  check(near(resolve(d, shifted)?.origin ?? [], [1, 0, 10]), 'one of two close holes moved 1 mm: follows the right one');
  const swapped = mesh(plate(80, 50, 10, [pair[1], pair[0]]));
  check(near(resolve(d, swapped)?.origin ?? [], [0, 0, 10]), 'same holes drawn in the other order: stays');
  // on a long part 5 mm is a tiny fraction of the size
  const long = (hs: unknown[]) => mesh(plate(2000, 50, 10, hs));
  const l0 = long(pair);
  const ld = signed(l0, find(l0, /^f\d+e\d+$/, [0, 0, 10], UP).id);
  check(near(resolve(ld, long([pair[1], pair[0]]))?.origin ?? [], [0, 0, 10]) && !resolve(ld, long([pair[1]])), 'the same on a 2 m long part');
}

// 4. a filleted corner is gone
{
  const c = find(base, /^f\d+p\d+[se]$/, [40, 25, 10], UP);
  const f = plate(80, 50, 10, four);
  const shape = rebuild(f).bodies[0].shape;
  const e = shape.edges.findIndex((x: { pointAt(t: number): { x: number; y: number } }) => { const p = x.pointAt(0.5); return Math.abs(p.x - 40) < 1e-6 && Math.abs(p.y - 25) < 1e-6; });
  const rounded = mesh([...f, { id: 'fi', type: 'fillet', name: 'F', radius: 5, edges: [{ b: 'ex1', e }] }]);
  check(!resolve(signed(base, c.id), rounded), 'corner rounded off: lost, not moved to a point next to it');
}

// 5. a part that is only half built (rolled back, suppressed, failed) never changes the document
{
  const thick = edits[1][1];
  check(near(resolve(hole, thick)?.origin ?? [], [30, 15, 25]) && updateMateRefs(hole, only(thick, false)) === null, 'half-built part: matched for display, document untouched');
}

// 6. cylinder axes keep their direction, whichever way round the kernel gives them
{
  const c = base.connectors.find((x) => base.faceKinds?.[x.face ?? -1] === 'CYLINDRE' && /^f\d+$/.test(x.id) && near(x.origin, [30, 15, 5]))!;
  const d = signed(base, c.id);
  const turned = structuredClone(base);
  for (const x of turned.connectors) if (x.id === c.id) x.z = x.z.map((v) => -v) as [number, number, number];
  check(near(resolve(d, turned)!.z, c.z), 'axis direction does not flip the mated part over');
}

// 7. mates imported from Onshape sit at fixed frames: they now move with the face they are on
{
  const mc: MateConnector = { id: 'x', name: 'Onshape', inst: 'A', base: 'origin', offset: [0, 0, 0], angle: 0, flip: false, rot90: 0, frame: { origin: [30, 15, 10], z: [0, 0, 1], x: [0, 1, 0] } };
  const free: MateConnector = { ...mc, id: 'y', frame: { origin: [3, 3, 3], z: [0, 0, 1], x: [1, 0, 0] } };
  const asm = { ...emptyAssembly('A'), instances: [inst('A', 'a', true)], connectors: [mc, free] };
  const d = updateMateRefs(docOf(asm), only(base))!;
  const [a, b] = asmOf(d).connectors;
  check(a.anchor && near(a.frame!.origin, [30, 15, 10]) && !b.anchor, 'frame on a hole is tied to it; a frame in mid-air is left alone');
  check(near(frameNow(base, a).origin, [30, 15, 10]) && near(frameNow(base, a).x, [0, 1, 0]), 'unedited part: the frame is exactly where Onshape had it');
  const thick = edits[1][1];
  const live = frameNow(thick, a);
  check(near(live.origin, [30, 15, 25]) && near(live.x, [0, 1, 0]) && near(live.z, UP), `part made thicker: frame moves with the face to ${at(live)}`);
  const after = asmOf(updateMateRefs(d, only(thick))!).connectors;
  check(near(after[0].frame!.origin, [30, 15, 25]) && near(frameNow(thick, after[0]).origin, [30, 15, 25]), '...and is written back once, not twice');
  check(near(frameNow(thick, after[1]).origin, [3, 3, 3]), 'the mid-air frame stays');
}

// 8. imported STEP parts have no signatures and work by id as before
{
  const imp = { ...base, box: undefined };
  check(findConnector(imp, topHole.id)?.id === topHole.id && updateMateRefs(docOf({ ...asmOf(hole), mates: asmOf(hole).mates.map((m) => ({ ...m, a: { inst: 'A', conn: topHole.id } })) }), only(imp)) === null, 'imported parts unchanged');
}

// 9. end to end: a pin fastened into a hole goes with it when the plate gets thicker and notched
{
  const pin = mesh([
    { id: 'p', type: 'sketch', name: 'P', plane: 'XY', offset: 0, ents: [circle('c', 0, 0, 4)] },
    { id: 'px', type: 'extrude', name: 'PX', sketch: 'p', depth: 30, op: 'new' },
  ]);
  const asm = emptyAssembly('A');
  asm.instances = [inst('A', 'a', true), inst('B', 'b')];
  asm.mates = [{ id: 'm', name: 'Fastened 1', type: 'fastened', a: { inst: 'A', conn: topHole.id }, b: { inst: 'B', conn: find(pin, /^f\d+$/, [0, 0, 0]).id }, flip: false, rot90: 0, value: 0 }];
  const world = (m: MeshPart, d: RsDocument) => {
    const a = asmOf(d);
    const s = solve(a.instances, a.mates, [], (r) => findConnector(r.inst === 'A' ? m : pin, r.conn, r.s));
    return { T: s.world.get('B')!.elements, status: s.status.get('m') };
  };
  const parts = (m: MeshPart) => (i: Instance): PartNow => ({ mesh: i.id === 'A' ? m : pin, current: true, complete: true });
  const d = updateMateRefs(docOf(asm), parts(base))!;
  const before = world(base, d);
  const after = world(edits[3][1], d);
  check(near(before.T.slice(12, 15), [30, 15, 10]), 'pin starts on the hole');
  check(near(after.T.slice(12, 15), [30, 15, 20]) && near(after.T.slice(0, 12), before.T.slice(0, 12)), `plate edited: pin at (${after.T.slice(12, 15).map((v) => +v.toFixed(2)).join(', ')}), same way up`);
  const gone = world(mesh(plate(80, 50, 10, four.filter((c) => c.id !== 'c'))), d);
  check(gone.status === 'invalid', 'hole deleted: the mate shows an error');
}

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
