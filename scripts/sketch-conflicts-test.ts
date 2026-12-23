// Distance dimensions, and over-defined sketches: the solver names the constraints and dimensions that fight, and which one to
// delete. Run with `npm run test:sketch`.
import { ORIGIN, analyzeDof, findConflicts, measureDistance, rectLines, solve, dimItem } from '../src/partstudio/solver';
import type { DistanceDim, SketchConstraint, SketchEntity } from '../src/model/document';

let failures = 0;
const check = (ok: boolean, msg: string) => { console.log((ok ? 'ok   ' : 'FAIL ') + msg); if (!ok) failures++; };
let n = 0;
const uid = () => 'x' + n++;

// a 40 x 20 rectangle: four lines, corners coincident, horizontal / vertical
const { ents, cons } = rectLines([0, 0], [40, 20], uid);
const [bottom, right, top] = ents;
solve(ents, cons);
check(findConflicts(ents, cons).items.length === 0, 'a plain rectangle has no conflicts');

// dimension the bottom 40 and the top 30: the H/V rectangle can't have both
bottom.d = 40;
top.d = 30;
solve(ents, cons);
let c = findConflicts(ents, cons);
check(c.items.includes(dimItem(bottom.id)) && c.items.includes(dimItem(top.id)), `both widths are flagged (${c.items.length} items)`);
check(c.entities.has(bottom.id) && c.entities.has(top.id), 'their lines are flagged');
check(c.fixes.includes(dimItem(top.id)) && c.fixes.includes(dimItem(bottom.id)), 'deleting either width fixes it');
delete top.d;
solve(ents, cons);
check(findConflicts(ents, cons).items.length === 0, 'after deleting one, no conflicts');

// equal right and bottom, with right dimensioned 20 and bottom 40: the newest (equal) is offered first
right.d = 20;
const eq: SketchConstraint = { id: 'eq', t: 'equal', e: right.id, f: bottom.id };
const cons2 = [...cons, eq];
solve(ents, cons2);
c = findConflicts(ents, cons2);
check(c.items.includes('eq'), 'equal is flagged');
check(c.fixes[0] === 'eq', `the newest constraint is the first fix (${c.fixes[0]})`);
check(!c.entities.has('origin'), 'the origin is never listed');

// distances: a hole in a 40 x 20 rectangle, placed from two edges
{
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-5;
  const r = rectLines([0, 0], [40, 20], uid);
  const [bottom, right, top, left] = r.ents;
  bottom.d = 40;
  right.d = 20;
  const hole: SketchEntity = { id: 'hole', t: 'circle', c: [12, 9], r: 3, dd: 6 };
  const es = [...r.ents, hole];
  const pin: SketchConstraint = { id: 'pin', t: 'coincident', a: { e: bottom.id, k: 'p0' }, b: ORIGIN };
  const dim = (id: string, on: Partial<DistanceDim>, v?: number): DistanceDim => {
    const m = measureDistance(es, on)!;
    return { id, t: 'distance', ...on, ...m, ...(v ? { v } : {}) };
  };
  const c = { e: 'hole', k: 'c' as const };
  const base = [...r.cons, pin];
  const free = analyzeDof(es, base).dof;
  const placed = [...base, dim('dl', { a: c, e: left.id }, 10), dim('db', { a: c, e: bottom.id }, 5)];
  solve(es, placed);
  check(near(hole.c![0], 10) && near(hole.c![1], 5), `a hole goes where its distances to two edges say (${hole.c})`);
  check(analyzeDof(es, placed).dof === free - 2 && free === 2, `the two distances use up its freedom (${free} to ${analyzeDof(es, placed).dof})`);
  right.d = 30;
  bottom.d = 60;
  solve(es, placed);
  check(near(hole.c![0], 10) && near(hole.c![1], 5), 'it stays there when the rectangle grows');
  const twice = [...placed, dim('dr', { a: c, e: right.id }, 20)];
  solve(es, twice);
  check(findConflicts(es, twice).items.includes('dr'), 'a distance that cannot hold is a conflict');
  solve(es, placed);

  const h2: SketchEntity = { id: 'h2', t: 'circle', c: [30, 11], r: 3, dd: 6 };
  es.push(h2);
  const c2 = { e: 'h2', k: 'c' as const };
  const gap = [...placed, dim('h', { a: c, b: c2, dir: 'h' }, 25), dim('v', { a: c, b: c2, dir: 'v' }, 8)];
  solve(es, gap);
  check(near(h2.c![0], 35) && near(h2.c![1], 13), `horizontal and vertical distances between holes (${h2.c})`);
  const straight = [...placed, dim('s', { a: c, b: c2 }, 50)];
  solve(es, straight);
  check(near(Math.hypot(h2.c![0] - 10, h2.c![1] - 5), 50), 'a straight distance between holes');

  const l1: SketchEntity = { id: 'l1', t: 'line', p: [[0, 50], [40, 50]] };
  const l2: SketchEntity = { id: 'l2', t: 'line', p: [[0, 58], [40, 58]] };
  const lines = [l1, l2];
  const m = measureDistance(lines, { e: 'l1', f: 'l2' })!;
  check(near(m.v, 8), 'parallel lines measure their gap');
  l2.p![1][1] = 60;
  solve(lines, [{ id: 'g', t: 'distance', e: 'l1', f: 'l2', ...m, v: 12 }]);
  const off = (p: [number, number]) => measureDistance([l1, { id: 'p', t: 'line', p: [p, [p[0] + 1, p[1]]] }], { a: { e: 'p', k: 'p0' }, e: 'l1' })!.v;
  check(near(off(l2.p![0]), 12) && near(off(l2.p![1]), 12), 'a distance between lines keeps them parallel');
  void top;
}

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
