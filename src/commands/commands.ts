/**
 * The command layer: every modeling action as a named command with documented inputs, applied to a
 * document as plain JSON. The toolbar, the keyboard, the browser console (`robshape.run(...)`), the
 * headless CLI (scripts/rs.ts) and Claude all go through the same list, so a tool has one name, one set
 * of inputs and one behaviour everywhere.
 *
 * A command never touches the screen or the geometry kernel: run(doc, args) returns the changed
 * document. Lengths are mm, or a string with a unit ("1/2 in", "3'-6\"", "25 mm") or a formula with the
 * document's variables ("#width / 2"), which keeps following them. Tabs, features and
 * parts can be named by id or by their visible name. Face and edge picks are {part, face} / {part, edge}
 * indices as `rs inspect` lists them; the kernel signs them on the next rebuild (kernel/refs.js).
 *
 * UI-free: runs in the browser and in Node.
 */
import { slot, slotWidth } from '../partstudio/sketchOps';
import {
  emptyAssembly,
  emptyPartStudio,
  nextName,
  uid,
  type Assembly,
  type Feature,
  type FeatureType,
  type Mate, type MateType,
  type PartStudio,
  type RsDocument,
  type SketchConstraint,
  type SketchEntity,
  type Tab,
  type Variable,
  type Vec2,
} from '../model/document';
import { badVarName, getVarScope, MM_PER, parseInput, setVarScope, type LengthUnit, type VarScope } from '../model/units';
import { clampMate, deleteVariable, evaluateVariables, mateFieldKind, refreshVariables, renameVariable } from '../model/variables';
import { rectLines } from '../partstudio/solver';

export type ParamType = 'string' | 'number' | 'length' | 'angle' | 'boolean' | 'enum' | 'json';
export interface ParamSpec {
  name: string;
  type: ParamType;
  required?: boolean;
  options?: string[];
  doc: string;
}
export type CommandGroup = 'document' | 'part' | 'assembly';
export interface CommandResult {
  doc: RsDocument;
  /** what the command made, e.g. the new feature or tab */
  created?: { kind: 'tab' | 'feature' | 'instance' | 'mate' | 'group'; id: string; name: string };
  message?: string;
}
export interface Command {
  id: string;
  title: string;
  group: CommandGroup;
  /** other words people use for it ("bevel" for chamfer); the command search matches these too */
  aliases?: string[];
  /** its key until the person picks another (src/commands/shortcuts.ts) */
  shortcut?: string;
  /** icon name in components/icons.tsx */
  icon?: string;
  doc: string;
  params: ParamSpec[];
  run: (doc: RsDocument, args: Args) => CommandResult;
}
export type Args = Record<string, unknown>;

export class CommandError extends Error {}
const fail = (msg: string): never => { throw new CommandError(msg); };

// ---------- argument helpers ----------
const norm = (s: string) => s.trim().toLowerCase();

/** Formulas read by length() and num() while a command builds one feature, by field; kept in its exprs. */
let formulas: Record<string, string> = {};
/** `field`: where the value is stored, when it can follow variables ("#width / 2"). */
function read(v: unknown, kind: 'length' | 'number', units: LengthUnit, what: string, field: string | null): number {
  if (typeof v === 'number' && isFinite(v)) return v;
  if (typeof v !== 'string') return fail(`${what}: not a ${kind} (${JSON.stringify(v)})${kind === 'length' ? '. Use mm, or a string like "1/2 in".' : ''}`);
  // a bare number in a string is mm here (the JSON interface is mm); "2 in" etc. convert
  const r = parseInput(v, kind, /^\s*-?[\d.]+\s*$/.test(v) ? 'mm' : units);
  if (r.error !== undefined) return fail(`${what}: ${r.error} (${JSON.stringify(v)})${kind === 'length' ? '. Use mm, or a string like "1/2 in".' : ''}`);
  if (r.expr) {
    if (!field) fail(`${what} can't follow a variable. Give a value`);
    formulas[field!] = r.expr;
  }
  return +r.value.toFixed(6);
}
const length = (v: unknown, units: LengthUnit, what: string, field: string | null = what) => read(v, 'length', units, what, field);
const num = (v: unknown, what: string) => read(v, 'number', 'mm', what, what);

/** A tab by id or name (any case); `kind` limits it; with no name, the only (or first) tab of that kind. */
export function findTab<K extends Tab['kind']>(doc: RsDocument, ref: unknown, kind: K): Extract<Tab, { kind: K }> {
  const tabs = doc.tabs.filter((t) => t.kind === kind) as Extract<Tab, { kind: K }>[];
  const what = kind === 'partStudio' ? 'Part Studio' : 'Assembly';
  if (ref == null || ref === '') return tabs[0] ?? fail(`This document has no ${what}`);
  const r = String(ref);
  return tabs.find((t) => t.id === r) ?? tabs.find((t) => norm(t.name) === norm(r)) ?? fail(`No ${what} called "${r}" (have: ${tabs.map((t) => t.name).join(', ') || 'none'})`);
}
export function findFeature(ps: PartStudio, ref: unknown): Feature {
  const r = String(ref ?? '');
  return ps.features.find((f) => f.id === r) ?? ps.features.find((f) => norm(f.name) === norm(r)) ?? fail(`No feature "${r}" in ${ps.name}`);
}
const featureId = (ps: PartStudio, ref: unknown) => findFeature(ps, ref).id;
/** a part: the id of the feature that made it (or an import part id like "f_x:solid"), or that feature's name */
/** Built part names ("Part 1") known to the caller, so inputs can name parts the way the Parts list shows them. */
export interface PartName {
  tab: string;
  id: string;
  name: string;
}
let knownParts: PartName[] = [];
const partId = (ps: PartStudio, ref: unknown) => {
  const r = String(ref ?? '');
  if (r.includes(':')) return r;
  return (
    ps.features.find((f) => f.id === r)?.id ??
    knownParts.find((p) => p.tab === ps.id && (p.id === r || norm(p.name) === norm(r)))?.id ??
    ps.features.find((f) => norm(f.name) === norm(r))?.id ??
    fail(`No part "${r}" in ${ps.name}. Use a part name from rs inspect, or its part id`)
  );
};
function replaceTab(doc: RsDocument, tab: Tab): RsDocument {
  return { ...doc, tabs: doc.tabs.map((t) => (t.id === tab.id ? tab : t)) };
}
const list = (v: unknown): unknown[] => (v == null ? [] : Array.isArray(v) ? v : [v]);

function edgeRefs(ps: PartStudio, v: unknown) {
  const refs = list(v).map((x) => {
    const o = (x ?? {}) as Record<string, unknown>;
    const e = o.edge ?? o.e;
    if (typeof e !== 'number') fail('Each edge is {part, edge} with the edge number from rs inspect');
    return { b: partId(ps, o.part ?? o.b), e: e as number };
  });
  return refs.length ? refs : fail('Pick at least one edge');
}
function faceRefs(ps: PartStudio, v: unknown, allowEmpty = false) {
  const refs = list(v).map((x) => {
    const o = (x ?? {}) as Record<string, unknown>;
    const f = o.face ?? o.f;
    if (typeof f !== 'number') fail('Each face is {part, face} with the face number from rs inspect');
    return { b: partId(ps, o.part ?? o.b), f: f as number };
  });
  return refs.length || allowEmpty ? refs : fail('Pick at least one face');
}

// ---------- sketches ----------
const PLANES: Record<string, 'XY' | 'XZ' | 'YZ'> = { top: 'XY', xy: 'XY', front: 'XZ', xz: 'XZ', right: 'YZ', yz: 'YZ' };

/**
 * Sketch entities from a compact list. Lengths in each entity are mm (or unit strings):
 *   {t:'line', p:[[x,y],[x,y]]}  {t:'circle', c:[x,y], r}  {t:'arc', c, p:[start,end]} (counter-clockwise)
 *   {t:'rect', p:[[x,y],[x,y]]} (two corners: four constrained lines), or p:[corner] with w and h
 *   {t:'slot', p:[[x,y],[x,y]], w} (ends of its centreline, and its width as a dimension)
 *   {t:'spline', pts:[...]}
 *   a circle's d, a slot's w and a rect's w and h can be formulas with variables ("#width / 2")
 *   construction: true on any of them.
 */
function sketchEntities(v: unknown, units: LengthUnit): { ents: SketchEntity[]; cons: SketchConstraint[] } {
  const ents: SketchEntity[] = [];
  const cons: SketchConstraint[] = [];
  const L = (x: unknown) => length(x, units, 'A sketch point or size', null);
  /** a driving dimension (d or dd), which can follow variables */
  const dim = (key: 'd' | 'dd', v: unknown) => {
    formulas = {};
    const value = length(v, units, 'dimension', key);
    const exprs = formulas;
    formulas = {};
    if (!(value > 0)) fail('A dimension must be more than zero');
    return { [key]: value, ...(exprs[key] ? { exprs } : {}) } as { d: number; dd: number; exprs?: Record<string, string> };
  };
  const pt = (p: unknown): Vec2 => (Array.isArray(p) && p.length === 2 ? [L(p[0]), L(p[1])] : fail(`Not a point: ${JSON.stringify(p)}`));
  for (const raw of list(v)) {
    const e = (raw ?? {}) as Record<string, unknown>;
    const construction = e.construction ? { construction: true } : {};
    const id = typeof e.id === 'string' ? e.id : uid('e');
    switch (e.t) {
      case 'rect': {
        const [a, b0] = list(e.p).map(pt);
        // {p:[corner], w, h}: width and height as dimensions, which can follow variables
        const w = e.w != null ? dim('d', e.w) : null, h = e.h != null ? dim('d', e.h) : null;
        if (!b0 && !(w && h)) fail('A rect needs two corners, or one corner with w and h');
        const b: Vec2 = [w ? a[0] + w.d : b0[0], h ? a[1] + h.d : b0[1]];
        const r = rectLines(a, b, () => uid('e'), !!e.construction);
        if (w) Object.assign(r.ents[0], w);
        if (h) Object.assign(r.ents[1], h);
        ents.push(...r.ents);
        cons.push(...r.cons);
        break;
      }
      case 'slot': {
        const [a, b] = list(e.p).map(pt);
        if (!a || !b || (a[0] === b[0] && a[1] === b[1])) fail('A slot needs two different points, the ends of its centreline');
        const w = dim('d', e.w);
        const r = slot([a, b], w.d, !!e.construction);
        ents.push(...r.ents);
        cons.push(...r.cons, slotWidth(r.sides, w.d, w.exprs?.d));
        break;
      }
      case 'line':
        ents.push({ id, t: 'line', p: [pt(list(e.p)[0]), pt(list(e.p)[1])], ...construction });
        break;
      case 'circle':
        if (e.d != null) {
          const d = dim('dd', e.d);
          // a plain number only sizes the circle; a formula stays as its diameter dimension
          ents.push({ id, t: 'circle', c: pt(e.c), r: d.dd / 2, ...(d.exprs ? d : {}), ...construction });
        } else ents.push({ id, t: 'circle', c: pt(e.c), r: L(e.r), ...construction });
        break;
      case 'arc':
        ents.push({ id, t: 'arc', c: pt(e.c), p: [pt(list(e.p)[0]), pt(list(e.p)[1])], ...construction });
        break;
      case 'spline':
        ents.push({ id, t: 'spline', pts: list(e.pts).map(pt), ...construction });
        break;
      default:
        fail(`Unknown sketch entity ${JSON.stringify(e.t)} (use line, rect, circle, arc, slot, spline)`);
    }
  }
  return { ents, cons };
}

// ---------- adding features ----------
interface AddOpts { tab?: unknown; name?: unknown; at?: unknown }
/** Insert a feature at the rollback bar (or before `at`), like the editor does. */
function addFeature(doc: RsDocument, args: AddOpts, type: FeatureType, build: (ps: PartStudio, units: LengthUnit) => Record<string, unknown>): CommandResult {
  const ps = findTab(doc, args.tab, 'partStudio');
  const units = doc.units ?? 'mm';
  const label = FEATURE_TITLE[type];
  const name = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : nextName(label, ps.features.map((f) => f.name));
  formulas = {};
  const built = build(ps, units);
  const f = { id: uid('f'), name, type, ...built, ...(Object.keys(formulas).length ? { exprs: formulas } : {}) } as unknown as Feature;
  let index = ps.rollback == null ? ps.features.length : ps.rollback;
  if (args.at != null) index = ps.features.indexOf(findFeature(ps, args.at));
  const features = [...ps.features];
  features.splice(index, 0, f);
  const rollback = ps.rollback == null ? null : ps.rollback + 1;
  return { doc: replaceTab(doc, { ...ps, features, rollback }), created: { kind: 'feature', id: f.id, name } };
}

export const FEATURE_TITLE: Record<FeatureType, string> = {
  sketch: 'Sketch', import: 'Import', extrude: 'Extrude', revolve: 'Revolve', fillet: 'Fillet', chamfer: 'Chamfer',
  shell: 'Shell', moveFace: 'Move face', boolean: 'Boolean', plane: 'Plane', sweep: 'Sweep', split: 'Split', draft: 'Draft', helix: 'Helix',
};

const OPS = ['new', 'add', 'remove', 'intersect'];
const tabParam: ParamSpec = { name: 'tab', type: 'string', doc: 'Part Studio (name or id); the first one when left out' };
const nameParam: ParamSpec = { name: 'name', type: 'string', doc: 'feature name; "Extrude 2" style when left out' };
const atParam: ParamSpec = { name: 'at', type: 'string', doc: 'insert before this feature; at the rollback bar when left out' };
const opParam: ParamSpec = { name: 'op', type: 'enum', options: OPS, doc: 'new part, add to, remove from or intersect with the last part (default: add, or new for the first part)' };
const scopeParam: ParamSpec = { name: 'scope', type: 'json', doc: 'part, or list of parts, to add to, cut or intersect. When left out: the part whose face the sketch is on; otherwise Remove cuts every part, Add and Intersect change the newest' };
/** The parts a feature changes: as given, else the part its sketch sits on. */
const scopeOf = (ps: PartStudio, a: Args, op: string, sketch: string): { scope?: string[] } => {
  if (op === 'new') return {};
  if (a.scope != null) {
    const ids = [...new Set(list(a.scope).map((p) => partId(ps, p)))];
    if (!ids.length) fail('scope needs at least one part');
    if (op !== 'remove' && ids.length > 1) fail(`${op} changes one part; use part.boolean to join parts`);
    return { scope: ids };
  }
  const sk = ps.features.find((f) => f.id === sketch);
  return sk?.type === 'sketch' && sk.face ? { scope: [sk.face.b] } : {};
};
/** op, sketch and scope, shared by extrude, revolve and sweep */
const profileOf = (ps: PartStudio, a: Args) => {
  const sketch = sketchRef(ps, a.sketch), op = defaultOp(ps, a.op);
  return { sketch, op, ...scopeOf(ps, a, op, sketch) };
};
const defaultOp = (ps: PartStudio, v: unknown) => {
  if (v != null) return OPS.includes(String(v)) ? String(v) : fail(`op must be one of ${OPS.join(', ')}`);
  return ps.features.some((f) => !f.suppressed && ['extrude', 'revolve', 'sweep', 'import'].includes(f.type)) ? 'add' : 'new';
};
const sketchRef = (ps: PartStudio, v: unknown) => {
  if (v == null) {
    const last = [...ps.features].reverse().find((f) => f.type === 'sketch');
    return last?.id ?? fail('Name the sketch to use');
  }
  const f = findFeature(ps, v);
  return f.type === 'sketch' ? f.id : fail(`"${f.name}" is not a sketch`);
};

const partCommands: Command[] = [
  {
    id: 'part.sketch', title: 'Sketch', group: 'part', icon: 'sketch', shortcut: 'Shift+S', aliases: ['draw', 'profile'],
    doc: 'A sketch on a plane (Top, Front, Right), a Plane feature or a flat face.',
    params: [tabParam, nameParam, atParam,
      { name: 'plane', type: 'string', doc: 'Top, Front or Right (also XY, XZ, YZ), or the name of a Plane feature' },
      { name: 'offset', type: 'length', doc: 'distance from a default plane' },
      { name: 'face', type: 'json', doc: '{part, face}: sketch on a flat face instead' },
      { name: 'ents', type: 'json', required: true, doc: 'entities: {t:"line",p:[[x,y],[x,y]]}, {t:"rect",p:[corner,corner]} or p:[corner],w,h, {t:"circle",c:[x,y],r} or d, {t:"arc",c,p:[start,end]}, {t:"spline",pts}; construction:true' }],
    run: (doc, a) => addFeature(doc, a, 'sketch', (ps, u) => {
      const { ents, cons } = sketchEntities(a.ents, u);
      const out: Record<string, unknown> = { plane: 'XY', offset: a.offset != null ? length(a.offset, u, 'offset') : 0, ents, cons };
      if (a.face != null) out.face = faceRefs(ps, a.face)[0];
      else if (a.plane != null) {
        const p = PLANES[norm(String(a.plane))];
        if (p) out.plane = p;
        else {
          const pf = findFeature(ps, a.plane);
          if (pf.type !== 'plane') fail(`"${pf.name}" is not a plane`);
          out.planeRef = pf.id;
        }
      }
      return out;
    }),
  },
  {
    id: 'part.extrude', title: 'Extrude', group: 'part', icon: 'extrude', shortcut: 'Shift+E', aliases: ['pad', 'pull', 'boss', 'cut', 'pocket'],
    doc: 'Extrudes a sketch\'s regions into a part, or adds, cuts or intersects.',
    params: [tabParam, nameParam, atParam, { name: 'sketch', type: 'string', doc: 'sketch name; the last sketch when left out' },
      { name: 'depth', type: 'length', required: true, doc: 'distance' }, opParam, scopeParam,
      { name: 'flip', type: 'boolean', doc: 'the other way' }, { name: 'symmetric', type: 'boolean', doc: 'half each way' }],
    run: (doc, a) => addFeature(doc, a, 'extrude', (ps, u) => ({ ...profileOf(ps, a), depth: length(a.depth, u, 'depth'), flip: !!a.flip, symmetric: !!a.symmetric })),
  },
  {
    id: 'part.revolve', title: 'Revolve', group: 'part', icon: 'revolve', shortcut: 'Shift+W', aliases: ['turn', 'lathe'],
    doc: 'Revolves a sketch around its x or y axis or one of its lines.',
    params: [tabParam, nameParam, atParam, { name: 'sketch', type: 'string', doc: 'sketch name; the last sketch when left out' },
      { name: 'axis', type: 'string', doc: '"x", "y" (sketch axes) or the id of a line in the sketch; default y' },
      { name: 'angle', type: 'angle', doc: 'degrees, default 360' }, opParam, scopeParam],
    run: (doc, a) => addFeature(doc, a, 'revolve', (ps) => ({ ...profileOf(ps, a), axis: a.axis != null ? String(a.axis) : 'y', angle: a.angle != null ? num(a.angle, 'angle') : 360 })),
  },
  {
    id: 'part.sweep', title: 'Sweep', group: 'part', icon: 'sweep', aliases: ['pipe', 'path'],
    doc: 'Sweeps a profile sketch along a path sketch or a helix.',
    params: [tabParam, nameParam, atParam, { name: 'sketch', type: 'string', required: true, doc: 'profile sketch' }, { name: 'path', type: 'string', required: true, doc: 'path sketch or helix' }, opParam, scopeParam],
    run: (doc, a) => addFeature(doc, a, 'sweep', (ps) => ({ ...profileOf(ps, a), path: featureId(ps, a.path) })),
  },
  {
    id: 'part.fillet', title: 'Fillet', group: 'part', icon: 'fillet', shortcut: 'Shift+F', aliases: ['round', 'radius', 'blend'],
    doc: 'Rounds edges.',
    params: [tabParam, nameParam, atParam, { name: 'edges', type: 'json', required: true, doc: '[{part, edge}]' }, { name: 'radius', type: 'length', required: true, doc: 'radius' }],
    run: (doc, a) => addFeature(doc, a, 'fillet', (ps, u) => ({ edges: edgeRefs(ps, a.edges), radius: length(a.radius, u, 'radius') })),
  },
  {
    id: 'part.chamfer', title: 'Chamfer', group: 'part', icon: 'chamfer', aliases: ['bevel'],
    doc: 'Bevels edges by an equal distance.',
    params: [tabParam, nameParam, atParam, { name: 'edges', type: 'json', required: true, doc: '[{part, edge}]' }, { name: 'size', type: 'length', required: true, doc: 'distance' }],
    run: (doc, a) => addFeature(doc, a, 'chamfer', (ps, u) => ({ edges: edgeRefs(ps, a.edges), radius: length(a.size ?? a.radius, u, 'size', 'radius') })),
  },
  {
    id: 'part.draft', title: 'Draft', group: 'part', icon: 'draft', aliases: ['taper'],
    doc: 'Tapers faces by an angle; the bottom (or top) of the faces stays put, or a picked flat face.',
    params: [tabParam, nameParam, atParam, { name: 'faces', type: 'json', required: true, doc: '[{part, face}]' }, { name: 'angle', type: 'angle', required: true, doc: 'degrees, positive leans inward' },
      { name: 'fixedAt', type: 'enum', options: ['bottom', 'top'], doc: 'which end stays (default bottom)' }, { name: 'neutral', type: 'json', doc: '{part, face}: a flat face that stays instead' }],
    run: (doc, a) => addFeature(doc, a, 'draft', (ps) => ({ faces: faceRefs(ps, a.faces), angle: num(a.angle, 'angle'), fixedAt: a.fixedAt === 'top' ? 'top' : 'bottom', ...(a.neutral ? { neutral: faceRefs(ps, a.neutral)[0] } : {}) })),
  },
  {
    id: 'part.shell', title: 'Shell', group: 'part', icon: 'shell', aliases: ['hollow', 'thickness'],
    doc: 'Hollows a part, removing the picked faces.',
    params: [tabParam, nameParam, atParam, { name: 'faces', type: 'json', required: true, doc: '[{part, face}] to remove' }, { name: 'thickness', type: 'length', required: true, doc: 'wall thickness' }, { name: 'outward', type: 'boolean', doc: 'add the wall outside' }],
    run: (doc, a) => addFeature(doc, a, 'shell', (ps, u) => ({ faces: faceRefs(ps, a.faces), thickness: length(a.thickness, u, 'thickness'), side: a.outward ? 'out' : 'in' })),
  },
  {
    id: 'part.moveFace', title: 'Move face', group: 'part', icon: 'moveFace', aliases: ['offset face', 'push', 'direct edit', 'resize hole'],
    doc: 'Moves faces of a part with no history (imports): offset along their normals, or translate.',
    params: [tabParam, nameParam, atParam, { name: 'faces', type: 'json', required: true, doc: '[{part, face}]' }, { name: 'distance', type: 'length', required: true, doc: 'positive adds material' },
      { name: 'mode', type: 'enum', options: ['offset', 'translate'], doc: 'default offset' }, { name: 'dir', type: 'enum', options: ['normal', 'x', 'y', 'z'], doc: 'translate direction' }],
    run: (doc, a) => addFeature(doc, a, 'moveFace', (ps, u) => ({ faces: faceRefs(ps, a.faces), distance: length(a.distance, u, 'distance'), mode: a.mode === 'translate' ? 'translate' : 'offset', dir: a.dir ?? 'normal' })),
  },
  {
    id: 'part.boolean', title: 'Boolean', group: 'part', icon: 'boolean', aliases: ['union', 'combine', 'subtract', 'intersect', 'merge'],
    doc: 'Unites parts, or subtracts or intersects tool parts from target parts.',
    params: [tabParam, nameParam, atParam, { name: 'op', type: 'enum', options: ['union', 'subtract', 'intersect'], required: true, doc: 'operation' },
      { name: 'targets', type: 'json', required: true, doc: 'parts (feature names or part ids)' }, { name: 'tools', type: 'json', doc: 'parts' }, { name: 'keepTools', type: 'boolean', doc: 'keep the tool parts' }],
    run: (doc, a) => addFeature(doc, a, 'boolean', (ps) => ({ op: a.op, targets: list(a.targets).map((t) => partId(ps, t)), tools: list(a.tools).map((t) => partId(ps, t)), keepTools: !!a.keepTools })),
  },
  {
    id: 'part.split', title: 'Split', group: 'part', icon: 'split', aliases: ['cut in two', 'slice'],
    doc: 'Cuts parts with a plane or a flat face.',
    params: [tabParam, nameParam, atParam, { name: 'targets', type: 'json', required: true, doc: 'parts' },
      { name: 'plane', type: 'string', doc: 'Top/Front/Right or a Plane feature' }, { name: 'face', type: 'json', doc: '{part, face} instead' },
      { name: 'keep', type: 'enum', options: ['both', 'front', 'back'], doc: 'default both' }],
    run: (doc, a) => addFeature(doc, a, 'split', (ps) => {
      let tool: Record<string, unknown> = {};
      if (a.face != null) tool = { face: faceRefs(ps, a.face)[0] };
      else if (a.plane != null) tool = PLANES[norm(String(a.plane))] ? { plane: PLANES[norm(String(a.plane))] } : { planeRef: featureId(ps, a.plane) };
      else fail('Give a plane or a face to split with');
      return { targets: list(a.targets).map((t) => partId(ps, t)), tool, keep: a.keep ?? 'both' };
    }),
  },
  {
    id: 'part.plane', title: 'Plane', group: 'part', icon: 'plane', aliases: ['datum', 'offset plane', 'work plane'],
    doc: 'A plane offset from Top, Front or Right.',
    params: [tabParam, nameParam, atParam, { name: 'base', type: 'string', required: true, doc: 'Top, Front or Right' }, { name: 'offset', type: 'length', required: true, doc: 'distance' }],
    run: (doc, a) => addFeature(doc, a, 'plane', (_ps, u) => ({ base: PLANES[norm(String(a.base))] ?? fail('base must be Top, Front or Right'), offset: length(a.offset, u, 'offset') })),
  },
  {
    id: 'part.helix', title: 'Helix', group: 'part', icon: 'helix', aliases: ['spiral', 'coil', 'thread path', 'spring'],
    doc: 'A helix around a sketch circle (usable as a sweep path).',
    params: [tabParam, nameParam, atParam, { name: 'sketch', type: 'string', required: true, doc: 'sketch with the circle' }, { name: 'circle', type: 'string', doc: 'circle entity id; the first circle when left out' },
      { name: 'height', type: 'length', required: true, doc: 'height' }, { name: 'pitch', type: 'length', required: true, doc: 'rise per turn' }],
    run: (doc, a) => addFeature(doc, a, 'helix', (ps, u) => {
      const sk = findFeature(ps, a.sketch);
      if (sk.type !== 'sketch') fail(`"${sk.name}" is not a sketch`);
      const c = sk.type === 'sketch' ? sk.ents.find((e) => e.t === 'circle' && (a.circle == null || e.id === a.circle)) : undefined;
      if (!c) fail('No circle in that sketch');
      return { ref: { circle: { sketch: sk.id, ent: c!.id } }, mode: 'pitch', height: length(a.height, u, 'height'), pitch: length(a.pitch, u, 'pitch'), turns: 4, startAngle: 0 };
    }),
  },
];

// ---------- changing features ----------
function editFeatures(doc: RsDocument, a: Args, fn: (ps: PartStudio, f: Feature) => Feature | null): CommandResult {
  const ps = findTab(doc, a.tab, 'partStudio');
  const f = findFeature(ps, a.feature);
  const next = fn(ps, f);
  const i = ps.features.indexOf(f);
  const features = [...ps.features];
  let rollback = ps.rollback;
  if (next) features[i] = next;
  else {
    features.splice(i, 1);
    if (rollback != null && i < rollback) rollback--;
  }
  return { doc: replaceTab(doc, { ...ps, features, rollback }) };
}
const featureParam: ParamSpec = { name: 'feature', type: 'string', required: true, doc: 'feature name or id' };

const editCommands: Command[] = [
  {
    id: 'part.edit', title: 'Edit feature', group: 'part', icon: 'edit', aliases: ['change', 'set'],
    doc: 'Changes a feature\'s values: depth, radius, angle, op, flip... Lengths in mm, with a unit, or as a formula with variables ("#width / 2"). Picks are replaced whole.',
    params: [tabParam, featureParam, { name: 'set', type: 'json', required: true, doc: 'values to change, e.g. {"depth": 25} or {"edges": [{part, edge}]}' }],
    run: (doc, a) => editFeatures(doc, a, (ps, f) => {
      const set = (a.set ?? {}) as Record<string, unknown>;
      const u = doc.units ?? 'mm';
      const out = { ...f } as Record<string, unknown>;
      const exprs = { ...f.exprs };
      for (const [k, v] of Object.entries(set)) {
        formulas = {};
        if (['id', 'type', 'exprs'].includes(k)) fail(`${k} cannot be changed`);
        if (!(k in f) && !['flip', 'symmetric', 'outward', 'keepTools', 'neutral', 'scope', 'name'].includes(k)) fail(`${f.name} has no "${k}"`);
        if (['depth', 'radius', 'thickness', 'distance', 'offset', 'height', 'pitch'].includes(k)) out[k] = length(v, u, k);
        else if (['angle'].includes(k)) out[k] = num(v, k);
        else if (k === 'edges') out[k] = edgeRefs(ps, v);
        else if (k === 'faces') out[k] = faceRefs(ps, v);
        else if (k === 'neutral') out[k] = v == null ? undefined : faceRefs(ps, v)[0];
        else if (k === 'sketch') out[k] = sketchRef(ps, v);
        else if (k === 'scope') out[k] = v == null ? undefined : list(v).map((p) => partId(ps, p));
        else if (k === 'outward' && f.type === 'shell') { out.side = v ? 'out' : 'in'; delete out.outward; }
        else if (k === 'ents') { const s = sketchEntities(v, u); out.ents = s.ents; out.cons = s.cons; }
        else out[k] = v;
        // the new value's formula, or none when it is a plain value
        if (k !== 'ents') { delete exprs[k]; Object.assign(exprs, formulas); }
      }
      if (Object.keys(exprs).length) out.exprs = exprs;
      else delete out.exprs;
      return out as unknown as Feature;
    }),
  },
  {
    id: 'part.rename', title: 'Rename feature', group: 'part', icon: 'rename', params: [tabParam, featureParam, { name: 'to', type: 'string', required: true, doc: 'new name' }],
    doc: 'Renames a feature.',
    run: (doc, a) => editFeatures(doc, a, (_ps, f) => ({ ...f, name: String(a.to).trim() || fail('Give a name') })),
  },
  {
    id: 'part.suppress', title: 'Suppress feature', group: 'part', icon: 'suppress', aliases: ['disable', 'turn off'],
    params: [tabParam, featureParam, { name: 'suppressed', type: 'boolean', doc: 'false unsuppresses; default true' }],
    doc: 'Skips a feature when the part rebuilds (or brings it back).',
    run: (doc, a) => editFeatures(doc, a, (_ps, f) => ({ ...f, suppressed: a.suppressed === false ? undefined : true })),
  },
  {
    id: 'part.delete', title: 'Delete feature', group: 'part', icon: 'trash', aliases: ['remove feature'],
    params: [tabParam, featureParam], doc: 'Deletes a feature.',
    run: (doc, a) => editFeatures(doc, a, () => null),
  },
  {
    id: 'part.rollback', title: 'Roll back', group: 'part', icon: 'rollback', aliases: ['rollback bar', 'roll to'],
    params: [tabParam, { name: 'to', type: 'string', doc: 'build only up to and including this feature; empty = roll to the end' }],
    doc: 'Moves the rollback bar.',
    run: (doc, a) => {
      const ps = findTab(doc, a.tab, 'partStudio');
      const rollback = a.to == null || a.to === '' ? null : ps.features.indexOf(findFeature(ps, a.to)) + 1;
      return { doc: replaceTab(doc, { ...ps, rollback: rollback === ps.features.length ? null : rollback }) };
    },
  },
];

// ---------- document and tabs ----------
const docCommands: Command[] = [
  {
    id: 'doc.rename', title: 'Rename document', group: 'document', icon: 'rename', params: [{ name: 'to', type: 'string', required: true, doc: 'new name' }],
    doc: 'Renames the document.',
    run: (doc, a) => ({ doc: { ...doc, name: String(a.to).trim() || fail('Give a name') } }),
  },
  {
    id: 'doc.units', title: 'Document units', group: 'document', aliases: ['inch', 'mm', 'metric', 'imperial'],
    params: [{ name: 'units', type: 'enum', options: Object.keys(MM_PER), required: true, doc: 'mm, in or ft' }],
    doc: 'The unit lengths are typed and shown in (geometry stays in mm).',
    run: (doc, a) => ({ doc: { ...doc, units: String(a.units) in MM_PER ? (a.units as LengthUnit) : fail('units must be mm, in or ft') } }),
  },
  {
    id: 'tab.addPartStudio', title: 'Create Part Studio', group: 'document', icon: 'partStudioTab', aliases: ['new part studio', 'add tab'],
    params: [{ name: 'name', type: 'string', doc: '"Part Studio 2" style when left out' }], doc: 'Adds a Part Studio tab.',
    run: (doc, a) => {
      const t = emptyPartStudio(typeof a.name === 'string' && a.name.trim() ? a.name.trim() : nextName('Part Studio', doc.tabs.map((x) => x.name)));
      return { doc: { ...doc, tabs: [...doc.tabs, t] }, created: { kind: 'tab', id: t.id, name: t.name } };
    },
  },
  {
    id: 'tab.addAssembly', title: 'Create Assembly', group: 'document', icon: 'assemblyTab', aliases: ['new assembly'],
    params: [{ name: 'name', type: 'string', doc: '"Assembly 2" style when left out' }], doc: 'Adds an Assembly tab.',
    run: (doc, a) => {
      const t = emptyAssembly(typeof a.name === 'string' && a.name.trim() ? a.name.trim() : nextName('Assembly', doc.tabs.map((x) => x.name)));
      return { doc: { ...doc, tabs: [...doc.tabs, t] }, created: { kind: 'tab', id: t.id, name: t.name } };
    },
  },
  {
    id: 'tab.rename', title: 'Rename tab', group: 'document', icon: 'rename',
    params: [{ name: 'tab', type: 'string', required: true, doc: 'tab name or id' }, { name: 'to', type: 'string', required: true, doc: 'new name' }], doc: 'Renames a tab.',
    run: (doc, a) => {
      const t = doc.tabs.find((x) => x.id === a.tab || norm(x.name) === norm(String(a.tab ?? ''))) ?? fail(`No tab "${a.tab}"`);
      return { doc: replaceTab(doc, { ...t, name: String(a.to).trim() || fail('Give a name') }) };
    },
  },
  {
    id: 'tab.delete', title: 'Delete tab', group: 'document', icon: 'trash',
    params: [{ name: 'tab', type: 'string', required: true, doc: 'tab name or id' }], doc: 'Deletes a tab (and assembly instances made from a deleted Part Studio).',
    run: (doc, a) => {
      const t = doc.tabs.find((x) => x.id === a.tab || norm(x.name) === norm(String(a.tab ?? ''))) ?? fail(`No tab "${a.tab}"`);
      if (doc.tabs.length === 1) fail('A document keeps at least one tab');
      const tabs = doc.tabs.filter((x) => x !== t).map((x): Tab => {
        if (x.kind !== 'assembly' || t.kind !== 'partStudio') return x;
        const gone = new Set(x.instances.filter((i) => i.source.kind === 'studio' && i.source.tab === t.id).map((i) => i.id));
        return { ...x, instances: x.instances.filter((i) => !gone.has(i.id)), mates: x.mates.filter((m) => !gone.has(m.a.inst) && !gone.has(m.b.inst)) };
      });
      return { doc: { ...doc, tabs } };
    },
  },
];

// ---------- variables ----------
const findVariable = (doc: RsDocument, ref: unknown) => {
  const r = String(ref ?? '').replace(/^#/, '');
  return doc.variables?.find((v) => v.id === r || norm(v.name) === norm(r)) ?? fail(`No variable "${r}" (have: ${doc.variables?.map((v) => v.name).join(', ') || 'none'})`);
};
const goodName = (doc: RsDocument, raw: unknown, self?: Variable) => {
  const name = String(raw ?? '').trim().replace(/^#/, '');
  const why = badVarName(name);
  if (why) fail(why);
  if (doc.variables?.some((v) => v !== self && norm(v.name) === norm(name))) fail(`There is already a variable called ${name}`);
  return name;
};
/** The variable with a new value; refused when the formula is wrong or goes round in a circle. */
function withValue(doc: RsDocument, v: Variable, raw: unknown): RsDocument {
  formulas = {};
  const value = v.kind === 'length' ? length(raw, doc.units ?? 'mm', v.name) : num(raw, v.name);
  const { expr: _old, ...rest } = v;
  const next: Variable = { ...rest, value, ...(formulas[v.name] ? { expr: formulas[v.name] } : {}) };
  const variables = doc.variables?.some((x) => x.id === v.id) ? doc.variables.map((x) => (x.id === v.id ? next : x)) : [...(doc.variables ?? []), next];
  // a circle is reported on whichever variable closes it
  const had = evaluateVariables(doc.variables ?? []).errors;
  for (const [id, why] of evaluateVariables(variables).errors) if (!had.has(id)) fail(why);
  return { ...doc, variables };
}
const variableParam: ParamSpec = { name: 'variable', type: 'string', required: true, doc: 'variable name' };
const valueParam: ParamSpec = { name: 'value', type: 'string', required: true, doc: 'mm or plain number, a string with a unit ("1/2 in"), or a formula with other variables ("#width / 2 + 3 mm")' };

const varCommands: Command[] = [
  {
    id: 'var.add', title: 'Add variable', group: 'document', icon: 'variable', aliases: ['parameter', 'equation', 'define'],
    params: [{ name: 'name', type: 'string', required: true, doc: 'letters, digits and _, starting with a letter' }, valueParam,
      { name: 'kind', type: 'enum', options: ['length', 'number'], doc: 'length (default), or number for counts, ratios and angles in degrees' }],
    doc: 'A named value for the whole document. Use it in any length, number or angle of a feature as "#name".',
    run: (doc, a) => ({ doc: withValue(doc, { id: uid('var'), name: goodName(doc, a.name), kind: a.kind === 'number' ? 'number' : 'length', value: 0 }, a.value) }),
  },
  {
    id: 'var.set', title: 'Change variable', group: 'document', icon: 'variable', params: [variableParam, valueParam],
    doc: 'Changes a variable; everything that uses it follows.',
    run: (doc, a) => ({ doc: withValue(doc, findVariable(doc, a.variable), a.value) }),
  },
  {
    id: 'var.rename', title: 'Rename variable', group: 'document', icon: 'rename', params: [variableParam, { name: 'to', type: 'string', required: true, doc: 'new name' }],
    doc: 'Renames a variable, also in every formula that uses it.',
    run: (doc, a) => { const v = findVariable(doc, a.variable); return { doc: renameVariable(doc, v.id, goodName(doc, a.to, v)) }; },
  },
  {
    id: 'var.delete', title: 'Delete variable', group: 'document', icon: 'trash', params: [variableParam],
    doc: 'Deletes a variable. What used it keeps the size it has now.',
    run: (doc, a) => ({ doc: deleteVariable(doc, findVariable(doc, a.variable).id) }),
  },
];

// ---------- assemblies ----------
const asmParam: ParamSpec = { name: 'tab', type: 'string', doc: 'Assembly (name or id); the first one when left out' };
const findInstance = (asm: Assembly, ref: unknown) => {
  const r = String(ref ?? '');
  return asm.instances.find((i) => i.id === r) ?? asm.instances.find((i) => norm(i.name) === norm(r)) ?? fail(`No instance "${r}" in ${asm.name}`);
};
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const MATES: MateType[] = ['fastened', 'revolute', 'slider', 'planar'];

const MATE_NUMBERS = '{"value": 20} (slider: distance; revolute and planar: degrees), min, max, u and v (planar), x, y, z and angle (offset)';
/** The mate with some of its numbers changed, each a value or a formula. */
function setMateNumbers(m: Mate, set: unknown, units: LengthUnit): Mate {
  const out: Mate = { ...m };
  const exprs = { ...m.exprs };
  for (const [k, v] of Object.entries((set ?? {}) as Record<string, unknown>)) {
    const moves = ['x', 'y', 'z', 'angle'].includes(k);
    const free = k === 'value' ? m.type !== 'fastened' : k === 'min' || k === 'max' ? m.type === 'slider' || m.type === 'revolute' : (k === 'u' || k === 'v') && m.type === 'planar';
    if (!moves && !free) fail(`A ${m.type} mate has no "${k}"`);
    formulas = {};
    const n = read(v, mateFieldKind(m.type, k), units, k, k);
    delete exprs[k];
    Object.assign(exprs, formulas);
    if (moves) out.offset = { x: 0, y: 0, z: 0, angle: 0, ...out.offset, [k]: n };
    else (out as unknown as Record<string, number>)[k] = n;
  }
  out.value = clampMate(out, out.value);
  if (Object.keys(exprs).length) out.exprs = exprs;
  else delete out.exprs;
  return out;
}

const asmCommands: Command[] = [
  {
    id: 'asm.insert', title: 'Insert', group: 'assembly', icon: 'insert', shortcut: 'I', aliases: ['add part', 'place'],
    doc: 'Inserts a part from a Part Studio into an assembly. The first part goes in fixed at the origin.',
    params: [asmParam, { name: 'studio', type: 'string', doc: 'Part Studio (name or id); the first one when left out' }, { name: 'part', type: 'string', required: true, doc: 'part id (the feature that made it) or that feature\'s name' },
      { name: 'name', type: 'string', doc: 'instance name' }, { name: 'at', type: 'json', doc: '[x, y, z] position in mm' }],
    run: (doc, a) => {
      const asm = findTab(doc, a.tab, 'assembly');
      const ps = findTab(doc, a.studio, 'partStudio');
      const part = partId(ps, a.part);
      const T = [...IDENTITY];
      if (Array.isArray(a.at)) a.at.slice(0, 3).forEach((v, i) => (T[12 + i] = length(v, doc.units ?? 'mm', 'at', null)));
      const base = typeof a.name === 'string' && a.name.trim() ? a.name.trim() : ps.features.find((f) => f.id === part)?.name ?? 'Part';
      const names = new Set(asm.instances.map((i) => i.name));
      let name = base;
      for (let n = 2; names.has(name); n++) name = `${base} <${n}>`;
      const inst = { id: uid('inst'), name, source: { kind: 'studio' as const, tab: ps.id, part }, fixed: asm.instances.length === 0, T };
      return { doc: replaceTab(doc, { ...asm, instances: [...asm.instances, inst] }), created: { kind: 'instance', id: inst.id, name: inst.name } };
    },
  },
  {
    id: 'asm.fix', title: 'Fix', group: 'assembly', icon: 'fix', aliases: ['ground', 'anchor', 'unfix'],
    params: [asmParam, { name: 'instance', type: 'string', required: true, doc: 'instance name or id' }, { name: 'fixed', type: 'boolean', doc: 'false frees it; default true' }],
    doc: 'Fixes an instance in place (or frees it).',
    run: (doc, a) => {
      const asm = findTab(doc, a.tab, 'assembly');
      const inst = findInstance(asm, a.instance);
      return { doc: replaceTab(doc, { ...asm, instances: asm.instances.map((i) => (i === inst ? { ...i, fixed: a.fixed !== false } : i)) }) };
    },
  },
  {
    id: 'asm.mate', title: 'Mate', group: 'assembly', icon: 'fastened', aliases: ['fastened', 'slider', 'linear', 'planar', 'revolute', 'pin', 'hinge', 'constrain'],
    doc: 'Mates two instances at their connectors (connector ids as rs inspect lists them, e.g. "f3" for a face).',
    params: [asmParam, { name: 'type', type: 'enum', options: MATES, required: true, doc: 'fastened, revolute, slider or planar' },
      { name: 'a', type: 'json', required: true, doc: '{instance, connector}: this one moves' }, { name: 'b', type: 'json', required: true, doc: '{instance, connector}' },
      { name: 'flip', type: 'boolean', doc: 'turn the first part over' }, { name: 'set', type: 'json', doc: `numbers to set: ${MATE_NUMBERS}` }, { name: 'name', type: 'string', doc: 'mate name' }],
    run: (doc, a) => {
      const asm = findTab(doc, a.tab, 'assembly');
      const type = MATES.includes(a.type as MateType) ? (a.type as MateType) : fail(`type must be one of ${MATES.join(', ')}`);
      const ref = (v: unknown) => {
        const o = (v ?? {}) as Record<string, unknown>;
        return { inst: findInstance(asm, o.instance ?? o.inst).id, conn: String(o.connector ?? o.conn ?? fail('Give a connector id')) };
      };
      const label = type[0].toUpperCase() + type.slice(1);
      const mate: Mate = { id: uid('mate'), name: typeof a.name === 'string' && a.name ? a.name : nextName(label, asm.mates.map((m) => m.name)), type, a: ref(a.a), b: ref(a.b), flip: !!a.flip, rot90: 0, value: 0 };
      const made = setMateNumbers(mate, a.set, doc.units ?? 'mm');
      return { doc: replaceTab(doc, { ...asm, mates: [...asm.mates, made] }), created: { kind: 'mate', id: mate.id, name: mate.name } };
    },
  },
  {
    id: 'asm.editMate', title: 'Edit mate', group: 'assembly', icon: 'edit', aliases: ['move mate', 'mate value', 'mate offset'],
    doc: 'Changes a mate\'s numbers. Lengths in mm, with a unit, or as a formula with variables ("#gap / 2").',
    params: [asmParam, { name: 'mate', type: 'string', required: true, doc: 'mate name or id' }, { name: 'set', type: 'json', required: true, doc: MATE_NUMBERS }],
    run: (doc, a) => {
      const asm = findTab(doc, a.tab, 'assembly');
      const r = String(a.mate);
      const m = asm.mates.find((x) => x.id === r) ?? asm.mates.find((x) => norm(x.name) === norm(r)) ?? fail(`No mate "${r}" in ${asm.name}`);
      const next = setMateNumbers(m, a.set, doc.units ?? 'mm');
      return { doc: replaceTab(doc, { ...asm, mates: asm.mates.map((x) => (x === m ? next : x)) }) };
    },
  },
  {
    id: 'asm.group', title: 'Group', group: 'assembly', icon: 'group', aliases: ['rigid group', 'lock together'],
    params: [asmParam, { name: 'members', type: 'json', required: true, doc: 'instance names or ids (two or more)' }, { name: 'name', type: 'string', doc: 'group name' }],
    doc: 'Locks instances together where they are now.',
    run: (doc, a) => {
      const asm = findTab(doc, a.tab, 'assembly');
      const members = list(a.members).map((m) => findInstance(asm, m));
      if (members.length < 2) fail('A group needs two or more instances');
      const inv = invertRigid(members[0].T);
      const rel = Object.fromEntries(members.slice(1).map((m) => [m.id, mul4(inv, m.T)]));
      const g = { id: uid('grp'), name: typeof a.name === 'string' && a.name ? a.name : nextName('Group', asm.groups.map((x) => x.name)), members: members.map((m) => m.id), rel };
      return { doc: replaceTab(doc, { ...asm, groups: [...asm.groups, g] }), created: { kind: 'group', id: g.id, name: g.name } };
    },
  },
];

// column-major 4x4 helpers (rigid transforms)
function mul4(a: number[], b: number[]) {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}
function invertRigid(m: number[]) {
  const R = [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]]; // columns
  const t = [m[12], m[13], m[14]];
  // transpose of R, and -R^T t
  const o = [R[0], R[3], R[6], 0, R[1], R[4], R[7], 0, R[2], R[5], R[8], 0, 0, 0, 0, 1];
  for (let i = 0; i < 3; i++) o[12 + i] = -(o[i] * t[0] + o[4 + i] * t[1] + o[8 + i] * t[2]);
  return o;
}

// ---------- the registry ----------
export const COMMANDS: Command[] = [...docCommands, ...varCommands, ...partCommands, ...editCommands, ...asmCommands];
const byId = new Map(COMMANDS.map((c) => [c.id, c]));

export const getCommand = (id: string) => byId.get(id);
/** Toolbar label, shortcut and icon for a command, so every surface names a tool the same way. */
export function meta(id: string) {
  const c = byId.get(id);
  if (!c) throw new Error(`Unknown command ${id}`);
  return { label: c.title, shortcut: c.shortcut, icon: c.icon, aliases: c.aliases ?? [] };
}

/** Run a command by id: checks required inputs, then applies it. Throws CommandError with a plain message. */
export function runCommand(doc: RsDocument, id: string, args: Args = {}, parts: PartName[] = []): CommandResult {
  const c = byId.get(id) ?? fail(`Unknown command "${id}". Known: ${COMMANDS.map((x) => x.id).join(', ')}`);
  const missing = c.params.filter((p) => p.required && (args[p.name] == null || args[p.name] === '')).map((p) => p.name);
  if (missing.length) fail(`${c.title} needs ${missing.join(', ')}`);
  const unknown = Object.keys(args).filter((k) => !c.params.some((p) => p.name === k));
  if (unknown.length) fail(`${c.title} has no input ${unknown.map((k) => `"${k}"`).join(', ')}. Inputs: ${c.params.map((p) => p.name).join(', ')}`);
  for (const p of c.params) {
    const v = args[p.name];
    if (v != null && p.type === 'enum' && p.options && !p.options.includes(String(v))) fail(`${p.name} must be one of ${p.options.join(', ')}`);
  }
  knownParts = parts;
  // formulas in the inputs read this document's variables, whichever document is on screen
  const before: VarScope = getVarScope();
  setVarScope(evaluateVariables(doc.variables ?? []).scope);
  try {
    const res = c.run(doc, args);
    return { ...res, doc: refreshVariables(res.doc) };
  } finally {
    knownParts = [];
    formulas = {};
    setVarScope(before);
  }
}

/**
 * How well something matches what was typed: 0 is best, Infinity is no match. Title first, then other
 * words for it (aliases), then words inside either, then the longer text. Every word typed must be found.
 */
export function searchRank(q: string, title: string, aliases: string[] = [], text = ''): number {
  const s = norm(q).replace(/\s+/g, ' ');
  if (!s) return 0;
  const t = norm(title);
  const al = aliases.map(norm);
  if (t === s) return 0;
  if (t.startsWith(s)) return 1;
  if (al.includes(s)) return 2;
  if (al.some((a) => a.startsWith(s))) return 3;
  if (t.includes(s)) return 4;
  if (s.length > 1 && al.some((a) => a.includes(s))) return 5;
  const words = s.split(' ');
  if (words.length > 1 && words.every((w) => t.includes(w) || al.some((a) => a.includes(w)))) return 6;
  if (s.length > 2 && norm(text).includes(s)) return 7;
  return Infinity;
}

/** Commands matching a search ("bevel" finds Chamfer), best first. */
export function searchCommands(q: string): Command[] {
  return COMMANDS.map((c) => [searchRank(q, c.title, c.aliases, `${c.id} ${c.doc}`), c] as const)
    .filter(([r]) => isFinite(r))
    .sort((a, b) => a[0] - b[0])
    .map(([, c]) => c);
}

/** A plain-text description of every command and its inputs (for `rs help` and for Claude). */
export function describeCommands(): string {
  return COMMANDS.map((c) => {
    const ps = c.params.map((p) => `    ${p.name}${p.required ? ' (required)' : ''}: ${p.type}${p.options ? ` [${p.options.join('|')}]` : ''}. ${p.doc}`).join('\n');
    return `${c.id}  ${c.title}${c.shortcut ? `  (${c.shortcut})` : ''}${c.aliases?.length ? `  aka ${c.aliases.join(', ')}` : ''}\n  ${c.doc}\n${ps}`;
  }).join('\n\n');
}
