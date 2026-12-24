/**
 * Keyboard shortcuts, and the ones the person changed. Each entry names an action that something on screen
 * publishes (src/commands/search.ts), so a key does exactly what its button or its line in the command search
 * does, and only while that is on offer. App listens for the keys; ShortcutsDialog edits them.
 *
 * Keys that end, accept or delete (Esc, Enter, Del) and the Ctrl ones belong to the editors and stay fixed.
 * Changes are kept in this browser (localStorage), as {action id: key, or '' for none}.
 *
 * UI-free apart from the hook: runs in the browser and in Node.
 */
import { useSyncExternalStore } from 'react';
import { COMMANDS, meta } from './commands';

/** Where a shortcut works. Two actions can share a key unless both work in the same place. */
export type Where = 'anywhere' | 'part' | 'sketch' | 'assembly';
export interface Shortcut {
  /** id of the published action */
  id: string;
  title: string;
  where: Where;
  /** keys it has until the person picks another, such as "Shift+E" */
  keys: string[];
}
export const WHERE_LABEL: Record<Where, string> = { anywhere: 'Anywhere', part: 'Part Studio', sketch: 'Sketch', assembly: 'Assembly' };

const list = (where: Where, rows: [id: string, title: string, ...keys: string[]][]): Shortcut[] => rows.map(([id, title, ...keys]) => ({ id, title, where, keys }));

/** Part Studio tools, in toolbar order; their names and keys come from the command list. */
const PART_TOOLS = ['sketch', 'extrude', 'revolve', 'sweep', 'fillet', 'chamfer', 'draft', 'shell', 'moveFace', 'boolean', 'split', 'plane', 'helix'];

export const SHORTCUTS: Shortcut[] = [
  ...list('anywhere', [
    ['app.search', 'Search tools and commands', 'S'],
    ['doc.shortcuts', 'Keyboard shortcuts', '?'],
    ['doc.variables', 'Variables'],
    ['view.fit', 'Zoom to fit', 'F'],
    ['view.front', 'Front view', '1'],
    ['view.back', 'Back view', '2'],
    ['view.left', 'Left view', '3'],
    ['view.right', 'Right view', '4'],
    ['view.top', 'Top view', '5'],
    ['view.bottom', 'Bottom view', '6'],
    ['view.iso', 'Isometric view', '7'],
    ['view.section', 'Section view'],
    ['view.measure', 'Measure'],
    ['tool.import', 'Import STEP'],
  ]),
  ...PART_TOOLS.map((t): Shortcut => {
    const m = meta('part.' + t);
    return { id: 'tool.' + t, title: m.label, where: 'part', keys: m.shortcut ? [m.shortcut] : [] };
  }),
  ...list('part', [['part.showAll', 'Show all parts'], ['part.exportStep', 'Export parts as STEP']]),
  ...list('sketch', [
    ['tool.line', 'Line', 'L'],
    ['tool.midLine', 'Midpoint line'],
    ['tool.rect', 'Rectangle', 'G', 'R'],
    ['tool.circle', 'Circle', 'C'],
    ['tool.arc', '3-point arc', 'A'],
    ['tool.tarc', 'Tangent arc'],
    ['tool.spline', 'Spline'],
    ['tool.slot', 'Slot'],
    ['tool.polygon', 'Inscribed polygon'],
    ['tool.construction', 'Construction', 'Q'],
    ['tool.use', 'Use / convert', 'U'],
    ['tool.sketchFillet', 'Sketch fillet'],
    ['tool.trim', 'Trim', 'M'],
    ['tool.offset', 'Offset', 'O'],
    ['tool.mirror', 'Mirror'],
    ['tool.linearPattern', 'Linear pattern'],
    ['tool.dim', 'Dimension', 'D'],
    ['tool.coincident', 'Coincident', 'I'],
    ['tool.concentric', 'Concentric', 'Shift+O'],
    ['tool.equal', 'Equal', 'E'],
    ['tool.parallel', 'Parallel', 'B'],
    ['tool.perpendicular', 'Perpendicular', 'Shift+L'],
    ['tool.horizontal', 'Horizontal', 'H'],
    ['tool.vertical', 'Vertical', 'V'],
    ['tool.midpoint', 'Midpoint', 'Shift+M'],
    ['tool.tangent', 'Tangent', 'T'],
    ['tool.fixSketch', 'Fix', 'Shift+J'],
    ['sketch.constraints', 'Show or hide constraints'],
    ['sketch.dim', 'Dim parts or show them normally'],
  ]),
  ...list('assembly', [
    ['tool.insert', 'Insert', COMMANDS.find((c) => c.id === 'asm.insert')!.shortcut!],
    ['tool.mateConnector', 'Mate connector'],
    ['tool.fastened', 'Fastened mate'],
    ['tool.slider', 'Slider mate'],
    ['tool.planar', 'Planar mate'],
    ['tool.fix', 'Fix'],
    ['tool.group', 'Group'],
  ]),
];
const byId = new Map(SHORTCUTS.map((s) => [s.id, s]));

/** Always there, whatever the person changes; listed so nobody has to guess. */
export const FIXED: [key: string, what: string][] = [
  ['Ctrl+K', 'Search tools and commands'],
  ['Ctrl+Z', 'Undo'],
  ['Ctrl+Y', 'Redo'],
  ['Ctrl+S', 'Save to file'],
  ['Enter', 'Accept, or finish the sketch'],
  ['Esc', 'Cancel, or stop the tool'],
  ['Del', 'Delete what is selected'],
  ['[ and ]', 'Fewer or more polygon sides, while drawing one'],
];

export type Changes = Record<string, string>;
const KEY = 'rs-shortcuts';
function load(): Changes {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return Object.fromEntries(Object.entries(v ?? {}).filter(([id, k]) => byId.has(id) && typeof k === 'string')) as Changes;
  } catch {
    return {};
  }
}
let changed: Changes = load();
const listeners = new Set<() => void>();
function save(next: Changes) {
  changed = next;
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* storage blocked: they last until the page closes */ }
  listeners.forEach((l) => l());
}
// changed in another window of this browser
if (typeof window !== 'undefined') window.addEventListener('storage', (e) => { if (e.key === KEY) { changed = load(); listeners.forEach((l) => l()); } });

/** The person's changes; the component draws again when they change. */
export const useShortcuts = () => useSyncExternalStore((l) => { listeners.add(l); return () => void listeners.delete(l); }, () => changed, () => changed);

/** The keys an action has now. */
export function keysOf(id: string, ch: Changes = changed): string[] {
  const own = ch[id];
  return own === undefined ? (byId.get(id)?.keys ?? []) : own ? [own] : [];
}
/** An action's key as shown next to its name, or undefined when it has none. */
export const keyFor = (id: string): string | undefined => keysOf(id)[0];
/** "Zoom to fit (F)", for tooltips. */
export const withKey = (title: string, id: string) => (keyFor(id) ? `${title} (${keyFor(id)})` : title);

/** Actions a key runs, for whichever of them is on offer. */
export const actionsFor = (key: string, ch: Changes = changed) => SHORTCUTS.filter((s) => keysOf(s.id, ch).includes(key)).map((s) => s.id);

const overlap = (a: Where, b: Where) => a === b || a === 'anywhere' || b === 'anywhere';
/** Other actions that already have this key somewhere `id` works. */
export function clashes(id: string, key: string, ch: Changes = changed): Shortcut[] {
  const me = byId.get(id)!;
  return SHORTCUTS.filter((s) => s.id !== id && overlap(s.where, me.where) && keysOf(s.id, ch).includes(key));
}

/** The changes with `key` given to one action ('' for none, null for its usual keys), and taken from any it clashes with. */
export function assign(id: string, key: string | null, ch: Changes = changed): Changes {
  const next = { ...ch };
  const usual = byId.get(id)!.keys;
  if (key === null || (usual.length <= 1 && key === (usual[0] ?? ''))) delete next[id];
  else next[id] = key;
  for (const k of keysOf(id, next)) for (const other of clashes(id, k, next)) next[other.id] = keysOf(other.id, next).find((x) => x !== k) ?? '';
  return next;
}
export const setShortcut = (id: string, key: string | null) => save(assign(id, key));
export const resetShortcuts = () => save({});

/** The key pressed, written as in the list ("Shift+E", "7", "?"), or null for one that can't be a shortcut. */
export function keyPressed(e: Pick<KeyboardEvent, 'key' | 'code' | 'shiftKey' | 'ctrlKey' | 'metaKey' | 'altKey'>): string | null {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  const shift = e.shiftKey ? 'Shift+' : '';
  if (/^\p{L}$/u.test(e.key)) return shift + e.key.toUpperCase();
  const digit = /^(?:Digit|Numpad)(\d)$/.exec(e.code)?.[1];
  // Shift turns a digit into a sign; the sign alone names it on this keyboard ("?" needs Shift on most)
  if (/^\d$/.test(e.key)) return shift + e.key;
  if (digit && e.shiftKey && e.code.startsWith('Digit') && e.key.length === 1 && e.key !== '?') return 'Shift+' + digit;
  return e.key.length === 1 && e.key !== ' ' && e.key !== '[' && e.key !== ']' ? e.key : null;
}
