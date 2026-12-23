// Formulas in inputs and document variables: npm run test:variables
import { CommandError, runCommand } from '../src/commands/commands';
import type { Assembly, PartStudio, RsDocument, SketchFeature } from '../src/model/document';
import { normalizeDocument } from '../src/model/document';
import { blankDocument } from '../src/model/library';
import { parseInput, parseLength, parseNumber, type LengthUnit } from '../src/model/units';
import { evaluateVariables, refreshVariables, variableProblems, variableUses } from '../src/model/variables';

let failures = 0;
const check = (name: string, ok: boolean, extra: unknown = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || extra === '' ? '' : `  (${JSON.stringify(extra)})`}`);
  if (!ok) failures++;
};
const near = (a: number | undefined, b: number) => a !== undefined && Math.abs(a - b) < 1e-6;
const refused = (fn: () => unknown, re: RegExp) => { try { fn(); return false; } catch (e) { return e instanceof CommandError && re.test(e.message) ? true : (console.log('    got:', String(e)), false); } };

// ---------- what could be typed before still reads the same ----------
const plain: [string, LengthUnit, number][] = [
  ['25', 'mm', 25], ['25/2', 'mm', 12.5], ['(10+5)/2', 'mm', 7.5], ['2*3in', 'mm', 152.4], ['1/2"', 'mm', 12.7], ['6 1/2"', 'mm', 165.1],
  [`3' 6"`, 'mm', 1066.8], [`3'-6"`, 'mm', 1066.8], [`3'-6 1/2"`, 'ft', 1079.5], ['1 ft 2 in', 'mm', 355.6], ['25.4mm', 'in', 25.4], ['2', 'in', 50.8],
  ['1 in + 2', 'mm', 27.4], ['-3', 'mm', -3], ['.5', 'in', 12.7], ['1e1', 'mm', 10], ['2 cm', 'mm', 20],
];
for (const [s, u, mm] of plain) check(`${s} in ${u} = ${mm} mm`, near(parseLength(s, u), mm), parseLength(s, u));
for (const bad of ['', 'abc', '2 in * 3 in', '1/0', '5 5', '(3', '2 deg deg in in']) check(`"${bad}" is refused`, Number.isNaN(parseLength(bad, 'mm')), parseLength(bad, 'mm'));
check('45 deg is a number', parseNumber('45 deg') === 45 && parseNumber('90/4') === 22.5);
check('a length is not a number', Number.isNaN(parseNumber('5 mm')));

// ---------- formulas ----------
const { scope } = evaluateVariables([
  { id: 'a', name: 'width', kind: 'length', value: 40 },
  { id: 'b', name: 'count', kind: 'number', value: 3 },
  { id: 'c', name: 'Wall', kind: 'length', value: 2 },
]);
const f = (s: string, kind: 'length' | 'number' = 'length', u: LengthUnit = 'mm') => parseInput(s, kind, u, scope);
check('#width / 2', near(f('#width / 2').value, 20) && f('#width / 2').expr === '#width / 2');
check('the # can be left off and is put back', f('width + wall').value === 42 && f('width + wall').expr === '#width + #wall', f('width + wall'));
check('names ignore case', f('#WIDTH').value === 40);
check('plain maths keeps no formula', f('25/2').expr === undefined);
const saved: [string, LengthUnit, number, string][] = [
  ['#width + 5', 'mm', 45, '#width + 5 mm'],
  ['#width + 1', 'in', 65.4, '#width + 1 in'],
  ['5 + #width', 'in', 167, '5 in + #width'],
  ['1 + 2 + #width', 'in', 116.2, '(1 + 2) in + #width'],
  ['#width - 6 1/2', 'in', -125.1, '#width - (6 1/2) in'],
  ['#count * 2', 'mm', 6, '(#count * 2) mm'],
  ['#count', 'in', 76.2, '(#count) in'],
  ['-1 + #width', 'in', 14.6, '(-1) in + #width'],
  ['max(#wall, 3)', 'in', 76.2, 'max(#wall, 3 in)'],
  [`#width + 3'-6"`, 'ft', 1106.8, `#width + 3'-6"`],
  ['(#width + 1) / #count', 'in', 21.8, '(#width + 1 in) / #count'],
];
for (const [s, u, mm, text] of saved) {
  const r = f(s, 'length', u);
  check(`${s} typed in ${u} is kept as ${text}`, near(r.value, mm) && r.expr === text, r);
  // saved formulas have to mean the same in any document unit
  for (const u2 of ['mm', 'in', 'ft'] as const) if (!near(f(r.expr!, 'length', u2).value, mm) || f(r.expr!, 'length', u2).expr !== r.expr) check(`  and reads the same in ${u2}`, false, f(r.expr!, 'length', u2));
}
check('a ratio of lengths is a number', f('#width / #wall', 'number').value === 20);
check('sin takes degrees', near(f('sin(30)', 'number').value, 0.5));
check('unknown names are named', f('#widht').error === 'No variable #widht', f('#widht').error);
check('a length in a number field says so', /plain number/.test(f('#width', 'number').error ?? ''));
check('two names side by side are refused', f('#width #wall').error !== undefined && f('#width 5').error !== undefined);

// ---------- in a document ----------
const run = (d: RsDocument, id: string, args: Record<string, unknown>) => runCommand(d, id, args).doc;
let doc = blankDocument('Test');
doc = run(doc, 'var.add', { name: 'width', value: 40 });
doc = run(doc, 'var.add', { name: '#height', value: '#width / 2' });
doc = run(doc, 'var.add', { name: 'tilt', value: 30, kind: 'number' });
check('a variable can use another', doc.variables![1].value === 20 && doc.variables![1].expr === '#width / 2');
doc = run(doc, 'part.sketch', { plane: 'Top', ents: [{ t: 'rect', p: [[0, 0]], w: '#width', h: '#height' }, { t: 'circle', c: [10, 10], d: '#height / 4' }] });
doc = run(doc, 'part.extrude', { depth: '#height + 5 mm' });
const ps = () => doc.tabs.find((t) => t.kind === 'partStudio') as PartStudio;
const sk = () => ps().features[0] as SketchFeature;
const ex = () => ps().features[1] as unknown as { depth: number; exprs?: Record<string, string> };
check('a feature keeps its number and its formula', ex().depth === 25 && ex().exprs?.depth === '#height + 5 mm', ex());

const before = doc;
doc = run(doc, 'var.set', { variable: 'width', value: 100 });
check('changing a variable changes what uses it, in order', doc.variables![1].value === 50 && ex().depth === 55, ex().depth);
const box = (s: SketchFeature) => { const p = s.ents.filter((e) => e.t === 'line').flatMap((e) => e.p!); return [0, 1].map((k) => Math.max(...p.map((q) => q[k])) - Math.min(...p.map((q) => q[k]))); };
check('the sketch moves with it', near(box(sk())[0], 100) && near(box(sk())[1], 50) && near(sk().ents[4].r, 6.25), box(sk()));
check('the document it came from is untouched', (before.tabs.find((t) => t.kind === 'partStudio') as PartStudio).features[1] !== (ex() as unknown));
check('nothing to do gives the same document', refreshVariables(doc) === doc);
check('it survives saving', JSON.stringify(refreshVariables(normalizeDocument(JSON.parse(JSON.stringify(doc))))) === JSON.stringify(normalizeDocument(doc)));
check('uses are listed', variableUses(doc).get('height')?.join() === 'Sketch 1,Extrude 1' && variableUses(doc).get('width')?.join() === '#height,Sketch 1', [...variableUses(doc)]);

doc = run(doc, 'doc.units', { units: 'in' });
check('changing the document unit changes no size', ex().depth === 55 && doc.variables![0].value === 100);
doc = run(doc, 'doc.units', { units: 'mm' });

doc = run(doc, 'var.rename', { variable: 'height', to: 'h2' });
check('renaming follows into formulas', ex().exprs?.depth === '#h2 + 5 mm' && variableProblems(doc).length === 0, ex().exprs);
check('names are checked', refused(() => run(doc, 'var.add', { name: 'mm', value: 1 }), /is a unit/) && refused(() => run(doc, 'var.add', { name: '2x', value: 1 }), /starting with a letter/) && refused(() => run(doc, 'var.add', { name: 'WIDTH', value: 1 }), /already a variable/));
check('circles are refused', refused(() => run(doc, 'var.set', { variable: 'width', value: '#h2 * 2' }), /depend on each other/) && refused(() => run(doc, 'var.set', { variable: 'width', value: '#width + 1' }), /uses itself/));
check('a typo is refused with its name', refused(() => run(doc, 'part.edit', { feature: 'Extrude 1', set: { depth: '#hieght' } }), /No variable #hieght/));
check('points do not follow variables', refused(() => run(doc, 'part.sketch', { ents: [{ t: 'line', p: [[0, 0], ['#width', 0]] }] }), /can't follow a variable/));

const small = run(doc, 'var.set', { variable: 'width', value: -5 });
check('a dimension that would be negative keeps its size and is reported', near(box((small.tabs.find((t) => t.kind === 'partStudio') as PartStudio).features[0] as SketchFeature)[0], 100) && variableProblems(small).some((x) => /more than zero/.test(x)), variableProblems(small));

const plainDepth = run(doc, 'part.edit', { feature: 'Extrude 1', set: { depth: 12 } });
const pd = (plainDepth.tabs.find((t) => t.kind === 'partStudio') as PartStudio).features[1] as unknown as { depth: number; exprs?: unknown };
check('a plain value lets go of the formula', pd.depth === 12 && pd.exprs === undefined);

doc = run(doc, 'var.delete', { variable: 'h2' });
check('deleting a variable keeps the sizes', ex().depth === 55 && ex().exprs === undefined && near(box(sk())[1], 50) && doc.variables!.length === 2);
doc = run(doc, 'var.set', { variable: 'width', value: 60 });
check('what else followed still does', near(box(sk())[0], 60) && near(box(sk())[1], 50), box(sk()));

// angle dimension between two lines from the origin
const angled = run(run(blankDocument('Angle'), 'var.add', { name: 'a', value: 30, kind: 'number' }), 'part.sketch', { ents: [{ id: 'x', t: 'line', p: [[0, 0], [10, 0]] }, { id: 'y', t: 'line', p: [[0, 0], [10 * Math.cos(Math.PI / 6), 5]] }] });
const as = () => (angled.tabs.find((t) => t.kind === 'partStudio') as PartStudio).features[0] as SketchFeature;
as().cons = [{ id: 'h', t: 'h', e: 'x' }, { id: 'ang', t: 'angle', e: 'x', f: 'y', v: 30, se: 1, sf: 1, s: 1, expr: '#a' }];
const turned = (run(angled, 'var.set', { variable: 'a', value: 75 }).tabs.find((t) => t.kind === 'partStudio') as PartStudio).features[0] as SketchFeature;
const [p0, p1] = turned.ents[1].p!;
check('an angle dimension follows', Math.abs((Math.atan2(p1[1] - p0[1], p1[0] - p0[0]) * 180) / Math.PI - 75) < 1e-4);

// distance dimension between two points
const gap = run(run(blankDocument('Distance'), 'var.add', { name: 'gap', value: 20 }), 'part.sketch', { ents: [{ id: 'a', t: 'circle', c: [0, 0], d: 5 }, { id: 'b', t: 'circle', c: [20, 0], d: 5 }] });
const gs = (d: RsDocument) => (d.tabs.find((t) => t.kind === 'partStudio') as PartStudio).features[0] as SketchFeature;
gs(gap).cons = [{ id: 'd', t: 'distance', a: { e: 'a', k: 'c' }, b: { e: 'b', k: 'c' }, v: 20, s: 1, expr: '#gap * 2' }];
const span = (d: RsDocument) => { const [a, b] = gs(d).ents; return Math.hypot(a.c![0] - b.c![0], a.c![1] - b.c![1]); };
const wide = run(gap, 'var.set', { variable: 'gap', value: 35 });
check('a distance dimension follows', near(span(wide), 70), span(wide));
check('its use is listed, and renamed', variableUses(wide).get('gap')?.join() === 'Sketch 1' && (gs(run(wide, 'var.rename', { variable: 'gap', to: 'g' })).cons![0] as { expr?: string }).expr === '#g * 2');
const zero = run(wide, 'var.set', { variable: 'gap', value: 0 });
check('a distance of zero keeps its size and is reported', near(span(zero), 70) && variableProblems(zero).some((x) => /more than zero/.test(x)), variableProblems(zero));
const loose = gs(run(wide, 'var.delete', { variable: 'gap' })).cons![0] as { v: number; expr?: string };
check('without its variable it is a plain distance', loose.v === 70 && loose.expr === undefined);

// mates and mate connectors
let as2 = run(run(blankDocument('Mates'), 'var.add', { name: 'gap', value: 20 }), 'var.add', { name: 'turn', value: 45, kind: 'number' });
as2 = run(run(as2, 'part.sketch', { ents: [{ t: 'rect', p: [[0, 0], [10, 10]] }] }), 'part.extrude', { depth: 5 });
if (!as2.tabs.some((t) => t.kind === 'assembly')) as2 = run(as2, 'tab.add', { kind: 'assembly' });
const asm = (d: RsDocument) => d.tabs.find((t) => t.kind === 'assembly') as Assembly;
for (const name of ['A', 'B']) as2 = run(as2, 'asm.insert', { part: 'Extrude 1', name });
const pair = { a: { instance: 'B', connector: 'f0' }, b: { instance: 'A', connector: 'f1' } };
as2 = run(as2, 'asm.mate', { type: 'slider', ...pair, set: { value: '#gap / 2', max: '#gap * 2', x: '#gap', angle: '#turn' } });
as2 = run(as2, 'asm.mate', { type: 'planar', ...pair, set: { value: '#turn', u: '#gap' } });
as2 = run(as2, 'asm.mate', { type: 'revolute', ...pair, set: { value: '#turn * 4' } });
asm(as2).connectors = [{ id: 'mc1', name: 'Mate connector 1', inst: asm(as2).instances[0].id, base: 'f0', offset: [0, 1, 20], angle: 0, flip: false, rot90: 0, exprs: { z: '#gap', angle: '#turn' } }];
const moved = run(run(as2, 'var.set', { variable: 'gap', value: 50 }), 'var.set', { variable: 'turn', value: 60 });
const [sl, pl, rv] = asm(moved).mates;
check('a slider follows, with its limit and offset', sl.value === 25 && sl.max === 100 && sl.offset!.x === 50 && sl.offset!.angle === 60, sl);
check('a planar mate follows in degrees and mm', pl.value === 60 && pl.u === 50, pl);
check('a free hinge wraps round', near(rv.value, -120), rv.value);
check('a mate connector follows', asm(moved).connectors![0].offset.join() === '0,1,50' && asm(moved).connectors![0].angle === 60, asm(moved).connectors);
check('nothing to do keeps the same document with mates', refreshVariables(moved) === moved);
check('mates are listed as uses', /Slider 1,Planar 1,Mate connector 1$/.test(variableUses(moved).get('gap')!.join()), variableUses(moved).get('gap'));
check('kinds are checked', refused(() => run(moved, 'asm.editMate', { mate: 'Slider 1', set: { value: '#gap * #gap' } }), /./) && refused(() => run(moved, 'asm.editMate', { mate: 'Planar 1', set: { value: '#gap' } }), /plain number/) && refused(() => run(moved, 'asm.editMate', { mate: 'Slider 1', set: { u: 3 } }), /no "u"/));
const capped = run(moved, 'asm.editMate', { mate: 'Slider 1', set: { max: 10 } });
check('a mate stops at its limit and says so', asm(capped).mates[0].value === 10 && variableProblems(capped).some((x) => /limits/.test(x)), variableProblems(capped));
const cut = run(moved, 'var.delete', { variable: 'gap' });
check('deleting the variable leaves the mate where it is', asm(cut).mates[0].value === 25 && Object.keys(asm(cut).mates[0].exprs!).join() === 'angle');
check('mates survive saving', JSON.stringify(normalizeDocument(JSON.parse(JSON.stringify(moved)))) === JSON.stringify(normalizeDocument(moved)) && asm(normalizeDocument(moved)).mates[0].exprs?.value === '#gap / 2');

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
