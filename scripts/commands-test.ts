// Checks the command registry without the geometry kernel: npm run test:commands
import { actionsFor, assign, clashes, keyPressed, keysOf, SHORTCUTS } from '../src/commands/shortcuts';
import { COMMANDS, runCommand, searchCommands, CommandError } from '../src/commands/commands';
import { findActions, type SearchAction } from '../src/commands/search';
import { blankDocument } from '../src/model/library';
import type { PartStudio } from '../src/model/document';

let failures = 0;
const check = (name: string, ok: boolean, extra = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? `  (${extra})` : ''}`);
  if (!ok) failures++;
};
const throws = (fn: () => unknown, re: RegExp) => {
  try { fn(); return false; } catch (e) { return e instanceof CommandError && re.test(e.message); }
};

const ids = new Set<string>();
for (const c of COMMANDS) {
  check(`${c.id} has a title, group and description`, !!(c.title && c.group && c.doc));
  check(`${c.id} is unique`, !ids.has(c.id));
  ids.add(c.id);
}
const keys = COMMANDS.filter((c) => c.shortcut).map((c) => c.shortcut);
check('shortcuts are unique', new Set(keys).size === keys.length, keys.join(' '));
check('search "bevel" finds Chamfer first', searchCommands('bevel')[0]?.id === 'part.chamfer');
check('search "pocket" finds Extrude', searchCommands('pocket')[0]?.id === 'part.extrude');

const act = (id: string, title: string, more: Partial<SearchAction> = {}): SearchAction => ({ id, title, run: () => {}, ...more });
const acts = [act('ext', 'Extrude', { disabled: 'busy', aliases: ['cut'] }), act('skf', 'Sketch fillet', { aliases: ['fillet'] }), act('fil', 'Fillet', { after: true }), act('fit', 'Zoom to fit', { quiet: true }), act('trim', 'Trim', { aliases: ['cut'] })];
const found = (q: string, recent: string[] = []) => findActions(q, acts, recent).map((a) => a.id).join(' ');
check('in a sketch, "fillet" finds Sketch fillet before Fillet', found('fillet') === 'skf fil', found('fillet'));
check('tools that can run come before greyed ones', found('cut') === 'trim ext', found('cut'));
check('nothing typed: recent first, quiet ones left out', found('', ['trim']) === 'trim ext skf', found('', ['trim']));
check('words match in any order', found('fillet sketch') === 'skf');
check('no match finds nothing', found('zzz') === '');

// keyboard shortcuts
{
  const press = (key: string, code = '', mod: { shiftKey?: boolean; ctrlKey?: boolean } = {}) => keyPressed({ key, code, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, ...mod });
  check('keys are named', press('e', 'KeyE') === 'E' && press('E', 'KeyE', { shiftKey: true }) === 'Shift+E' && press('E', 'KeyE') === 'E' && press('!', 'Digit1', { shiftKey: true }) === 'Shift+1' && press('?', 'Slash', { shiftKey: true }) === '?' && press('7', 'Numpad7') === '7');
  check('keys that mean something else are left alone', [press('Enter'), press('Escape'), press(' '), press('['), press('c', 'KeyC', { ctrlKey: true }), press('Shift')].every((k) => k === null));
  check('no two actions share a key where both work', SHORTCUTS.every((s) => s.keys.every((k) => clashes(s.id, k, {}).length === 0)));
  check('ids are unique', new Set(SHORTCUTS.map((s) => s.id)).size === SHORTCUTS.length);
  check('the same key can differ by place', actionsFor('I', {}).join() === 'tool.coincident,tool.insert' && clashes('tool.insert', 'L', {}).length === 0);
  const f = assign('tool.sketchFillet', 'F', {});
  check('taking a key removes it from what had it', keysOf('tool.sketchFillet', f).join() === 'F' && keysOf('view.fit', f).length === 0);
  check('giving it back restores both', JSON.stringify(assign('view.fit', null, assign('tool.sketchFillet', null, f))) === '{}');
  const back = assign('view.fit', null, f);
  check('a reset takes the usual key back', keysOf('view.fit', back).join() === 'F' && keysOf('tool.sketchFillet', back).length === 0);
  check('a tool with two keys keeps the other', keysOf('tool.rect', assign('tool.tarc', 'R', {})).join() === 'G');
  check('no key at all is possible', keysOf('tool.trim', assign('tool.trim', '', {})).length === 0);
}

let doc = blankDocument('Test');
doc = runCommand(doc, 'part.sketch', { plane: 'Front', ents: [{ t: 'rect', p: [[0, 0], [2, 1]] }] }).doc;
const r = runCommand(doc, 'part.extrude', { depth: '1 in' });
doc = r.doc;
const ps = () => doc.tabs.find((t) => t.kind === 'partStudio') as PartStudio;
const ex = ps().features.find((f) => f.id === r.created?.id) as unknown as { depth: number; sketch: string };
check('extrude takes unit strings', Math.abs(ex.depth - 25.4) < 1e-9, String(ex.depth));
check('extrude picks the last sketch', ex.sketch === ps().features[0].id);
doc = runCommand(doc, 'part.edit', { feature: 'Extrude 1', set: { depth: 40 } }).doc;
check('part.edit changes the depth', (ps().features[1] as unknown as { depth: number }).depth === 40);
doc = runCommand(doc, 'part.rollback', { to: 'Sketch 1' }).doc;
const s2 = runCommand(doc, 'part.sketch', { plane: 'Top', ents: [{ t: 'circle', c: [0, 0], r: 3 }] });
check('new features go in at the rollback bar', ps().features.length === 2 && s2.doc.tabs.some((t) => t.kind === 'partStudio' && t.features[1].id === s2.created?.id));
check('unknown inputs are refused', throws(() => runCommand(doc, 'part.extrude', { depth: 3, revrse: true }), /no input "revrse"/));
check('missing inputs are refused', throws(() => runCommand(doc, 'part.fillet', { radius: 2 }), /needs edges/));
check('unknown parts are refused', throws(() => runCommand(doc, 'part.fillet', { edges: [{ part: 'Part 7', edge: 1 }], radius: 2 }), /No part "Part 7"/));
check('known part names resolve', runCommand(doc, 'part.fillet', { edges: [{ part: 'Part 1', edge: 1 }], radius: 2 }, [{ tab: ps().id, id: 'body1', name: 'Part 1' }]).doc.tabs.some((t) => t.kind === 'partStudio' && t.features.some((f) => JSON.stringify(f).includes('"b":"body1"'))));
check('bad units are refused', throws(() => runCommand(doc, 'doc.units', { units: 'cubits' }), /must be one of/));
{
  const parts = [{ tab: ps().id, id: 'body1', name: 'Part 1' }];
  const made = (id: string, args: Record<string, unknown>) => {
    const res = runCommand(doc, id, args, parts);
    return (res.doc.tabs.find((t) => t.kind === 'partStudio') as PartStudio).features.find((f) => f.id === res.created?.id) as unknown as { scope?: string[]; side?: string };
  };
  check('extrude cuts the parts it is given', made('part.extrude', { depth: 5, op: 'remove', scope: ['Part 1'] }).scope?.join() === 'body1');
  check('extrude without parts leaves scope out', !('scope' in made('part.extrude', { depth: 5, op: 'remove' })));
  check('shell goes inward', made('part.shell', { faces: [{ part: 'Part 1', face: 0 }], thickness: 2 }).side === 'in');
  check('shell can go outward', made('part.shell', { faces: [{ part: 'Part 1', face: 0 }], thickness: 2, outward: true }).side === 'out');
}
doc = runCommand(doc, 'tab.addAssembly', {}).doc;
check('tab.addAssembly adds a tab', doc.tabs.filter((t) => t.kind === 'assembly').length === 2);

{
  const d = runCommand(blankDocument('Slots'), 'part.sketch', { ents: [{ t: 'slot', p: [[0, 0], [30, 0]], w: 8 }] }).doc;
  const f = (d.tabs.find((t) => t.kind === 'partStudio') as PartStudio).features[0];
  check('part.sketch draws a slot with its width', f.type === 'sketch' && f.ents.length === 5 && !!f.cons?.some((c) => c.t === 'distance' && c.v === 8));
  check('a slot needs two ends', throws(() => runCommand(blankDocument('Slots'), 'part.sketch', { ents: [{ t: 'slot', p: [[0, 0], [0, 0]], w: 8 }] }), /two different points/));
}
console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
