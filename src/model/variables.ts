/**
 * Document variables: named values (#width) that inputs can use in formulas. A formula is kept next to
 * the number it gives (exprs on features, sketch entities, mates and mate connectors; expr on angle and
 * distance dimensions), so the kernel, exports
 * and older versions of RobShape only ever see plain numbers.
 *
 * refreshVariables(doc) brings every number up to date with its formula. App runs it on every change and
 * runCommand after every command, so nothing else has to remember to.
 *
 * UI-free: runs in the browser and in Node.
 */
import { findConflicts, solve } from '../partstudio/solver';
import type { Assembly, Exprs, Feature, Mate, MateConnector, MateType, RsDocument, SketchConstraint, SketchFeature, Variable } from './document';
import { parseInput, type VarScope, type VarValue } from './units';

/** Fields holding a plain number; every other field with a formula is a length. */
const NUMBER_FIELDS = new Set(['angle', 'startAngle', 'turns']);
export const fieldKind = (key: string): 'length' | 'number' => (NUMBER_FIELDS.has(key) ? 'number' : 'length');
const tidy = (v: number) => +v.toFixed(6);

/** Work out every variable, whatever order they are in. A broken one keeps its last value. */
export function evaluateVariables(vars: Variable[]): { scope: VarScope; values: Map<string, number>; errors: Map<string, string> } {
  const byName = new Map(vars.map((v) => [v.name.toLowerCase(), v]));
  const scope = new Map<string, VarValue & { name: string }>();
  const values = new Map<string, number>();
  const errors = new Map<string, string>();
  const busy = new Set<string>();
  const visit = (v: Variable) => {
    const key = v.name.toLowerCase();
    if (scope.has(key)) return;
    busy.add(key);
    let value = v.value;
    if (v.expr) {
      const loop = usedNames(v.expr).find((n) => busy.has(n));
      for (const n of usedNames(v.expr)) {
        const other = byName.get(n);
        if (other && !busy.has(n)) visit(other);
      }
      if (loop) errors.set(v.id, loop === key ? `#${v.name} uses itself` : `#${v.name} and #${byName.get(loop)!.name} depend on each other`);
      else {
        const r = parseInput(v.expr, v.kind, 'mm', scope);
        if (r.error !== undefined) errors.set(v.id, r.error);
        else value = tidy(r.value);
      }
    }
    busy.delete(key);
    values.set(v.id, value);
    scope.set(key, { v: value, d: v.kind === 'length' ? 1 : 0, name: v.name });
  };
  vars.forEach(visit);
  return { scope, values, errors };
}

/** Variable names in a formula, lower case. */
export const usedNames = (expr: string) => [...expr.matchAll(/#([a-z_]\w*)/gi)].map((m) => m[1].toLowerCase());

/** Numbers of `o` whose formula now gives something else, or null. */
function changes(o: object, exprs: Exprs | undefined, scope: VarScope): Record<string, number> | null {
  let out: Record<string, number> | null = null;
  for (const [k, expr] of Object.entries(exprs ?? {})) {
    const r = parseInput(expr, fieldKind(k), 'mm', scope);
    if (r.value === undefined) continue;
    const v = tidy(r.value);
    if (Math.abs(v - (o as Record<string, number>)[k]) > 1e-9) (out ??= {})[k] = v;
  }
  return out;
}

/** A sketch dimension has to be more than zero to mean anything; one that isn't keeps its last value. */
const usable = (ch: Record<string, number> | null) => {
  const ok = Object.entries(ch ?? {}).filter(([, v]) => v > 0);
  return ok.length ? Object.fromEntries(ok) : null;
};

/** Dimensions that are constraints of their own, with one value. */
type Dim = Extract<SketchConstraint, { t: 'angle' | 'distance' }>;
const isDim = (c: SketchConstraint): c is Dim => c.t === 'angle' || c.t === 'distance';
const dimKind = (c: Dim) => (c.t === 'angle' ? 'number' : 'length');
/** Why a dimension can't be this big, if it can't. */
const dimLimit = (c: Dim, v: number) =>
  c.t === 'angle' ? (v > 0 && v < 180 ? undefined : 'An angle dimension must be between 0 and 180') : v > 0 ? undefined : 'A sketch dimension must be more than zero';

function refreshSketch(f: SketchFeature, scope: VarScope): SketchFeature {
  const dims = new Map(f.ents.map((e) => [e.id, usable(changes(e, e.exprs, scope))] as const).filter(([, c]) => c));
  const values = new Map<string, number>();
  for (const c of f.cons ?? []) {
    if (!isDim(c) || !c.expr) continue;
    const v = parseInput(c.expr, dimKind(c), 'mm', scope).value;
    if (v !== undefined && !dimLimit(c, tidy(v)) && Math.abs(tidy(v) - c.v) > 1e-9) values.set(c.id, tidy(v));
  }
  if (!dims.size && !values.size) return f;
  // move there in steps when one jump doesn't solve: far-off dimensions can fold a sketch over
  for (const steps of [1, 8]) {
    const ents = structuredClone(f.ents);
    const cons = structuredClone(f.cons ?? []);
    let ok = true;
    for (let i = 1; i <= steps; i++) {
      const at = (from: number, to: number) => (i === steps ? to : from + ((to - from) * i) / steps);
      ents.forEach((e, n) => {
        for (const [k, v] of Object.entries(dims.get(e.id) ?? {})) (e as unknown as Record<string, number>)[k] = at((f.ents[n] as unknown as Record<string, number>)[k], v);
      });
      cons.forEach((c, n) => {
        const to = values.get(c.id);
        if (isDim(c) && to !== undefined) c.v = at((f.cons![n] as typeof c).v, to);
      });
      ok = solve(ents, cons);
    }
    if (ok || steps > 1) return { ...f, ents, cons };
  }
  return f;
}

/** The feature with its numbers brought up to date with its formulas (the same object when nothing changed). */
export function refreshFeature<F extends Feature>(f: F, scope: VarScope): F {
  let out: Feature = f;
  const ch = changes(f, f.exprs, scope);
  if (ch) out = { ...f, ...ch } as Feature;
  if (out.type === 'sketch') out = refreshSketch(out, scope);
  return out as F;
}

/** What a mate's number is: a slider moves by a length, the other mates turn by degrees. */
export const mateFieldKind = (type: MateType, key: string): 'length' | 'number' =>
  key === 'angle' || (type !== 'slider' && (key === 'value' || key === 'min' || key === 'max')) ? 'number' : 'length';

const MOVE = ['x', 'y', 'z'];

/** The mate with its numbers brought up to date (the same object when nothing changed). Its value stays within its limits. */
export function refreshMate(m: Mate, scope: VarScope): Mate {
  if (!m.exprs) return m;
  const next: Mate = { ...m };
  for (const [k, expr] of Object.entries(m.exprs)) {
    const r = parseInput(expr, mateFieldKind(m.type, k), 'mm', scope);
    if (r.value === undefined) continue;
    const v = tidy(r.value);
    if (k === 'angle' || MOVE.includes(k)) {
      if (next.offset) next.offset = { ...next.offset, [k]: v };
    } else (next as unknown as Record<string, number>)[k] = v;
  }
  next.value = tidy(clampMate(next, next.value));
  return JSON.stringify(next) === JSON.stringify(m) ? m : next;
}

/** A mate's value kept between its limits (a planar or fastened mate has none); a hinge free to turn all the way wraps round. */
export function clampMate(m: Mate, v: number) {
  if (m.type !== 'slider' && m.type !== 'revolute') return v;
  if (turnsFreely(m)) return ((((v + 180) % 360) + 360) % 360) - 180;
  return Math.min(m.max ?? Infinity, Math.max(m.min ?? -Infinity, v));
}
const turnsFreely = (m: Mate) => m.type === 'revolute' && (m.min ?? -180) <= -180 && (m.max ?? 180) >= 180;

/** The mate connector with its numbers brought up to date (the same object when nothing changed). */
export function refreshConnector(c: MateConnector, scope: VarScope): MateConnector {
  if (!c.exprs) return c;
  const offset = [...c.offset] as MateConnector['offset'];
  let angle = c.angle;
  for (const [k, expr] of Object.entries(c.exprs)) {
    const r = parseInput(expr, fieldKind(k), 'mm', scope);
    if (r.value === undefined) continue;
    if (k === 'angle') angle = tidy(r.value);
    else if (MOVE.includes(k)) offset[MOVE.indexOf(k)] = tidy(r.value);
  }
  return angle === c.angle && offset.every((v, i) => v === c.offset[i]) ? c : { ...c, offset, angle };
}

function refreshAssembly(a: Assembly, scope: VarScope): Assembly {
  const mates = a.mates.map((m) => refreshMate(m, scope));
  const connectors = a.connectors?.map((c) => refreshConnector(c, scope));
  const same = mates.every((m, i) => m === a.mates[i]) && (connectors ?? []).every((c, i) => c === a.connectors![i]);
  return same ? a : { ...a, mates, ...(connectors ? { connectors } : {}) };
}

/** Every variable and every number with a formula brought up to date (the same document when nothing changed). */
export function refreshVariables(doc: RsDocument): RsDocument {
  if (!doc.variables?.length) return doc;
  const { scope, values } = evaluateVariables(doc.variables);
  const variables = doc.variables.some((v) => values.get(v.id) !== v.value) ? doc.variables.map((v) => ({ ...v, value: values.get(v.id)! })) : doc.variables;
  let changed = variables !== doc.variables;
  const tabs = doc.tabs.map((t) => {
    if (t.kind === 'assembly') {
      const a = refreshAssembly(t, scope);
      if (a !== t) changed = true;
      return a;
    }
    const features = t.features.map((f) => refreshFeature(f, scope));
    if (features.every((f, i) => f === t.features[i])) return t;
    changed = true;
    return { ...t, features };
  });
  return changed ? { ...doc, variables, tabs } : doc;
}

/** Apply fn to every formula in the document; returning undefined drops the formula and keeps the number. */
function mapExprs(doc: RsDocument, fn: (expr: string) => string | undefined): RsDocument {
  const one = <T extends { exprs?: Exprs }>(o: T): T => {
    if (!o.exprs) return o;
    const { exprs, ...rest } = o;
    const next = Object.fromEntries(Object.entries(exprs).map(([k, x]) => [k, fn(x)]).filter(([, x]) => x !== undefined)) as Exprs;
    return (Object.keys(next).length ? { ...rest, exprs: next } : rest) as T;
  };
  const single = <T extends { expr?: string }>(o: T): T => {
    if (!o.expr) return o;
    const { expr, ...rest } = o;
    const next = fn(expr);
    return (next === undefined ? rest : { ...rest, expr: next }) as T;
  };
  return {
    ...doc,
    variables: doc.variables?.map(single),
    tabs: doc.tabs.map((t) =>
      t.kind === 'assembly'
        ? { ...t, mates: t.mates.map(one), ...(t.connectors ? { connectors: t.connectors.map(one) } : {}) }
        : {
            ...t,
            features: t.features.map((f0) => {
              const f = one(f0);
              return f.type === 'sketch' ? { ...f, ents: f.ents.map(one), cons: f.cons?.map((c) => (isDim(c) ? single(c) : c)) } : f;
            }),
          },
    ),
  };
}

export function renameVariable(doc: RsDocument, id: string, name: string): RsDocument {
  const old = doc.variables?.find((v) => v.id === id);
  if (!old || old.name === name) return doc;
  const re = new RegExp(`#${old.name}\\b`, 'gi');
  const next = mapExprs(doc, (x) => x.replace(re, '#' + name));
  return { ...next, variables: next.variables!.map((v) => (v.id === id ? { ...v, name } : v)) };
}

/** Remove a variable. What used it keeps the size it has now, as a plain number. */
export function deleteVariable(doc: RsDocument, id: string): RsDocument {
  const old = doc.variables?.find((v) => v.id === id);
  if (!old) return doc;
  const next = mapExprs(doc, (x) => (usedNames(x).includes(old.name.toLowerCase()) ? undefined : x));
  return { ...next, variables: next.variables!.filter((v) => v.id !== id) };
}

/** Names of what uses each variable: features (a sketch counts once), mates, mate connectors and other variables, by lower-case name. */
export function variableUses(doc: RsDocument): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const note = (exprs: (string | undefined)[], where: string) => {
    for (const n of new Set(exprs.flatMap((x) => (x ? usedNames(x) : [])))) out.set(n, [...(out.get(n) ?? []), where]);
  };
  for (const v of doc.variables ?? []) note([v.expr], '#' + v.name);
  for (const t of doc.tabs) {
    if (t.kind === 'assembly') for (const m of [...t.mates, ...(t.connectors ?? [])]) note(Object.values(m.exprs ?? {}), m.name);
    else
      for (const f of t.features)
        note([...Object.values(f.exprs ?? {}), ...(f.type === 'sketch' ? [...f.ents.flatMap((e) => Object.values(e.exprs ?? {})), ...(f.cons ?? []).map((c) => (isDim(c) ? c.expr : undefined))] : [])], f.name);
  }
  return out;
}

/** Formulas that can't be followed right now, in words: what uses them keeps its last size. */
export function variableProblems(doc: RsDocument): string[] {
  const { scope } = evaluateVariables(doc.variables ?? []);
  const out: string[] = [];
  const test = (expr: string, kind: 'length' | 'number', where: string, ok?: (v: number) => string | undefined) => {
    const r = parseInput(expr, kind, 'mm', scope);
    const why = r.error ?? ok?.(r.value!);
    if (why) out.push(`${where}: ${why} (${expr})`);
  };
  const positive = (v: number) => (v > 0 ? undefined : 'A sketch dimension must be more than zero');
  for (const t of doc.tabs) {
    if (t.kind === 'assembly') {
      for (const m of t.mates)
        for (const [k, x] of Object.entries(m.exprs ?? {}))
          test(x, mateFieldKind(m.type, k), m.name, (v) => (k === 'value' && !turnsFreely(m) && Math.abs(clampMate(m, v) - v) > 1e-6 ? "Outside the mate's limits, so it stops there" : undefined));
      for (const c of t.connectors ?? []) for (const [k, x] of Object.entries(c.exprs ?? {})) test(x, fieldKind(k), c.name);
      continue;
    }
    for (const f of t.features) {
      for (const [k, x] of Object.entries(f.exprs ?? {})) test(x, fieldKind(k), f.name);
      if (f.type !== 'sketch') continue;
      let linked = false;
      for (const e of f.ents) for (const x of Object.values(e.exprs ?? {})) { linked = true; test(x, 'length', f.name, positive); }
      for (const c of f.cons ?? []) if (isDim(c) && c.expr) { linked = true; test(c.expr, dimKind(c), f.name, (v) => dimLimit(c, v)); }
      if (linked && findConflicts(f.ents, f.cons ?? []).items.length) out.push(`${f.name}: its dimensions can't all hold at these values`);
    }
  }
  return out;
}
