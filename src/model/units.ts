/**
 * Document length units. Geometry is always stored in millimetres; units only change what the
 * user types and reads. Inputs accept any unit whatever the document unit is, e.g. `3' 6"`,
 * `3'-6 1/2"`, `1 ft 2 in`, `25.4mm`, `2*3in`, `(10+5)/2`. A bare number is in the document unit.
 */
import { useSyncExternalStore } from 'react';

export type LengthUnit = 'mm' | 'in' | 'ft';

export const LENGTH_UNITS: [LengthUnit, string][] = [['mm', 'Millimeter'], ['in', 'Inch'], ['ft', 'Foot']];
export const MM_PER: Record<LengthUnit, number> = { mm: 1, in: 25.4, ft: 304.8 };

/** Unit words accepted in inputs, in mm (angles are handled separately). */
const UNIT_WORDS: Record<string, number> = {
  mm: 1, millimeter: 1, millimeters: 1, millimetre: 1, millimetres: 1,
  cm: 10, m: 1000,
  in: 25.4, inch: 25.4, inches: 25.4, '"': 25.4, '″': 25.4,
  ft: 304.8, foot: 304.8, feet: 304.8, "'": 304.8, '′': 304.8,
};
const ANGLE_WORDS = new Set(['deg', '°', 'degree', 'degrees']);

// ---------- current document unit (one document is open at a time) ----------
let current: LengthUnit = 'mm';
const listeners = new Set<() => void>();
export const getUnits = () => current;
export function setUnits(u: LengthUnit | undefined) {
  const next = u && u in MM_PER ? u : 'mm';
  if (next === current) return;
  current = next;
  listeners.forEach((f) => f());
}
export function subscribeUnits(f: () => void) {
  listeners.add(f);
  return () => { listeners.delete(f); };
}
/** React: the document's length unit; re-renders when it changes. */
export const useUnits = () => useSyncExternalStore(subscribeUnits, getUnits);

/** The unit last picked in this browser, used for new documents. */
export function lastUnits(): LengthUnit {
  try {
    const u = globalThis.localStorage?.getItem('rs-units');
    return u && u in MM_PER ? (u as LengthUnit) : 'mm';
  } catch {
    return 'mm';
  }
}
export function rememberUnits(u: LengthUnit) {
  try { globalThis.localStorage?.setItem('rs-units', u); } catch { /* private mode */ }
}

/** A default size given in mm, rounded to a tidy value in the document unit (20 mm -> 3/4" in inch documents). */
export function niceDefault(mm: number, unit: LengthUnit = current): number {
  if (unit === 'mm') return mm;
  const eighths = Math.max(0.5, Math.round((mm / 25.4) * 8)); // at least 1/16"
  return +((eighths / 8) * 25.4).toFixed(6);
}

// ---------- formatting ----------
const trim = (v: number, dp: number) => String(+v.toFixed(dp));

/** A length (mm) as a plain number in `unit`, for an input box. Feet use feet-inches: 3' 6.25". */
export function formatLength(mm: number, unit: LengthUnit = current): string {
  if (!Number.isFinite(mm)) return String(mm);
  if (unit === 'ft') return feetInches(mm, 4);
  return trim(mm / MM_PER[unit], unit === 'mm' ? 4 : 5);
}

/** A length (mm) with its unit, for labels: `12.5 mm`, `1.25"`, `3' 6"`. `dp` overrides the decimals. */
/** Kernel messages give sizes in mm ("works at 0.98 mm"); show them in the document's units. */
export const inUnits = (msg?: string) => msg?.replace(/(\d+(?:\.\d+)?) mm\b/g, (_m, v: string) => showLength(Number(v)));

export function showLength(mm: number, unit: LengthUnit = current, dp?: number): string {
  if (!Number.isFinite(mm)) return String(mm);
  if (unit === 'ft') return feetInches(mm, dp);
  if (unit === 'in') return trim(mm / 25.4, dp ?? 3) + '"';
  return trim(mm, dp ?? 3) + ' mm';
}

function feetInches(mm: number, dp = 3) {
  const neg = mm < 0;
  let inches = +(Math.abs(mm) / 25.4).toFixed(dp);
  let ft = Math.floor(inches / 12 + 1e-9);
  inches = +(inches - ft * 12).toFixed(dp);
  if (inches >= 12) { ft += 1; inches = 0; }
  const s = ft && inches ? `${ft}' ${inches}"` : ft ? `${ft}'` : `${inches}"`;
  return (neg ? '-' : '') + s;
}

// ---------- variables usable in inputs ----------
/** A variable's value: mm when d is 1 (a length), a plain number (counts, ratios, degrees) when 0. */
export interface VarValue { v: number; d: 0 | 1 }
/** by lower-case name; `name` keeps the spelling for messages and saved expressions */
export type VarScope = ReadonlyMap<string, VarValue & { name: string }>;
const NO_VARS: VarScope = new Map();
let scope: VarScope = NO_VARS;
const scopeListeners = new Set<() => void>();
export const getVarScope = () => scope;
/** Set by the open document (App); every input reads variables from here. */
export function setVarScope(next: VarScope) {
  const same = next.size === scope.size && [...next].every(([k, a]) => { const b = scope.get(k); return b && b.v === a.v && b.d === a.d && b.name === a.name; });
  if (same) return;
  scope = next;
  scopeListeners.forEach((f) => f());
}
const subscribeScope = (f: () => void) => { scopeListeners.add(f); return () => { scopeListeners.delete(f); }; };
export const useVarScope = () => useSyncExternalStore(subscribeScope, getVarScope);

const FUNCTIONS = new Set(['min', 'max', 'abs', 'sqrt', 'round', 'floor', 'ceil', 'sin', 'cos', 'tan']);
/** Why a variable can't have this name, or null when it can. */
export function badVarName(name: string): string | null {
  if (!/^[a-z_]\w*$/i.test(name)) return 'Use letters, digits and _, starting with a letter';
  const n = name.toLowerCase();
  if (Object.hasOwn(UNIT_WORDS, n) || ANGLE_WORDS.has(n)) return `"${name}" is a unit`;
  if (n === 'pi' || FUNCTIONS.has(n)) return `"${name}" already means something in formulas`;
  return null;
}

// ---------- parsing ----------
/** A value and its dimension (0 = plain number, 1 = length in mm), and the tokens it came from. */
interface Q { v: number; d: number; from: number; to: number }

export type ParsedInput =
  /** expr: the formula to keep, when it uses variables; units are written out so it means the same whatever the document unit */
  | { value: number; expr?: string; error?: undefined }
  | { error: string; value?: undefined; expr?: undefined };

/**
 * Reads what was typed into a field. `kind` is what the field needs: a length (mm; bare numbers are in
 * `unit`) or a plain number. Variables are written #width; the # can be left off.
 * `1/2"` and `6 1/2"` work as fractions of an inch; `3'-6"` means 3 ft 6 in.
 */
export function parseInput(src: string, kind: 'length' | 'number', unit: LengthUnit = current, vars: VarScope = scope): ParsedInput {
  try {
    const { q, usesVars, text } = evaluate(String(src), kind, unit, vars);
    if (!Number.isFinite(q.v)) return { error: 'Divides by zero or is not a number' };
    return usesVars ? { value: q.v, expr: text } : { value: q.v };
  } catch (err) {
    if (err instanceof ParseError) return { error: err.message };
    throw err;
  }
}

/** Evaluates a length expression to mm. A bare number is in `unit`. NaN when it does not parse. */
export function parseLength(s: string, unit: LengthUnit = current): number {
  return parseInput(s, 'length', unit).value ?? NaN;
}

/** Evaluates a plain number expression (angles, counts). `deg` / `°` may follow. NaN when it does not parse. */
export function parseNumber(s: string): number {
  return parseInput(s, 'number').value ?? NaN;
}

class ParseError extends Error {}
const DEFAULT_ERROR = 'Not a number or formula';

/** s, e: where the token is in the typed text */
type Tok = { s: number; e: number } & ({ k: 'n'; v: number } | { k: 'u'; mm: number } | { k: 'op'; v: string } | { k: 'var'; name: string } | { k: 'fn'; v: string });

function tokenize(src: string, vars: VarScope): Tok[] {
  // architectural 3'-6" means 3' 6" (same length, so positions still match the typed text)
  const s = src.replace(/(['′])(\s*-\s*)(?=[\d.])/g, (_m, q: string, dash: string) => q + ' '.repeat(dash.length));
  const out: Tok[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    const num = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i.exec(s.slice(i));
    if (num) { out.push({ k: 'n', v: parseFloat(num[0]), s: i, e: i + num[0].length }); i += num[0].length; continue; }
    if ('+-*/(),'.includes(c)) { out.push({ k: 'op', v: c, s: i, e: i + 1 }); i++; continue; }
    const word = /^(#?[a-z_]\w*|["'″′°])/i.exec(s.slice(i));
    if (!word) throw new ParseError(c === '#' ? 'Type a variable name after #' : DEFAULT_ERROR);
    const at = { s: i, e: i + word[0].length };
    i = at.e;
    const w = word[0].toLowerCase();
    if (w[0] === '#') out.push({ k: 'var', name: word[0].slice(1), ...at });
    else if (FUNCTIONS.has(w) && /^\s*\(/.test(s.slice(i))) out.push({ k: 'fn', v: w, ...at });
    else if (w === 'pi') out.push({ k: 'n', v: Math.PI, ...at });
    else if (Object.hasOwn(UNIT_WORDS, w)) out.push({ k: 'u', mm: UNIT_WORDS[w], ...at });
    else if (ANGLE_WORDS.has(w)) { /* degrees: the number is already in degrees */ }
    else if (vars.has(w)) out.push({ k: 'var', name: word[0], ...at });
    else throw new ParseError(/^[a-z_]\w*$/.test(w) ? `No variable #${word[0]}` : DEFAULT_ERROR);
  }
  return out;
}

function evaluate(src: string, kind: 'length' | 'number', unit: LengthUnit, vars: VarScope): { q: Q; usesVars: boolean; text: string } {
  const t = tokenize(src, vars);
  if (!t.length) throw new ParseError('Type a value');
  let i = 0;
  const usesVars = t.some((x) => x.k === 'var');
  /** text added to the typed formula so that it keeps its meaning: units on bare numbers, # on names */
  const inserts: { at: number; text: string }[] = [];
  const peek = () => t[i] as Tok | undefined;
  const isOp = (v: string) => { const k = t[i]; return k?.k === 'op' && k.v === v; };
  const fail = (msg = DEFAULT_ERROR): never => { throw new ParseError(msg); };

  /** a plain number where a length is needed is in the document unit */
  const toLength = (a: Q): Q => {
    if (a.d === 1) return a;
    if (a.d !== 0) return fail();
    if (a.to - a.from === 1 && t[a.from].k === 'n' && /[\d.]/.test(src[t[a.from].s])) inserts.push({ at: t[a.from].e, text: ' ' + unit });
    else inserts.push({ at: t[a.from].s, text: '(' }, { at: t[a.to - 1].e, text: ') ' + unit });
    return { ...a, v: a.v * MM_PER[unit], d: 1 };
  };
  const add = (a: Q, b: Q, sign: number): Q => {
    if (a.d !== b.d) { a = toLength(a); b = toLength(b); }
    return { v: a.v + sign * b.v, d: a.d, from: a.from, to: b.to };
  };
  const call = (fn: string, from: number): Q => {
    i++; // the opening bracket
    let args = [expr()];
    while (isOp(',')) { i++; args.push(expr()); }
    if (!isOp(')')) fail();
    i++;
    if (args.some((a) => a.d === 1)) args = args.map(toLength);
    const d = args[0].d;
    const x = args[0].v;
    const at = { from, to: i };
    if (fn === 'min' || fn === 'max') return { v: Math[fn](...args.map((a) => a.v)), d, ...at };
    if (args.length > 1) fail(`${fn} takes one value`);
    if (fn === 'abs') return { v: Math.abs(x), d, ...at };
    if (d !== 0) fail(`${fn} needs a plain number, not a length`);
    const rad = (x * Math.PI) / 180;
    const v = fn === 'sin' ? Math.sin(rad) : fn === 'cos' ? Math.cos(rad) : fn === 'tan' ? Math.tan(rad) : (Math[fn as 'sqrt' | 'round' | 'floor' | 'ceil'])(x);
    return { v, d: 0, ...at };
  };
  // a value followed by its unit; `6 1/2"` (whole number, space, fraction) is a mixed number
  const primary = (): Q => {
    const from = i;
    const k = peek();
    let q: Q;
    if (!k) return fail('The formula is not finished');
    if (k.k === 'n') {
      i++;
      q = { v: k.v, d: 0, from, to: i };
      const n1 = t[i], sl = t[i + 1], n2 = t[i + 2];
      if (n1?.k === 'n' && sl?.k === 'op' && sl.v === '/' && n2?.k === 'n' && Number.isInteger(k.v)) {
        i += 3;
        q = { v: k.v + n1.v / n2.v, d: 0, from, to: i };
      } else if (n1?.k === 'op' && n1.v === '/' && sl?.k === 'n' && n2?.k === 'u') {
        // `1/2"`: a fraction written before its unit
        i += 2;
        q = { v: k.v / sl.v, d: 0, from, to: i };
      }
    } else if (k.k === 'var') {
      i++;
      const v = vars.get(k.name.toLowerCase()) ?? fail(`No variable #${k.name}`);
      if (src[k.s] !== '#') inserts.push({ at: k.s, text: '#' });
      return { v: v.v, d: v.d, from, to: i };
    } else if (k.k === 'fn') {
      i++;
      q = call(k.v, from);
    } else if (isOp('(')) {
      i++;
      const inner = expr();
      if (!isOp(')')) fail('A bracket is not closed');
      i++;
      q = { ...inner, from, to: i };
    } else return fail();
    const u = peek();
    if (u?.k === 'u') {
      if (q.d !== 0) fail();
      i++;
      q = { v: q.v * u.mm, d: 1, from, to: i };
    }
    return q;
  };
  const unary = (): Q => {
    const from = i;
    if (isOp('-')) { i++; const q = unary(); return { ...q, v: -q.v, from }; }
    if (isOp('+')) { i++; return { ...unary(), from }; }
    return primary();
  };
  const term = (): Q => {
    let a = unary();
    for (;;) {
      if (isOp('*')) {
        i++;
        const b = unary();
        a = { v: a.v * b.v, d: a.d + b.d, from: a.from, to: b.to };
        if (a.d > 1) fail('A length times a length is an area, not a length');
      } else if (isOp('/')) {
        i++;
        const b = unary();
        a = { v: a.v / b.v, d: a.d - b.d, from: a.from, to: b.to };
        if (a.d < 0) fail('A number divided by a length is not a length');
      } else return a;
    }
  };
  const expr = (): Q => {
    let a = term();
    for (;;) {
      if (isOp('+')) { i++; a = add(a, term(), 1); }
      else if (isOp('-')) { i++; a = add(a, term(), -1); }
      // juxtaposed lengths add: 3' 6", 1 ft 2 in
      else if (a.d === 1 && peek()?.k === 'n' && t[i - 1].k === 'u') a = add(a, term(), 1);
      else return a;
    }
  };
  let q = expr();
  if (i !== t.length) fail();
  if (kind === 'length') q = toLength(q);
  else if (q.d !== 0) fail('This needs a plain number, not a length');
  let text = src;
  // later positions first; at one position, in the order they were added
  for (const x of inserts.map((x, n) => ({ ...x, n })).sort((a, b) => b.at - a.at || b.n - a.n)) text = text.slice(0, x.at) + x.text + text.slice(x.at);
  return { q, usesVars, text: text.trim() };
}
