// Sketch editing operations as plain functions on (entities, constraints): polygon, fillet, trim, offset,
// mirror, linear pattern, projected (Use) edges, and the constraint tools. The sketcher calls these and
// then runs the solver. Nothing here touches the viewport.
import type { PtRef, SketchConstraint, SketchEntity, Vec2 } from '../model/document';
import { arcInfo, entityEnds, fitEdge, inSweep, sampleEntity } from '../kernel/sketchGeom.js';
import { coincidentGroup, entityRefs, fixedAt, point, pruneConstraints, refKey, sameRef } from './solver';

export const uid = () => Math.random().toString(36).slice(2, 9);
const TAU = Math.PI * 2;
const sub = (a: Vec2, b: Vec2): Vec2 => [a[0] - b[0], a[1] - b[1]];
const add = (a: Vec2, b: Vec2, k = 1): Vec2 => [a[0] + b[0] * k, a[1] + b[1] * k];
const dot = (a: Vec2, b: Vec2) => a[0] * b[0] + a[1] * b[1];
const cross = (a: Vec2, b: Vec2) => a[0] * b[1] - a[1] * b[0];
const len = (a: Vec2) => Math.hypot(a[0], a[1]);
const unit = (a: Vec2): Vec2 => { const l = len(a) || 1; return [a[0] / l, a[1] / l]; };
const dist = (a: Vec2, b: Vec2) => len(sub(a, b));
const cp = (p: Vec2): Vec2 => [p[0], p[1]];
export const isRound = (e?: SketchEntity) => !!e && (e.t === 'circle' || e.t === 'arc');
export const radiusOf = (e: SketchEntity) => (e.t === 'arc' ? dist(e.c!, e.p![0]) : e.r!);

/** Unit direction of a line, p0 to p1. */
export const dirOf = (l: SketchEntity): Vec2 => unit(sub(l.p![1], l.p![0]));

/** Where the infinite lines through two lines cross, or null when they are parallel. */
export function lineCross(e: SketchEntity, f: SketchEntity): Vec2 | null {
  const [a, b] = e.p!, [c, d] = f.p!;
  const r = sub(b, a), q = sub(d, c), den = cross(r, q);
  if (Math.abs(den) < 1e-12 * (len(r) * len(q) || 1)) return null;
  const t = cross(sub(c, a), q) / den;
  return add(a, r, t);
}

// ---------- drawing helpers ----------

/** Regular polygon inscribed in a construction circle: n lines, corners on the circle, all sides equal. */
export function polygon(center: Vec2, corner: Vec2, n: number, construction?: boolean) {
  const r = dist(center, corner), a0 = Math.atan2(corner[1] - center[1], corner[0] - center[0]);
  const pts: Vec2[] = Array.from({ length: n }, (_, i) => [center[0] + r * Math.cos(a0 + (i * TAU) / n), center[1] + r * Math.sin(a0 + (i * TAU) / n)]);
  const circle: SketchEntity = { id: uid(), t: 'circle', c: cp(center), r, construction: true };
  const base = construction ? { construction: true } : {};
  const lines: SketchEntity[] = pts.map((p, i) => ({ id: uid(), t: 'line', p: [cp(p), cp(pts[(i + 1) % n])], ...base }));
  const cons: SketchConstraint[] = [];
  lines.forEach((l, i) => {
    cons.push({ id: uid(), t: 'coincident', a: { e: l.id, k: 'p1' }, b: { e: lines[(i + 1) % n].id, k: 'p0' } });
    cons.push({ id: uid(), t: 'onCurve', a: { e: l.id, k: 'p0' }, e: circle.id });
    if (i) cons.push({ id: uid(), t: 'equal', e: lines[0].id, f: l.id });
  });
  return { ents: [circle, ...lines], cons, circle };
}

/** Arc through three points (start, end, and one on the arc), or null when they are in line. */
export function arcThrough(s: Vec2, e: Vec2, m: Vec2): SketchEntity | null {
  const c = circumcenter(s, e, m);
  if (!c) return null;
  const arc: SketchEntity = { id: uid(), t: 'arc', c, p: [cp(s), cp(e)] };
  const am = Math.atan2(m[1] - c[1], m[0] - c[0]);
  if (!inSweep(arc, am)) arc.p = [cp(e), cp(s)];
  return arc;
}

export function circumcenter(a: Vec2, b: Vec2, c: Vec2): Vec2 | null {
  const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
  if (Math.abs(d) < 1e-9) return null;
  const a2 = dot(a, a), b2 = dot(b, b), c2 = dot(c, c);
  return [(a2 * (b[1] - c[1]) + b2 * (c[1] - a[1]) + c2 * (a[1] - b[1])) / d, (a2 * (c[0] - b[0]) + b2 * (a[0] - c[0]) + c2 * (b[0] - a[0])) / d];
}

/** Direction a curve leaves (or arrives at) point ref r, pointing away from the curve, for tangent arcs. */
export function tangentAt(e: SketchEntity, k: string): Vec2 | null {
  if (e.t === 'line') return unit(k === 'p1' ? sub(e.p![1], e.p![0]) : sub(e.p![0], e.p![1]));
  if (e.t === 'arc') {
    const p = k === 'p1' ? e.p![1] : e.p![0];
    const rad = unit(sub(p, e.c!));
    const ccw: Vec2 = [-rad[1], rad[0]];
    return k === 'p1' ? ccw : [-ccw[0], -ccw[1]];
  }
  return null;
}

/** Arc starting at s heading along t, ending at e (Onshape's tangent arc). */
export function tangentArc(s: Vec2, t: Vec2, e: Vec2): { arc: SketchEntity; startKey: 'p0' | 'p1' } | null {
  const n: Vec2 = [-t[1], t[0]];
  const v = sub(e, s), q = dot(n, v);
  if (Math.abs(q) < 1e-6 * (len(v) || 1)) return null;
  const k = dot(v, v) / (2 * q);
  const c = add(s, n, k);
  // centre on the left means we turn counter-clockwise from s
  return k > 0 ? { arc: { id: uid(), t: 'arc', c, p: [cp(s), cp(e)] }, startKey: 'p0' } : { arc: { id: uid(), t: 'arc', c, p: [cp(e), cp(s)] }, startKey: 'p1' };
}

/**
 * A straight slot: a construction centreline from a to b (or an existing line), two sides and two round ends.
 * The ends turn about the centreline's ends, touch the sides smoothly and stay the same size, so the slot has
 * one width and follows its centreline.
 */
export function slot(line: Vec2[] | SketchEntity, width: number, construction?: boolean) {
  const mid: SketchEntity = Array.isArray(line) ? { id: uid(), t: 'line', p: [cp(line[0]), cp(line[1])], construction: true } : line;
  const [a, b] = mid.p!, r = width / 2, u = unit(sub(b, a)), n: Vec2 = [-u[1], u[0]];
  const base = construction ? { construction: true } : {};
  const a1 = add(a, n, r), a2 = add(a, n, -r), b1 = add(b, n, r), b2 = add(b, n, -r);
  const side1: SketchEntity = { id: uid(), t: 'line', p: [cp(a2), cp(b2)], ...base };
  const end: SketchEntity = { id: uid(), t: 'arc', c: cp(b), p: [cp(b2), cp(b1)], ...base };
  const side2: SketchEntity = { id: uid(), t: 'line', p: [cp(b1), cp(a1)], ...base };
  const start: SketchEntity = { id: uid(), t: 'arc', c: cp(a), p: [cp(a1), cp(a2)], ...base };
  const ring = [side1, end, side2, start];
  const cons: SketchConstraint[] = [
    { id: uid(), t: 'coincident', a: { e: start.id, k: 'c' }, b: { e: mid.id, k: 'p0' } },
    { id: uid(), t: 'coincident', a: { e: end.id, k: 'c' }, b: { e: mid.id, k: 'p1' } },
    { id: uid(), t: 'equal', e: end.id, f: start.id },
  ];
  ring.forEach((e, i) => {
    const next = ring[(i + 1) % 4];
    cons.push({ id: uid(), t: 'coincident', a: { e: e.id, k: 'p1' }, b: { e: next.id, k: 'p0' } }, { id: uid(), t: 'tangent', e: e.id, f: next.id });
  });
  return { mid, ents: Array.isArray(line) ? [mid, ...ring] : ring, cons, sides: [side1, side2] as const };
}

/** The outline of a slot, closed, for its preview. */
export function slotOutline(a: Vec2, b: Vec2, width: number): Vec2[] {
  const pts = slot([a, b], width).ents.slice(1).flatMap((e) => sampleEntity(e) as Vec2[]);
  return [...pts, pts[0]];
}

/** The width dimension of a slot: the distance between its sides. */
export const slotWidth = (sides: readonly [SketchEntity, SketchEntity], width: number, expr?: string): SketchConstraint =>
  ({ id: uid(), t: 'distance', e: sides[0].id, f: sides[1].id, v: width, s: 1, ...(expr ? { expr } : {}) });

// ---------- intersections (for trim) ----------

function segSeg(a: Vec2, b: Vec2, c: Vec2, d: Vec2): Vec2 | null {
  const r = sub(b, a), s = sub(d, c), den = cross(r, s);
  if (Math.abs(den) < 1e-12) return null;
  const t = cross(sub(c, a), s) / den, u = cross(sub(c, a), r) / den;
  return t >= -1e-9 && t <= 1 + 1e-9 && u >= -1e-9 && u <= 1 + 1e-9 ? add(a, r, t) : null;
}
function segCircle(a: Vec2, b: Vec2, c: Vec2, r: number): Vec2[] {
  const d = sub(b, a), f = sub(a, c);
  const A = dot(d, d), B = 2 * dot(f, d), C = dot(f, f) - r * r, disc = B * B - 4 * A * C;
  if (disc < 0 || A < 1e-18) return [];
  const sq = Math.sqrt(disc), out: Vec2[] = [];
  for (const t of [(-B - sq) / (2 * A), (-B + sq) / (2 * A)]) if (t >= -1e-9 && t <= 1 + 1e-9) out.push(add(a, d, t));
  return out;
}
function circleCircle(c1: Vec2, r1: number, c2: Vec2, r2: number): Vec2[] {
  const d = dist(c1, c2);
  if (d < 1e-12 || d > r1 + r2 + 1e-9 || d < Math.abs(r1 - r2) - 1e-9) return [];
  const a = (r1 * r1 - r2 * r2 + d * d) / (2 * d), h = Math.sqrt(Math.max(0, r1 * r1 - a * a));
  const u = unit(sub(c2, c1)), m = add(c1, u, a);
  return h < 1e-12 ? [m] : [add(m, [-u[1], u[0]], h), add(m, [u[1], -u[0]], h)];
}
const onArc = (e: SketchEntity, p: Vec2) => e.t !== 'arc' || inSweep(e, Math.atan2(p[1] - e.c![1], p[0] - e.c![0]));

/** Points where curve a crosses curve b. */
export function intersect(a: SketchEntity, b: SketchEntity): Vec2[] {
  let out: Vec2[] = [];
  const poly = (e: SketchEntity) => sampleEntity(e, 1) as Vec2[];
  if (a.t === 'line' && b.t === 'line') { const p = segSeg(a.p![0], a.p![1], b.p![0], b.p![1]); return p ? [p] : []; }
  if (a.t === 'line' && isRound(b)) return segCircle(a.p![0], a.p![1], b.c!, radiusOf(b)).filter((p) => onArc(b, p));
  if (isRound(a) && b.t === 'line') return segCircle(b.p![0], b.p![1], a.c!, radiusOf(a)).filter((p) => onArc(a, p));
  if (isRound(a) && isRound(b)) return circleCircle(a.c!, radiusOf(a), b.c!, radiusOf(b)).filter((p) => onArc(a, p) && onArc(b, p));
  // anything with a spline (or legacy rect): polyline against polyline
  const A = poly(a), B = poly(b);
  for (let i = 0; i < A.length - 1; i++) for (let j = 0; j < B.length - 1; j++) {
    const p = segSeg(A[i], A[i + 1], B[j], B[j + 1]);
    if (p) out.push(p);
  }
  out = out.filter((p, i) => out.findIndex((q) => dist(p, q) < 1e-6) === i);
  return out;
}

// ---------- trim ----------

const refsOn = (cons: SketchConstraint[], r: PtRef) =>
  cons.filter((c) => { const x = c as { a?: PtRef; b?: PtRef }; return (x.a && sameRef(x.a, r)) || (x.b && sameRef(x.b, r)); });
const dropRefs = (cons: SketchConstraint[], r: PtRef) => cons.filter((c) => !refsOn([c], r).length);
function moveRefs(cons: SketchConstraint[], from: PtRef, to: PtRef) {
  for (const c of cons) {
    const x = c as { a?: PtRef; b?: PtRef };
    if (x.a && sameRef(x.a, from)) x.a = { ...to };
    if (x.b && sameRef(x.b, from)) x.b = { ...to };
  }
}

/**
 * Trim the piece of entity `id` under `at` back to the nearest crossings (Onshape's trim).
 * Returns the new entities and constraints, or a reason it could not.
 */
export function trim(entsIn: SketchEntity[], consIn: SketchConstraint[], id: string, at: Vec2): { ents: SketchEntity[]; cons: SketchConstraint[] } | string {
  const r = trimPiece(entsIn, consIn, id, at);
  // a fixed entity stays fixed, at its new ends
  if (typeof r !== 'string') r.cons = r.cons.map((c) => (c.t === 'fix' && c.e === id && r.ents.some((x) => x.id === id) ? { id: c.id, t: 'fix', e: id, ...fixedAt(r.ents, c)! } : c));
  return r;
}

function trimPiece(entsIn: SketchEntity[], consIn: SketchConstraint[], id: string, at: Vec2): { ents: SketchEntity[]; cons: SketchConstraint[] } | string {
  let ents = entsIn, cons = consIn;
  const e = ents.find((x) => x.id === id);
  if (!e) return 'Nothing to trim';
  if (e.t === 'spline' || e.t === 'rect') return 'Trim works on lines, arcs and circles';
  if (e.src) return 'Converted edges follow the model, so they cannot be trimmed';
  const hits: { p: Vec2; by: string }[] = [];
  for (const o of ents) if (o.id !== id && o.t !== 'rect') for (const p of intersect(e, o)) hits.push({ p, by: o.id });
  const remove = () => ({ ents: ents.filter((x) => x.id !== id), cons: pruneConstraints(ents.filter((x) => x.id !== id), cons) });
  const onCurve = (r: PtRef, by: string): SketchConstraint => ({ id: uid(), t: 'onCurve', a: r, e: by });

  if (e.t === 'line') {
    const [a, b] = e.p!, L = dist(a, b);
    const tOf = (p: Vec2) => dot(sub(p, a), sub(b, a)) / (L * L);
    const tc = tOf(at);
    const ts = hits.map((h) => ({ ...h, t: tOf(h.p) })).filter((h) => h.t > 1e-6 && h.t < 1 - 1e-6);
    const lo = ts.filter((h) => h.t < tc).sort((x, y) => y.t - x.t)[0];
    const hi = ts.filter((h) => h.t > tc).sort((x, y) => x.t - y.t)[0];
    if (!lo && !hi) return remove();
    ents = ents.map((x) => (x.id === id ? structuredClone(x) : x));
    cons = structuredClone(cons);
    const E = ents.find((x) => x.id === id)!;
    delete E.d; delete E.dAt; delete E.dMode;
    const p0: PtRef = { e: id, k: 'p0' }, p1: PtRef = { e: id, k: 'p1' };
    if (!lo) { cons = dropRefs(cons, p0); E.p![0] = cp(hi!.p); cons.push(onCurve(p0, hi!.by)); }
    else if (!hi) { cons = dropRefs(cons, p1); E.p![1] = cp(lo.p); cons.push(onCurve(p1, lo.by)); }
    else {
      const F: SketchEntity = { id: uid(), t: 'line', p: [cp(hi.p), cp(b)], construction: E.construction };
      moveRefs(cons, p1, { e: F.id, k: 'p1' });
      E.p![1] = cp(lo.p);
      ents.push(F);
      for (const c of [...cons]) if ((c.t === 'h' || c.t === 'v') && c.e === id) cons.push({ id: uid(), t: c.t, e: F.id });
        else if ((c.t === 'parallel' || c.t === 'perpendicular') && (c.e === id || c.f === id)) cons.push({ id: uid(), t: c.t, e: c.e === id ? F.id : c.e, f: c.f === id ? F.id : c.f });
      cons.push(onCurve(p1, lo.by), onCurve({ e: F.id, k: 'p0' }, hi.by), { id: uid(), t: 'onCurve', a: { e: F.id, k: 'p0' }, e: id });
    }
    return { ents, cons };
  }

  // circles and arcs: work in angles
  const c = e.c!, r = radiusOf(e);
  const ang = (p: Vec2) => Math.atan2(p[1] - c[1], p[0] - c[0]);
  const pAt = (a: number): Vec2 => [c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)];
  if (e.t === 'circle') {
    if (hits.length < 2) return hits.length ? 'A circle needs two crossings to trim' : remove();
    const ac = ang(at);
    const rel = hits.map((h) => ({ ...h, u: ((ang(h.p) - ac) % TAU + TAU) % TAU })).sort((x, y) => x.u - y.u);
    const next = rel[0], prev = rel[rel.length - 1]; // nearest crossing counter-clockwise and clockwise of the click
    ents = ents.map((x) => (x.id === id ? structuredClone(x) : x));
    cons = structuredClone(cons);
    const E = ents.find((x) => x.id === id)!;
    // keep the rest: from the next crossing round to the previous one
    E.t = 'arc';
    E.p = [pAt(ang(next.p)), pAt(ang(prev.p))];
    if (E.dd) E.dr = E.dd / 2;
    delete E.r; delete E.dd; delete E.dAt;
    cons.push(onCurve({ e: id, k: 'p0' }, next.by), onCurve({ e: id, k: 'p1' }, prev.by));
    return { ents, cons };
  }
  // arc
  const { a0, a1 } = arcInfo(e);
  const uOf = (p: Vec2) => (((ang(p) - a0) % TAU) + TAU) % TAU;
  const uc = uOf(at);
  const us = hits.map((h) => ({ ...h, u: uOf(h.p) })).filter((h) => h.u > 1e-6 && h.u < a1 - a0 - 1e-6);
  const lo = us.filter((h) => h.u < uc).sort((x, y) => y.u - x.u)[0];
  const hi = us.filter((h) => h.u > uc).sort((x, y) => x.u - y.u)[0];
  if (!lo && !hi) return remove();
  ents = ents.map((x) => (x.id === id ? structuredClone(x) : x));
  cons = structuredClone(cons);
  const E = ents.find((x) => x.id === id)!;
  delete E.dAt;
  const p0: PtRef = { e: id, k: 'p0' }, p1: PtRef = { e: id, k: 'p1' };
  if (!lo) { cons = dropRefs(cons, p0); E.p![0] = pAt(a0 + hi!.u); cons.push(onCurve(p0, hi!.by)); }
  else if (!hi) { cons = dropRefs(cons, p1); E.p![1] = pAt(a0 + lo.u); cons.push(onCurve(p1, lo.by)); }
  else {
    const F: SketchEntity = { id: uid(), t: 'arc', c: cp(c), p: [pAt(a0 + hi.u), cp(E.p![1])], construction: E.construction };
    moveRefs(cons, p1, { e: F.id, k: 'p1' });
    E.p![1] = pAt(a0 + lo.u);
    ents.push(F);
    cons.push(
      onCurve(p1, lo.by), onCurve({ e: F.id, k: 'p0' }, hi.by),
      { id: uid(), t: 'coincident', a: { e: F.id, k: 'c' }, b: { e: id, k: 'c' } },
      { id: uid(), t: 'equal', e: id, f: F.id },
    );
  }
  return { ents, cons };
}

// ---------- fillet ----------

/**
 * Round the corner where two lines meet at point `r`. Like Onshape, the original lines stay as construction
 * (a "virtual sharp"), so dimensions on them keep working; new solid lines run to the arc.
 */
export function fillet(entsIn: SketchEntity[], consIn: SketchConstraint[], r: PtRef, radius: number) {
  const ents = structuredClone(entsIn);
  let cons = structuredClone(consIn);
  const group = coincidentGroup(cons, r);
  const at = point(ents, r);
  if (!at) return 'Pick a corner';
  const lines = group
    .map((g) => ({ g, e: ents.find((x) => x.id === g.e) }))
    .filter((x) => x.e?.t === 'line' && !x.e.construction && (x.g.k === 'p0' || x.g.k === 'p1'));
  // also catch line ends that sit on the corner without a constraint
  for (const e of ents) if (e.t === 'line' && !e.construction) e.p!.forEach((p, i) => {
    const k = i ? 'p1' : 'p0';
    if (dist(p, at) < 1e-6 && !lines.some((x) => x.e!.id === e.id)) lines.push({ g: { e: e.id, k }, e });
  });
  if (lines.length !== 2) return 'A fillet needs a corner where exactly two lines meet';
  const [A, B] = lines;
  const far = (x: typeof A) => x.e!.p![x.g.k === 'p0' ? 1 : 0];
  const V = cp(at);
  const u1 = unit(sub(far(A), V)), u2 = unit(sub(far(B), V));
  const theta = Math.acos(Math.max(-1, Math.min(1, dot(u1, u2))));
  if (theta < 1e-3 || Math.PI - theta < 1e-3) return 'The lines are in line; nothing to round';
  const t = radius / Math.tan(theta / 2);
  if (t >= dist(far(A), V) - 1e-6 || t >= dist(far(B), V) - 1e-6) return 'That radius is too big for these lines';
  const T1 = add(V, u1, t), T2 = add(V, u2, t);
  const C = add(V, unit(add(u1, u2)), radius / Math.sin(theta / 2));
  const ccw = cross(sub(T1, C), sub(T2, C)) > 0;
  const arc: SketchEntity = { id: uid(), t: 'arc', c: C, p: ccw ? [T1, cp(T2)] : [T2, cp(T1)], dr: +radius.toFixed(6) };
  const arcAt = (T: 'T1' | 'T2'): PtRef => ({ e: arc.id, k: (T === 'T1') === ccw ? 'p0' : 'p1' });
  ents.push(arc);
  for (const [x, T, tag] of [[A, T1, 'T1'], [B, T2, 'T2']] as const) {
    const old = x.e!;
    const farKey = x.g.k === 'p0' ? 'p1' : 'p0';
    const solid: SketchEntity = { id: uid(), t: 'line', p: farKey === 'p0' ? [cp(far(x)), cp(T)] : [cp(T), cp(far(x))] };
    old.construction = true;
    ents.push(solid);
    const sharpEnd: PtRef = { e: solid.id, k: x.g.k };
    cons.push(
      { id: uid(), t: 'coincident', a: { e: solid.id, k: farKey }, b: { e: old.id, k: farKey } },
      { id: uid(), t: 'onCurve', a: sharpEnd, e: old.id },
      { id: uid(), t: 'coincident', a: sharpEnd, b: arcAt(tag) },
      { id: uid(), t: 'tangent', e: solid.id, f: arc.id },
    );
    for (const c of [...cons]) if ((c.t === 'h' || c.t === 'v') && c.e === old.id) cons.push({ id: uid(), t: c.t, e: solid.id });
  }
  cons = pruneConstraints(ents, cons);
  return { ents, cons, arc };
}

// ---------- offset ----------

/**
 * Offset copies of lines, arcs and circles by `d`. Connected lines and arcs are walked as chains so corners
 * stay joined; on closed loops a positive distance goes outward.
 */
export function offset(ents: SketchEntity[], ids: string[], d: number) {
  const pick = ents.filter((e) => ids.includes(e.id) && (e.t === 'line' || e.t === 'arc' || e.t === 'circle'));
  const out: SketchEntity[] = [];
  const cons: SketchConstraint[] = [];
  for (const c of pick.filter((e) => e.t === 'circle')) {
    if (c.r! + d > 1e-6) out.push({ id: uid(), t: 'circle', c: cp(c.c!), r: c.r! + d, construction: c.construction });
  }
  const open = pick.filter((e) => e.t !== 'circle');
  const used = new Set<string>();
  const key = (p: Vec2) => p[0].toFixed(5) + ',' + p[1].toFixed(5);
  for (const first of open) {
    if (used.has(first.id)) continue;
    // walk the chain both ways from `first`
    const chain: { e: SketchEntity; rev: boolean }[] = [{ e: first, rev: false }];
    used.add(first.id);
    const extend = (forward: boolean) => {
      for (;;) {
        const endItem = forward ? chain[chain.length - 1] : chain[0];
        const [a, b] = entityEnds(endItem.e)!;
        const tip = forward ? (endItem.rev ? a : b) : (endItem.rev ? b : a);
        const next = open.find((x) => !used.has(x.id) && entityEnds(x)!.some((p) => key(p) === key(tip)));
        if (!next) return;
        used.add(next.id);
        const [na] = entityEnds(next)!;
        const rev = forward ? key(na) !== key(tip) : key(na) === key(tip);
        if (forward) chain.push({ e: next, rev }); else chain.unshift({ e: next, rev });
      }
    };
    extend(true);
    extend(false);
    const ends = (x: { e: SketchEntity; rev: boolean }) => { const [a, b] = entityEnds(x.e)!; return x.rev ? [b, a] : [a, b]; };
    const closed = chain.length > 1 && key(ends(chain[0])[0]) === key(ends(chain[chain.length - 1])[1]);
    // signed area of the walk: counter-clockwise loops have the inside on the left
    let s = d;
    if (closed) {
      const pts = chain.flatMap((x) => { const p = sampleEntity(x.e, 0.3) as Vec2[]; return x.rev ? [...p].reverse() : p; });
      const area = pts.reduce((acc, p, i) => acc + cross(p, pts[(i + 1) % pts.length]), 0) / 2;
      s = area > 0 ? -d : d; // left offset = s; outward for positive d
    }
    const made = chain.map(({ e, rev }) => {
      if (e.t === 'line') {
        const [a, b] = rev ? [e.p![1], e.p![0]] : [e.p![0], e.p![1]];
        const u = unit(sub(b, a)), n: Vec2 = [-u[1], u[0]];
        return { id: uid(), t: 'line', p: [add(a, n, s), add(b, n, s)], construction: e.construction, rev } as SketchEntity & { rev: boolean };
      }
      // arc walked counter-clockwise (not reversed) has its centre on the left
      const r = radiusOf(e) + (rev ? s : -s);
      const { a0, a1 } = arcInfo(e);
      const pa = (a: number): Vec2 => [e.c![0] + r * Math.cos(a), e.c![1] + r * Math.sin(a)];
      return { id: uid(), t: 'arc', c: cp(e.c!), p: [pa(a0), pa(a1)], construction: e.construction, rev } as SketchEntity & { rev: boolean };
    });
    const startOf = (m: SketchEntity & { rev: boolean }): PtRef => ({ e: m.id, k: m.rev ? 'p1' : 'p0' });
    const endOf = (m: SketchEntity & { rev: boolean }): PtRef => ({ e: m.id, k: m.rev ? 'p0' : 'p1' });
    const n = made.length;
    for (let i = 0; i < (closed ? n : n - 1); i++) {
      const A = made[i], B = made[(i + 1) % n];
      const ea = point([A], endOf(A))!, sb = point([B], startOf(B))!;
      if (A.t === 'line' && B.t === 'line') {
        // meet at the intersection of the two offset lines
        const r1 = sub(A.p![1], A.p![0]), r2 = sub(B.p![1], B.p![0]), den = cross(r1, r2);
        if (Math.abs(den) > 1e-12) {
          const t = cross(sub(B.p![0], A.p![0]), r2) / den;
          const X = add(A.p![0], r1, t);
          ea[0] = sb[0] = X[0];
          ea[1] = sb[1] = X[1];
        }
      }
      if (dist(ea, sb) < 1e-6) cons.push({ id: uid(), t: 'coincident', a: endOf(A), b: startOf(B) });
    }
    for (const m of made) { delete (m as { rev?: boolean }).rev; out.push(m); }
  }
  return { ents: out, cons };
}

// ---------- mirror and pattern ----------

/** Mirror entity `id` about line `axis`, linked by symmetric constraints (and equal radius for arcs/circles). */
export function mirror(ents: SketchEntity[], axisId: string, id: string) {
  const ax = ents.find((e) => e.id === axisId), e = ents.find((x) => x.id === id);
  if (!ax || ax.t !== 'line' || !e || e.id === ax.id) return null;
  const [p, q] = ax.p!, u = unit(sub(q, p));
  const refl = (x: Vec2): Vec2 => { const v = sub(x, p), k = dot(v, u); return add(p, sub(add([0, 0], u, 2 * k), v)); };
  const m: SketchEntity = structuredClone(e);
  m.id = uid();
  delete m.dAt; delete m.d; delete m.dd; delete m.dr; delete m.dMode; delete m.fixed; delete m.src;
  const pairs: [string, string][] = [];
  if (m.t === 'line') { m.p = [refl(e.p![0]), refl(e.p![1])]; pairs.push(['p0', 'p0'], ['p1', 'p1']); }
  if (m.t === 'circle') { m.c = refl(e.c!); pairs.push(['c', 'c']); }
  if (m.t === 'arc') { m.c = refl(e.c!); m.p = [refl(e.p![1]), refl(e.p![0])]; pairs.push(['c', 'c'], ['p0', 'p1'], ['p1', 'p0']); }
  if (m.t === 'spline') { m.pts = e.pts!.map(refl); e.pts!.forEach((_, i) => pairs.push(['s' + i, 's' + i])); }
  const cons: SketchConstraint[] = pairs.map(([a, b]) => ({ id: uid(), t: 'symmetric', a: { e: e.id, k: a }, b: { e: m.id, k: b }, e: axisId }));
  if (isRound(e)) cons.push({ id: uid(), t: 'equal', e: e.id, f: m.id });
  return { ent: m, cons };
}

/** Linear pattern: count copies (including the original) stepped by (dx, dy). Copies keep sizes equal to the original. */
export function pattern(ents: SketchEntity[], cons: SketchConstraint[], ids: string[], count: number, dx: number, dy: number) {
  const src = ents.filter((e) => ids.includes(e.id));
  const outE: SketchEntity[] = [];
  const outC: SketchConstraint[] = [];
  for (let k = 1; k < count; k++) {
    const map = new Map<string, string>();
    const mv = (p: Vec2): Vec2 => [p[0] + dx * k, p[1] + dy * k];
    for (const e of src) {
      const m: SketchEntity = structuredClone(e);
      m.id = uid();
      map.set(e.id, m.id);
      delete m.d; delete m.dd; delete m.dr; delete m.dAt; delete m.dMode; delete m.fixed; delete m.src;
      if (m.p) m.p = [mv(m.p[0]), mv(m.p[1])];
      if (m.c) m.c = mv(m.c);
      if (m.pts) m.pts = m.pts.map(mv);
      outE.push(m);
      if (e.t === 'line' || isRound(e)) outC.push({ id: uid(), t: 'equal', e: e.id, f: m.id });
    }
    // constraints inside the selection travel with the copies
    for (const c of cons) {
      if (c.t === 'fix') continue; // a copy goes somewhere else
      const x = c as { a?: PtRef; b?: PtRef; e?: string; f?: string };
      const all = [x.a?.e, x.b?.e, x.e, x.f].filter(Boolean) as string[];
      if (!all.length || !all.every((id) => map.has(id))) continue;
      const n = structuredClone(c) as SketchConstraint & { a?: PtRef; b?: PtRef; e?: string; f?: string };
      n.id = uid();
      if (n.a) n.a = { ...n.a, e: map.get(n.a.e)! };
      if (n.b) n.b = { ...n.b, e: map.get(n.b.e)! };
      if (n.e) n.e = map.get(n.e)!;
      if (n.f) n.f = map.get(n.f)!;
      outC.push(n);
    }
  }
  return { ents: outE, cons: outC };
}

// ---------- Use (project model edges) ----------

/**
 * A model edge projected onto the sketch plane (points already in sketch coordinates), as a fixed
 * line, circle, arc or spline.
 */
export function projectEdge(pts: Vec2[], src?: { b: string; e: number }): SketchEntity | null {
  const g = fitEdge(pts);
  return g ? { id: uid(), ...g, fixed: true, ...(src ? { src } : {}) } : null;
}

// ---------- constraint tools ----------

export type ConstraintKind = 'coincident' | 'midpoint' | 'equal' | 'tangent' | 'h' | 'v' | 'perpendicular' | 'parallel' | 'concentric' | 'fix';

/** What a constraint is called and drawn as. A coincident pair of centres is concentric. */
export type ConstraintLook = SketchConstraint['t'] | 'concentric';
export const lookOf = (c: SketchConstraint): ConstraintLook => (c.t === 'coincident' && c.a.k === 'c' && c.b.k === 'c' && c.a.e !== 'origin' && c.b.e !== 'origin' ? 'concentric' : c.t);

/** Fix constraints on the selected entities and points. */
export const fixesOn = (cons: SketchConstraint[], selEnts: string[], selPts: PtRef[]) =>
  cons.filter((c) => c.t === 'fix' && (c.a ? selPts.some((p) => sameRef(p, c.a!)) : selEnts.includes(c.e!)));

/**
 * Turn a selection into a constraint, the way Onshape's constraint tools do. Returns the new constraints,
 * or null when the selection is not (yet) enough.
 */
export function constraintFor(kind: ConstraintKind, ents: SketchEntity[], selEnts: string[], selPts: PtRef[], cons: SketchConstraint[]): SketchConstraint[] | null {
  const E = selEnts.map((id) => ents.find((e) => e.id === id)!).filter(Boolean);
  const lines = E.filter((e) => e.t === 'line');
  const rounds = E.filter(isRound);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mk = (c: Record<string, any>) => ({ id: uid(), ...c }) as unknown as SketchConstraint;
  switch (kind) {
    case 'h':
    case 'v':
      if (lines.length) return lines.map((l) => mk({ t: kind, e: l.id }));
      return null;
    case 'coincident':
      if (selPts.length >= 2) {
        const [a, b] = selPts;
        if (coincidentGroup(cons, a).some((g) => sameRef(g, b))) return [];
        return [mk({ t: 'coincident', a, b })];
      }
      if (selPts.length === 1 && E.length === 1 && E[0].t !== 'spline' && E[0].id !== selPts[0].e) return [mk({ t: 'onCurve', a: selPts[0], e: E[0].id })];
      return constraintFor('concentric', ents, selEnts, selPts, cons);
    case 'concentric': {
      // circles and arcs by their centre; a point can stand in for one of them
      const at: PtRef[] = [...rounds.map((e) => ({ e: e.id, k: 'c' })), ...selPts];
      if (at.length < 2 || !rounds.length || lines.length) return null;
      return at.slice(1).filter((r) => !coincidentGroup(cons, at[0]).some((g) => sameRef(g, r))).map((r) => mk({ t: 'coincident', a: at[0], b: r }));
    }
    case 'parallel':
    case 'perpendicular': {
      if (lines.length < 2) return null;
      const has = (f: string) => cons.some((c) => c.t === kind && ((c.e === lines[0].id && c.f === f) || (c.f === lines[0].id && c.e === f)));
      return lines.slice(1).filter((l) => !has(l.id)).map((l) => mk({ t: kind, e: lines[0].id, f: l.id }));
    }
    case 'fix': {
      const on = [...E.filter((e) => !e.fixed && e.t !== 'rect').map((e) => ({ e: e.id })), ...selPts.filter((p) => p.e !== 'origin' && !ents.find((e) => e.id === p.e)?.fixed).map((a) => ({ a }))];
      if (!on.length) return null;
      return on.filter((o) => !cons.some((c) => c.t === 'fix' && ('a' in o ? !!c.a && sameRef(c.a, o.a) : c.e === o.e))).map((o) => mk({ t: 'fix', ...o, ...fixedAt(ents, o)! }));
    }
    case 'midpoint':
      if (selPts.length === 1 && lines.length === 1 && lines[0].id !== selPts[0].e) return [mk({ t: 'midpoint', a: selPts[0], e: lines[0].id })];
      return null;
    case 'equal':
      if (lines.length >= 2) return lines.slice(1).map((l) => mk({ t: 'equal', e: lines[0].id, f: l.id }));
      if (rounds.length >= 2) return rounds.slice(1).map((l) => mk({ t: 'equal', e: rounds[0].id, f: l.id }));
      return null;
    case 'tangent': {
      if (E.length !== 2 || !rounds.length) return null;
      const [a, b] = E;
      let inner = false;
      if (isRound(a) && isRound(b)) inner = dist(a.c!, b.c!) < Math.max(radiusOf(a), radiusOf(b));
      return [mk({ t: 'tangent', e: a.id, f: b.id, inner })];
    }
  }
}

export { refKey };
export const allRefs = entityRefs;
