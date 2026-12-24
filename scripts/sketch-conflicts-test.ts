// Distance dimensions, parallel / perpendicular / concentric / fix, slots, and over-defined sketches: the solver names the constraints and dimensions that fight, and which one to
// delete. Run with `npm run test:sketch`.
import { ORIGIN, analyzeDof, findConflicts, measureDistance, rectLines, solve, dimItem } from '../src/partstudio/solver';
import { constraintFor, fillet, lookOf, slot, slotWidth, trim, type ConstraintKind } from '../src/partstudio/sketchOps';
import type { DistanceDim, PtRef, SketchConstraint, SketchEntity } from '../src/model/document';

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

// parallel, perpendicular, concentric and fix
{
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
  const line = (id: string, ...p: [number, number][]): SketchEntity => ({ id, t: 'line', p });
  const dir = (l: SketchEntity) => Math.atan2(l.p![1][1] - l.p![0][1], l.p![1][0] - l.p![0][0]);
  const make = (kind: ConstraintKind, es: SketchEntity[], ids: string[], pts: PtRef[] = [], cons: SketchConstraint[] = []) => constraintFor(kind, es, ids, pts, cons)!;
  // from every direction, also from exactly the wrong angle
  for (const deg of [0, 17, 45, 90, 135, 180, 200, 270]) {
    const t = (deg * Math.PI) / 180;
    for (const kind of ['parallel', 'perpendicular'] as const) {
      const es = [line('a', [0, 0], [30, 0]), line('b', [5, 5], [5 + 20 * Math.cos(t), 5 + 20 * Math.sin(t)])];
      const cs = make(kind, es, ['a', 'b']);
      const ok = solve(es, cs), d = dir(es[1]) - dir(es[0]);
      const off = kind === 'parallel' ? Math.sin(d) : Math.cos(d);
      const L = Math.hypot(es[1].p![1][0] - es[1].p![0][0], es[1].p![1][1] - es[1].p![0][1]);
      check(ok && near(off, 0) && L > 10, `${kind} from ${deg} degrees`);
      if (deg === 17) {
        check(analyzeDof(es, cs).dof === 7, `${kind} takes one freedom`);
        check(make(kind, es, ['b', 'a'], [], cs).length === 0, `${kind} is not added twice`);
      }
    }
  }
  const c1: SketchEntity = { id: 'c1', t: 'circle', c: [0, 0], r: 5 }, c2: SketchEntity = { id: 'c2', t: 'circle', c: [8, 3], r: 9 };
  const rings = [c1, c2];
  const con = make('concentric', rings, ['c1', 'c2']);
  check(solve(rings, con) && near(c1.c![0], c2.c![0]) && near(c1.c![1], c2.c![1]) && near(c2.r!, 9), 'concentric circles share a centre and keep their size');
  check(lookOf(con[0]) === 'concentric', 'and are listed as concentric');
  check(constraintFor('concentric', rings, ['c1'], [], []) === null, 'concentric waits for a second pick');

  const es = [line('a', [0, 0], [30, 0]), line('b', [30, 0], [50, 10])];
  const join: SketchConstraint = { id: 'j', t: 'coincident', a: { e: 'a', k: 'p1' }, b: { e: 'b', k: 'p0' } };
  const cs = [join, ...make('fix', es, ['a'])];
  check(analyzeDof(es, cs).dof === 2 && !analyzeDof(es, cs).free.has('a'), 'a fixed line cannot move, what hangs on it still can');
  es[1].p![0] = [35, 8];
  solve(es, cs);
  check(near(es[0].p![1][0], 30) && near(es[1].p![0][0], 30) && near(es[1].p![0][1], 0), 'joined lines come to the fixed one');
  check(make('fix', es, ['a'], [], cs).length === 0, 'fixing twice adds nothing');
  es[0].d = 40;
  solve(es, cs);
  const bad = findConflicts(es, cs);
  check(bad.items.length > 0 && bad.fixes.includes(cs[1].id), 'resizing a fixed line is a conflict, and letting it go is a way out');
  delete es[0].d;
  solve(es, cs);
  const pt = make('fix', es, [], [{ e: 'b', k: 'p1' }], cs);
  check(analyzeDof(es, [...cs, ...pt]).dof === 0, 'fixing the last free point defines the sketch');
  const disc: SketchEntity = { id: 'd', t: 'circle', c: [3, 4], r: 5 };
  check(analyzeDof([disc], make('fix', [disc], ['d'])).dof === 0, 'a fixed circle keeps its centre and size');
  const arc: SketchEntity = { id: 'r', t: 'arc', c: [0, 0], p: [[5, 0], [0, 5]] };
  const held = make('fix', [arc], ['r']);
  check(solve([arc], held) && findConflicts([arc], held).items.length === 0 && analyzeDof([arc], held).dof === 0, 'a fixed arc is held without a conflict');

  // trimming the middle out of a fixed line leaves it fixed where it now ends
  const cut = [line('t', [0, 0], [30, 0]), line('u', [10, -5], [10, 5]), line('v', [20, -5], [20, 5])];
  const r = trim(cut, make('fix', cut, ['t']), 't', [15, 0]);
  check(typeof r !== 'string' && solve(r.ents, r.cons) && near(r.ents[0].p![1][0], 10), 'a trimmed fixed line keeps its new end');
}

// slots
{
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
  const s = slot([[0, 0], [30, 10]], 8);
  const es = s.ents;
  check(solve(es, s.cons) && findConflicts(es, s.cons).items.length === 0, 'a slot solves');
  check(analyzeDof(es, s.cons).dof === 5, `it can move, turn, and change length and width (${analyzeDof(es, s.cons).dof})`);
  const pin: SketchConstraint = { id: 'pin', t: 'coincident', a: { e: s.mid.id, k: 'p0' }, b: ORIGIN };
  const all: SketchConstraint[] = [...s.cons, slotWidth(s.sides, 8), pin, { id: 'h', t: 'h', e: s.mid.id }];
  s.mid.d = 40;
  check(solve(es, all) && analyzeDof(es, all).dof === 0, `centre, direction, length and width define it (${analyzeDof(es, all).dof})`);
  (all.find((c) => c.t === 'distance') as DistanceDim).v = 12;
  check(solve(es, all), 'a new width solves');
  const [end, start] = es.filter((e) => e.t === 'arc');
  const radius = (a: SketchEntity) => Math.hypot(a.p![0][0] - a.c![0], a.p![0][1] - a.c![1]);
  check(near(radius(end), 6) && near(radius(start), 6) && near(end.c![0], 40), 'both ends follow the width, and turn about the ends of the centreline');
  const around = slot({ id: 'mine', t: 'line', p: [[0, 0], [0, 20]] }, 6);
  check(around.ents.length === 4 && around.cons.some((c) => c.t === 'coincident' && c.b.e === 'mine'), 'a slot can go round a line that is already there');
}

// a rounded corner that is fully dimensioned counts as fully defined
{
  const r = rectLines([0, 0], [40, 20], uid);
  r.ents[0].d = 40;
  r.ents[1].d = 20;
  const pin: SketchConstraint = { id: 'pin', t: 'coincident', a: { e: r.ents[0].id, k: 'p0' }, b: ORIGIN };
  const f = fillet(r.ents, [...r.cons, pin], { e: r.ents[0].id, k: 'p1' }, 3);
  check(typeof f !== 'string' && solve(f.ents, f.cons) && analyzeDof(f.ents, f.cons).dof === 0, 'a sketch fillet leaves nothing free');
}

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
