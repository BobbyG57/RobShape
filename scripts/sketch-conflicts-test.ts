// Over-defined sketches: the solver names the constraints and dimensions that fight, and which one to
// delete. Run with `npm run test:sketch`.
import { findConflicts, rectLines, solve, dimItem } from '../src/partstudio/solver';
import type { SketchConstraint } from '../src/model/document';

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

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
