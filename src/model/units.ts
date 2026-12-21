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

// ---------- parsing ----------
interface Q { v: number; d: number } // value (mm for lengths) and dimension: 0 = plain number, 1 = length

/**
 * Evaluates a length expression to mm. A bare number is in `unit`. NaN when it does not parse.
 * `1/2"` and `6 1/2"` work as fractions of an inch; `3'-6"` means 3 ft 6 in.
 */
export function parseLength(s: string, unit: LengthUnit = current): number {
  const q = evaluate(s, true, unit);
  if (!q) return NaN;
  if (q.d === 0) return q.v * MM_PER[unit];
  return q.d === 1 ? q.v : NaN;
}

/** Evaluates a plain number expression (angles, counts). `deg` / `°` may follow. NaN when it does not parse. */
export function parseNumber(s: string): number {
  const q = evaluate(s, false, 'mm');
  return q && q.d === 0 ? q.v : NaN;
}

type Tok = { k: 'n'; v: number } | { k: 'u'; mm: number } | { k: 'op'; v: string };

function tokenize(src: string, lengths: boolean): Tok[] | null {
  // architectural 3'-6" means 3' 6"
  const s = src.trim().toLowerCase().replace(/(['′])\s*-\s*(?=[\d.])/g, '$1 ');
  const out: Tok[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) { i++; continue; }
    const num = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/.exec(s.slice(i));
    if (num) { out.push({ k: 'n', v: parseFloat(num[0]) }); i += num[0].length; continue; }
    if ('+-*/()'.includes(c)) { out.push({ k: 'op', v: c }); i++; continue; }
    const word = /^([a-z]+|["'″′°])/.exec(s.slice(i));
    if (!word) return null;
    const w = word[0];
    if (lengths && w in UNIT_WORDS) out.push({ k: 'u', mm: UNIT_WORDS[w] });
    else if (ANGLE_WORDS.has(w)) { /* degrees: the number is already in degrees */ }
    else return null;
    i += w.length;
  }
  return out;
}

function evaluate(src: string, lengths: boolean, unit: LengthUnit): Q | null {
  const t = tokenize(String(src), lengths);
  if (!t || !t.length) return null;
  let i = 0;
  const peek = () => t[i];
  const isOp = (v: string) => t[i]?.k === 'op' && (t[i] as { v: string }).v === v;
  const fail = (): never => { throw new Error('parse'); };

  const add = (a: Q, b: Q, sign: number): Q => {
    if (a.d === b.d) return { v: a.v + sign * b.v, d: a.d };
    // a plain number next to a length is in the document unit
    const u = MM_PER[unit];
    if (a.d === 0 && b.d === 1) return { v: a.v * u + sign * b.v, d: 1 };
    if (a.d === 1 && b.d === 0) return { v: a.v + sign * b.v * u, d: 1 };
    return fail();
  };
  // a value followed by its unit; `6 1/2"` (whole number, space, fraction) is a mixed number
  const primary = (): Q => {
    const k = peek();
    let q: Q;
    if (!k) return fail();
    if (k.k === 'n') {
      i++;
      q = { v: k.v, d: 0 };
      const n1 = t[i], sl = t[i + 1], n2 = t[i + 2];
      if (n1?.k === 'n' && sl?.k === 'op' && sl.v === '/' && n2?.k === 'n' && Number.isInteger(k.v)) {
        q = { v: k.v + n1.v / n2.v, d: 0 };
        i += 3;
      } else if (n1?.k === 'op' && n1.v === '/' && sl?.k === 'n' && n2?.k === 'u') {
        // `1/2"`: a fraction written before its unit
        q = { v: k.v / sl.v, d: 0 };
        i += 2;
      }
    } else if (isOp('(')) {
      i++;
      q = expr();
      if (!isOp(')')) fail();
      i++;
    } else return fail();
    const u = peek();
    if (u?.k === 'u') {
      if (q.d !== 0) fail();
      i++;
      q = { v: q.v * u.mm, d: 1 };
    }
    return q;
  };
  const unary = (): Q => {
    if (isOp('-')) { i++; const q = unary(); return { v: -q.v, d: q.d }; }
    if (isOp('+')) { i++; return unary(); }
    return primary();
  };
  const term = (): Q => {
    let a = unary();
    for (;;) {
      if (isOp('*')) { i++; const b = unary(); a = { v: a.v * b.v, d: a.d + b.d }; if (a.d > 1) fail(); }
      else if (isOp('/')) {
        i++;
        const b = unary();
        a = { v: a.v / b.v, d: a.d - b.d };
        if (a.d < 0) fail();
      } else return a;
    }
  };
  const expr = (): Q => {
    let a = term();
    for (;;) {
      if (isOp('+')) { i++; a = add(a, term(), 1); }
      else if (isOp('-')) { i++; a = add(a, term(), -1); }
      // juxtaposed lengths add: 3' 6", 1 ft 2 in
      else if (a.d === 1 && peek()?.k === 'n') a = add(a, term(), 1);
      else return a;
    }
  };
  try {
    const q = expr();
    if (i !== t.length || !Number.isFinite(q.v)) return null;
    return q;
  } catch {
    return null;
  }
}
