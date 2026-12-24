// A small 2D constraint solver for sketches: Gauss-Seidel projection over point coordinates.
// Each constraint is nudged back to true in turn, with pinned points (the origin, the point being dragged)
// held still, until nothing moves. Good for the constraints RobShape infers today
// (coincident, horizontal, vertical, midpoint, point on curve, parallel, perpendicular, fixed...) plus line length and circle diameter.
import type { DistanceDim, PtRef, SketchConstraint, SketchEntity, Vec2 } from '../model/document';

export const ORIGIN: PtRef = { e: 'origin', k: 'c' };
export const refKey = (r: PtRef) => r.e + ':' + r.k;
export const sameRef = (a: PtRef, b: PtRef) => a.e === b.e && a.k === b.k;

/** The live coordinate array a reference points at (edited in place), or null if it is gone. */
export function point(ents: SketchEntity[], r: PtRef, origin: Vec2 = [0, 0]): Vec2 | null {
  if (r.e === 'origin') return origin;
  const e = ents.find((x) => x.id === r.e);
  if (!e) return null;
  if (e.t === 'line' || e.t === 'arc') {
    if (r.k === 'p0') return e.p![0];
    if (r.k === 'p1') return e.p![1];
    if (r.k === 'c' && e.t === 'arc') return e.c!;
    return null;
  }
  if (e.t === 'circle') return r.k === 'c' ? e.c! : null;
  if (e.t === 'spline' && r.k[0] === 's') return e.pts![+r.k.slice(1)] ?? null;
  return null;
}

/** Every point reference of an entity. */
export function entityRefs(e: SketchEntity): PtRef[] {
  if (e.t === 'line') return [{ e: e.id, k: 'p0' }, { e: e.id, k: 'p1' }];
  if (e.t === 'arc') return [{ e: e.id, k: 'p0' }, { e: e.id, k: 'p1' }, { e: e.id, k: 'c' }];
  if (e.t === 'circle') return [{ e: e.id, k: 'c' }];
  if (e.t === 'spline') return e.pts!.map((_, i) => ({ e: e.id, k: 's' + i }));
  return [];
}

/** Drop constraints whose entities or points no longer exist. */
export function pruneConstraints(ents: SketchEntity[], cons: SketchConstraint[]) {
  const ids = new Set(['origin', ...ents.map((e) => e.id)]);
  const has = (r: PtRef) => ids.has(r.e) && !!point(ents, r);
  return cons.filter((c) => {
    const x = c as { a?: PtRef; b?: PtRef; e?: string; f?: string };
    if (x.a && !has(x.a)) return false;
    if (x.b && !has(x.b)) return false;
    if (x.e && !ids.has(x.e)) return false;
    if (x.f && !ids.has(x.f)) return false;
    return true;
  });
}

/** Every point coincident with `r` (including r), following chains of coincident constraints. */
export function coincidentGroup(cons: SketchConstraint[], r: PtRef): PtRef[] {
  const out: PtRef[] = [r];
  for (let i = 0; i < out.length; i++)
    for (const c of cons)
      if (c.t === 'coincident') {
        const other = sameRef(c.a, out[i]) ? c.b : sameRef(c.b, out[i]) ? c.a : null;
        if (other && !out.some((o) => sameRef(o, other))) out.push(other);
      }
  return out;
}

/** Where a fixed entity or point is held: the `at` and `r` of a fix constraint, taken from the geometry as it is now. */
export function fixedAt(ents: SketchEntity[], on: { e?: string; a?: PtRef }): { at: Vec2[]; r?: number } | null {
  if (on.a) { const p = point(ents, on.a); return p && { at: [[p[0], p[1]]] }; }
  const e = ents.find((x) => x.id === on.e);
  if (!e) return null;
  return { at: entityRefs(e).map((r) => [...point(ents, r)!] as Vec2), ...(e.t === 'circle' ? { r: e.r! } : {}) };
}

/**
 * The end point two tangent curves share, if they are joined: an end of one that is coincident with an end of
 * the other, or lies on it.
 */
function touching(cons: SketchConstraint[], e: SketchEntity, f: SketchEntity): PtRef | null {
  const ends = (x: SketchEntity): PtRef[] => (x.t === 'circle' ? [] : [{ e: x.id, k: 'p0' }, { e: x.id, k: 'p1' }]);
  for (const [x, y] of [[e, f], [f, e]])
    for (const r of ends(x)) {
      const group = coincidentGroup(cons, r);
      if (group.some((g) => g.e === y.id && g.k !== 'c')) return r;
      if (cons.some((c) => c.t === 'onCurve' && c.e === y.id && group.some((g) => sameRef(g, c.a)))) return r;
    }
  return null;
}

interface Var { e: SketchEntity; get: () => number; set: (v: number) => void }

/** Solver variables: point coordinates and circle radii, minus fixed (projected) entities and pinned keys. */
function variables(ents: SketchEntity[], pinned: Set<string> = new Set()): Var[] {
  const out: Var[] = [];
  const pt = (e: SketchEntity, key: string, p: Vec2) => {
    if (pinned.has(e.id + ':' + key)) return;
    out.push({ e, get: () => p[0], set: (v) => { p[0] = v; } }, { e, get: () => p[1], set: (v) => { p[1] = v; } });
  };
  for (const e of ents) {
    if (e.fixed) continue;
    if (e.t === 'line' || e.t === 'arc') { pt(e, 'p0', e.p![0]); pt(e, 'p1', e.p![1]); }
    if (e.t === 'arc' || e.t === 'circle') pt(e, 'c', e.c!);
    if (e.t === 'circle' && !pinned.has(e.id + ':r')) out.push({ e, get: () => e.r!, set: (v) => { e.r = v; } });
    if (e.t === 'spline') e.pts!.forEach((p, i) => pt(e, 's' + i, p));
  }
  return out;
}

const hyp = (a: Vec2, b: Vec2) => Math.hypot(b[0] - a[0], b[1] - a[1]);

/** Residuals of every constraint and driving dimension: all zero when the sketch is satisfied. */
function residualFn(ents: SketchEntity[], cons: SketchConstraint[], dims = true) {
  const origin: Vec2 = [0, 0];
  const byId = new Map(ents.map((e) => [e.id, e]));
  const P = (r: PtRef) => point(ents, r, origin);
  const radius = (e: SketchEntity) => (e.t === 'arc' ? hyp(e.c!, e.p![0]) : e.r!);
  const round = (e?: SketchEntity) => e && (e.t === 'circle' || e.t === 'arc');
  /** signed distance from p to the infinite line through l */
  const lineDist = (l: SketchEntity, p: Vec2) => {
    const [a, b] = l.p!, L = hyp(a, b) || 1e-12;
    return ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])) / L;
  };
  const angleOf = (l: SketchEntity) => Math.atan2(l.p![1][1] - l.p![0][1], l.p![1][0] - l.p![0][0]);
  const wrap = (d: number) => d - 2 * Math.PI * Math.round(d / (2 * Math.PI));
  // decided once, before anything moves: where joined tangents touch, and which of the two ways round
  // (0 or 180 degrees, 90 or 270) parallel and perpendicular lines are nearest to
  const joint = new Map<string, PtRef | null>();
  const turn = new Map<string, number>();
  for (const c of cons) {
    if (c.t !== 'tangent' && c.t !== 'parallel' && c.t !== 'perpendicular') continue;
    const e = byId.get(c.e), f = byId.get(c.f);
    if (!e || !f) continue;
    if (c.t === 'tangent') { joint.set(c.id, touching(cons, e, f)); continue; }
    if (e.t !== 'line' || f.t !== 'line') continue;
    const base = c.t === 'parallel' ? 0 : Math.PI / 2;
    turn.set(c.id, base + Math.PI * Math.round((angleOf(f) - angleOf(e) - base) / Math.PI));
  }
  return (): number[] => {
    const out: number[] = [];
    for (const c of cons) {
      switch (c.t) {
        case 'coincident': {
          const a = P(c.a), b = P(c.b);
          if (a && b) out.push(a[0] - b[0], a[1] - b[1]);
          break;
        }
        case 'h':
        case 'v': {
          const l = byId.get(c.e);
          if (l?.t === 'line') out.push(c.t === 'h' ? l.p![1][1] - l.p![0][1] : l.p![1][0] - l.p![0][0]);
          break;
        }
        case 'midpoint': {
          const p = P(c.a), l = byId.get(c.e);
          if (p && l?.t === 'line') out.push(p[0] - (l.p![0][0] + l.p![1][0]) / 2, p[1] - (l.p![0][1] + l.p![1][1]) / 2);
          break;
        }
        case 'onCurve': {
          const p = P(c.a), e = byId.get(c.e);
          if (!p || !e) break;
          if (e.t === 'line') out.push(lineDist(e, p));
          else if (round(e)) out.push(hyp(e.c!, p) - radius(e));
          break;
        }
        case 'equal': {
          const e = byId.get(c.e), f = byId.get(c.f);
          if (!e || !f) break;
          if (e.t === 'line' && f.t === 'line') out.push(hyp(e.p![0], e.p![1]) - hyp(f.p![0], f.p![1]));
          else if (round(e) && round(f)) out.push(radius(e) - radius(f));
          break;
        }
        case 'tangent': {
          let e = byId.get(c.e), f = byId.get(c.f);
          if (!e || !f) break;
          if (f.t === 'line') [e, f] = [f, e];
          // joined curves are tangent where they meet: the radius there is square to the line, or in line with
          // the other radius. Comparing distances instead would leave the joint seemingly free to slide.
          const j = joint.get(c.id), p = j && P(j);
          if (p && round(f)) {
            const c1 = f.c!, v: Vec2 = [p[0] - c1[0], p[1] - c1[1]];
            const [q, w] = e.t === 'line' ? e.p! : [e.c!, p], L = hyp(q, w) || 1e-12;
            const u: Vec2 = [(w[0] - q[0]) / L, (w[1] - q[1]) / L];
            out.push(e.t === 'line' ? v[0] * u[0] + v[1] * u[1] : v[0] * u[1] - v[1] * u[0]);
            break;
          }
          if (e.t === 'line' && round(f)) out.push(Math.abs(lineDist(e, f.c!)) - radius(f));
          else if (round(e) && round(f)) {
            const d = hyp(e.c!, f.c!);
            out.push(c.inner ? d - Math.abs(radius(e) - radius(f)) : d - radius(e) - radius(f));
          }
          break;
        }
        case 'parallel':
        case 'perpendicular': {
          const e = byId.get(c.e), f = byId.get(c.f), to = turn.get(c.id);
          if (!e || !f || to === undefined) break;
          // weighted by length like an angle dimension
          out.push(wrap(angleOf(f) - angleOf(e) - to) * Math.max(1, (hyp(e.p![0], e.p![1]) + hyp(f.p![0], f.p![1])) / 2));
          break;
        }
        case 'fix': {
          const refs = c.a ? [c.a] : entityRefs(byId.get(c.e!)!);
          refs.forEach((r, i) => { const p = P(r); if (p && c.at[i]) out.push(p[0] - c.at[i][0], p[1] - c.at[i][1]); });
          const e = c.e && byId.get(c.e);
          if (e && e.t === 'circle' && c.r) out.push(e.r! - c.r);
          break;
        }
        case 'symmetric': {
          const a = P(c.a), b = P(c.b), l = byId.get(c.e);
          if (!a || !b || l?.t !== 'line') break;
          const [p, q] = l.p!, L = hyp(p, q) || 1e-12, ux = (q[0] - p[0]) / L, uy = (q[1] - p[1]) / L;
          out.push(lineDist(l, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]), (b[0] - a[0]) * ux + (b[1] - a[1]) * uy);
          break;
        }
        case 'angle': {
          const e = byId.get(c.e), f = byId.get(c.f);
          if (e?.t !== 'line' || f?.t !== 'line') break;
          const [p, q] = e.p!, [r, s] = f.p!;
          const ax = (q[0] - p[0]) * c.se, ay = (q[1] - p[1]) * c.se, bx = (s[0] - r[0]) * c.sf, by = (s[1] - r[1]) * c.sf;
          let d = Math.atan2(ax * by - ay * bx, ax * bx + ay * by) - (c.s * c.v * Math.PI) / 180;
          while (d > Math.PI) d -= 2 * Math.PI;
          while (d < -Math.PI) d += 2 * Math.PI;
          // weight by line length so an angle error counts like the distance the line ends move
          out.push(d * Math.max(1, (hyp(p, q) + hyp(r, s)) / 2));
          break;
        }
        case 'distance': {
          const a = c.a && P(c.a), b = c.b && P(c.b), e = c.e ? byId.get(c.e) : undefined, f = c.f ? byId.get(c.f) : undefined;
          if (a && b) {
            out.push((c.dir === 'h' ? (b[0] - a[0]) * c.s : c.dir === 'v' ? (b[1] - a[1]) * c.s : hyp(a, b)) - c.v);
          } else if (e?.t === 'line') {
            // a point, or both ends of a second line (so the two lines stay parallel)
            for (const p of a ? [a] : f?.t === 'line' ? f.p! : []) out.push(lineDist(e, p) * c.s - c.v);
          }
          break;
        }
      }
    }
    if (dims) for (const e of ents) {
      if (e.t === 'arc') out.push(hyp(e.c!, e.p![1]) - hyp(e.c!, e.p![0])); // both ends on the arc's circle
      if (e.t === 'line' && e.d! > 0) {
        const [a, b] = e.p!;
        out.push((e.dMode === 'h' ? Math.abs(b[0] - a[0]) : e.dMode === 'v' ? Math.abs(b[1] - a[1]) : hyp(a, b)) - e.d!);
      }
      if (e.t === 'circle' && e.dd! > 0) out.push(e.r! - e.dd! / 2);
      if (e.t === 'arc' && e.dr! > 0) out.push(hyp(e.c!, e.p![0]) - e.dr!);
    }
    return out;
  };
}

function jacobian(vars: Var[], res: () => number[], f0: number[]) {
  const J: number[][] = f0.map(() => new Array(vars.length).fill(0));
  vars.forEach((v, j) => {
    const x = v.get(), h = 1e-7 * (1 + Math.abs(x));
    v.set(x + h);
    const f1 = res();
    v.set(x);
    for (let i = 0; i < f0.length; i++) J[i][j] = (f1[i] - f0[i]) / h;
  });
  return J;
}

/** Solve A y = b (A square, small) by Gaussian elimination with partial pivoting. */
function linsolve(A: number[][], b: number[]) {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let i = c + 1; i < n; i++) if (Math.abs(M[i][c]) > Math.abs(M[p][c])) p = i;
    [M[c], M[p]] = [M[p], M[c]];
    const d = M[c][c];
    if (Math.abs(d) < 1e-18) continue;
    for (let i = c + 1; i < n; i++) {
      const f = M[i][c] / d;
      if (f) for (let k = c; k <= n; k++) M[i][k] -= f * M[c][k];
    }
  }
  const y = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let s = M[i][n];
    for (let k = i + 1; k < n; k++) s -= M[i][k] * y[k];
    y[i] = Math.abs(M[i][i]) < 1e-18 ? 0 : s / M[i][i];
  }
  return y;
}

/**
 * Move geometry so the constraints and driving dimensions hold, moving as little as possible
 * (damped Gauss-Newton, minimum-norm steps). `pinned` are keys ("id:p0", "id:c", "id:r") that must not move.
 * Returns true when it converged.
 */
export function solve(ents: SketchEntity[], cons: SketchConstraint[], pinned: Set<string> = new Set(), iterations = 40): boolean {
  for (const e of ents) if (e.t === 'circle' && e.dd! > 0) e.r = e.dd! / 2;
  const vars = variables(ents, pinned);
  const res = residualFn(ents, cons);
  const norm = (f: number[]) => f.reduce((s, v) => s + v * v, 0);
  let f = res();
  for (let it = 0; it < iterations && vars.length && f.length; it++) {
    const err = norm(f);
    if (err < 1e-20) break;
    const J = jacobian(vars, res, f);
    const m = f.length;
    const A: number[][] = Array.from({ length: m }, (_, i) => Array.from({ length: m }, (_, k) => {
      let s = 0;
      for (let j = 0; j < vars.length; j++) s += J[i][j] * J[k][j];
      return s;
    }));
    const tr = A.reduce((s, r, i) => s + r[i], 0) / m;
    for (let i = 0; i < m; i++) A[i][i] += 1e-9 * tr + 1e-14;
    const y = linsolve(A, f);
    const dx = vars.map((_, j) => -J.reduce((s, row, i) => s + row[j] * y[i], 0));
    const x0 = vars.map((v) => v.get());
    let k = 1, accepted = false;
    for (let tries = 0; tries < 8; tries++, k /= 2) {
      vars.forEach((v, j) => v.set(x0[j] + k * dx[j]));
      const f2 = res();
      if (norm(f2) < err) { f = f2; accepted = true; break; }
    }
    if (!accepted) { vars.forEach((v, j) => v.set(x0[j])); break; }
  }
  // make coincident points exactly equal, so profiles chain cleanly in the kernel
  const P = (r: PtRef) => point(ents, r);
  const still = (r: PtRef) => r.e === 'origin' || pinned.has(refKey(r)) || !!ents.find((e) => e.id === r.e)?.fixed;
  for (const c of cons) {
    if (c.t !== 'coincident') continue;
    const a = P(c.a), b = P(c.b);
    if (!a || !b) continue;
    if (still(c.b) && !still(c.a)) { a[0] = b[0]; a[1] = b[1]; } else { b[0] = a[0]; b[1] = a[1]; }
  }
  for (const e of ents) {
    const pts = e.t === 'line' ? e.p! : e.t === 'arc' ? [...e.p!, e.c!] : e.t === 'circle' ? [e.c!] : e.t === 'spline' ? e.pts! : [];
    for (const p of pts) { p[0] = +p[0].toFixed(9); p[1] = +p[1].toFixed(9); }
    if (e.t === 'circle') e.r = Math.abs(+e.r!.toFixed(9));
  }
  const left = res();
  return left.every((v) => Math.abs(v) < 1e-6);
}

/**
 * Sketches from before constraints: turn rectangles into four lines with horizontal/vertical constraints,
 * and make line ends that touch coincident.
 */
export function upgradeSketch(entsIn: SketchEntity[], consIn: SketchConstraint[] | undefined, uid: () => string) {
  const ents: SketchEntity[] = [];
  const cons: SketchConstraint[] = consIn ? [...consIn] : [];
  let changed = false;
  for (const e of entsIn) {
    if (e.t !== 'rect') { ents.push(e); continue; }
    changed = true;
    const [[x1, y1], [x2, y2]] = e.p!;
    const lines = rectLines([x1, y1], [x2, y2], uid, e.construction);
    if (e.dw) lines.ents[0].d = e.dw;
    if (e.dh) lines.ents[1].d = e.dh;
    ents.push(...lines.ents);
    cons.push(...lines.cons);
  }
  if (!consIn) {
    // implicit coincidence by position, as the old sketcher kept it
    const ends: { r: PtRef; p: Vec2 }[] = [];
    for (const e of ents) if (e.t === 'line') e.p!.forEach((p, i) => ends.push({ r: { e: e.id, k: i ? 'p1' : 'p0' }, p }));
    for (let i = 0; i < ends.length; i++)
      for (let j = i + 1; j < ends.length; j++)
        if (ends[i].r.e !== ends[j].r.e && Math.hypot(ends[i].p[0] - ends[j].p[0], ends[i].p[1] - ends[j].p[1]) < 1e-6) {
          const already = coincidentGroup(cons, ends[i].r).some((r) => sameRef(r, ends[j].r));
          if (!already) cons.push({ id: uid(), t: 'coincident', a: ends[i].r, b: ends[j].r });
        }
    changed = changed || cons.length > 0;
  }
  return { ents, cons, changed };
}

/** A rectangle as four lines (bottom, right, top, left) with corner coincidence and H/V constraints. */
export function rectLines(a: Vec2, b: Vec2, uid: () => string, construction?: boolean) {
  const c: Vec2[] = [[a[0], a[1]], [b[0], a[1]], [b[0], b[1]], [a[0], b[1]]];
  const base = construction ? { construction: true } : {};
  const ents: SketchEntity[] = c.map((p, i) => ({ id: uid(), t: 'line', p: [[p[0], p[1]], [c[(i + 1) % 4][0], c[(i + 1) % 4][1]]], ...base }));
  const cons: SketchConstraint[] = [];
  ents.forEach((e, i) => {
    cons.push({ id: uid(), t: 'coincident', a: { e: e.id, k: 'p1' }, b: { e: ents[(i + 1) % 4].id, k: 'p0' } });
    cons.push({ id: uid(), t: i % 2 ? 'v' : 'h', e: e.id });
  });
  return { ents, cons };
}

/**
 * How constrained a sketch is: the null space of the constraint Jacobian over all free variables.
 * `dof` is how many independent ways the sketch can still move, and `free` holds the ids of entities
 * that some of that motion moves. An entity not in `free` is fully defined (Onshape draws it black).
 */
/** A driving dimension stored on an entity (length, diameter, radius), named like a constraint id. */
export const dimItem = (entityId: string) => 'dim:' + entityId;

/** The two points a distance dimension runs between: for a line, the foot of the perpendicular on it. */
export function distanceSpan(ents: SketchEntity[], c: Pick<DistanceDim, 'a' | 'b' | 'e' | 'f'>): [Vec2, Vec2] | null {
  const f = c.f ? ents.find((x) => x.id === c.f) : undefined;
  const a = c.a ? point(ents, c.a) : f?.t === 'line' ? ([(f.p![0][0] + f.p![1][0]) / 2, (f.p![0][1] + f.p![1][1]) / 2] as Vec2) : null;
  if (!a) return null;
  if (c.b) { const b = point(ents, c.b); return b && [a, b]; }
  const e = ents.find((x) => x.id === c.e);
  if (e?.t !== 'line') return null;
  const [p, q] = e.p!, L2 = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2 || 1e-12;
  const t = ((a[0] - p[0]) * (q[0] - p[0]) + (a[1] - p[1]) * (q[1] - p[1])) / L2;
  return [a, [p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])]];
}

/** What a distance dimension measures now, and which way round (its value and sign fields). */
export function measureDistance(ents: SketchEntity[], c: Pick<DistanceDim, 'a' | 'b' | 'e' | 'f' | 'dir'>): { v: number; s: 1 | -1 } | null {
  const span = distanceSpan(ents, c);
  if (!span) return null;
  const [a, b] = span;
  if (c.b) {
    const d = c.dir === 'h' ? b[0] - a[0] : c.dir === 'v' ? b[1] - a[1] : hyp(a, b);
    return { v: +Math.abs(d).toFixed(6), s: d < 0 ? -1 : 1 };
  }
  const [p, q] = ents.find((x) => x.id === c.e)!.p!;
  const side = (q[0] - p[0]) * (a[1] - p[1]) - (q[1] - p[1]) * (a[0] - p[0]);
  return { v: +hyp(a, b).toFixed(6), s: side < 0 ? -1 : 1 };
}

export interface Conflicts {
  /** constraint ids and dimItem() names that are not satisfied: the ones in conflict */
  items: string[];
  /** entities those items act on */
  entities: Set<string>;
  /** items whose removal alone lets the sketch solve, newest first */
  fixes: string[];
}

const SOLVED = 1e-6;

/**
 * Over-defined sketches (Onshape shows these red): constraints and dimensions that cannot all hold.
 * The solver spreads the error over every equation in the fight, so the unsatisfied ones are the conflict;
 * each is then tried removed, newest first, to find the ones whose deletion fixes the sketch.
 */
export function findConflicts(ents: SketchEntity[], cons: SketchConstraint[]): Conflicts {
  const bad = (r: number[]) => r.some((v) => Math.abs(v) > SOLVED);
  const items: string[] = [];
  const entities = new Set<string>();
  for (const c of cons) {
    if (!bad(residualFn(ents, [c], false)())) continue;
    items.push(c.id);
    for (const k of ['e', 'f'] as const) if (k in c) entities.add((c as Record<string, unknown>)[k] as string);
    for (const k of ['a', 'b'] as const) if (k in c) entities.add(((c as Record<string, unknown>)[k] as PtRef).e);
  }
  for (const e of ents) {
    if (!(e.d! > 0 || e.dd! > 0 || e.dr! > 0)) continue;
    if (!bad(residualFn([e], [], true)())) continue;
    items.push(dimItem(e.id));
    entities.add(e.id);
  }
  entities.delete('origin');
  if (!items.length) return { items, entities, fixes: [] };
  // newest first: constraints are appended as they are made; dimensions have no order, try them last
  const order = [...items.filter((i) => !i.startsWith('dim:')).reverse(), ...items.filter((i) => i.startsWith('dim:'))];
  const fixes: string[] = [];
  for (const id of order.slice(0, 12)) {
    const { ents: e2, cons: c2 } = withoutItem(structuredClone(ents), cons, id);
    if (solve(e2, c2)) fixes.push(id);
  }
  return { items, entities, fixes };
}

/** The sketch with one constraint or driving dimension taken away. */
export function withoutItem(ents: SketchEntity[], cons: SketchConstraint[], id: string) {
  if (!id.startsWith('dim:')) return { ents, cons: cons.filter((c) => c.id !== id) };
  const e = ents.find((x) => x.id === id.slice(4));
  if (e) for (const k of ['d', 'dd', 'dr', 'dMode', 'dAt', 'exprs'] as const) delete e[k];
  return { ents, cons };
}

export function analyzeDof(ents: SketchEntity[], cons: SketchConstraint[]): { dof: number; free: Set<string> } {
  const vars = variables(ents);
  const n = vars.length;
  if (!n) return { dof: 0, free: new Set() };
  const res = residualFn(ents, cons);
  const f0 = res();
  const m = f0.length;
  const J = jacobian(vars, res, f0);
  const pivots: number[] = [];
  let row = 0;
  for (let col = 0; col < n && row < m; col++) {
    let best = row;
    for (let i = row + 1; i < m; i++) if (Math.abs(J[i][col]) > Math.abs(J[best][col])) best = i;
    if (Math.abs(J[best][col]) < 1e-6) continue;
    [J[row], J[best]] = [J[best], J[row]];
    const pv = J[row][col];
    for (let k = col; k < n; k++) J[row][k] /= pv;
    for (let i = 0; i < m; i++) {
      if (i === row || Math.abs(J[i][col]) < 1e-14) continue;
      const f = J[i][col];
      for (let k = col; k < n; k++) J[i][k] -= f * J[row][k];
    }
    pivots.push(col);
    row++;
  }
  const isPivot = new Set(pivots);
  const free = new Set<string>();
  for (let fc = 0; fc < n; fc++) {
    if (isPivot.has(fc)) continue;
    free.add(vars[fc].e.id);
    pivots.forEach((pc, i) => { if (Math.abs(J[i][fc]) > 1e-6) free.add(vars[pc].e.id); });
  }
  return { dof: n - pivots.length, free };
}
