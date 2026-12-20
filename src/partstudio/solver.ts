// A small 2D constraint solver for sketches: Gauss-Seidel projection over point coordinates.
// Each constraint is nudged back to true in turn, with pinned points (the origin, the point being dragged)
// held still, until nothing moves. Good for the constraints RobShape infers today
// (coincident, horizontal, vertical, midpoint, point on curve) plus line length and circle diameter.
import type { PtRef, SketchConstraint, SketchEntity, Vec2 } from '../model/document';

export const ORIGIN: PtRef = { e: 'origin', k: 'c' };
export const refKey = (r: PtRef) => r.e + ':' + r.k;
export const sameRef = (a: PtRef, b: PtRef) => a.e === b.e && a.k === b.k;

/** The live coordinate array a reference points at (edited in place), or null if it is gone. */
export function point(ents: SketchEntity[], r: PtRef, origin: Vec2 = [0, 0]): Vec2 | null {
  if (r.e === 'origin') return origin;
  const e = ents.find((x) => x.id === r.e);
  if (!e) return null;
  if (e.t === 'line') return r.k === 'p0' ? e.p![0] : r.k === 'p1' ? e.p![1] : null;
  if (e.t === 'circle') return r.k === 'c' ? e.c! : null;
  return null;
}

/** Drop constraints whose entities no longer exist. */
export function pruneConstraints(ents: SketchEntity[], cons: SketchConstraint[]) {
  const ids = new Set(['origin', ...ents.map((e) => e.id)]);
  const has = (r: PtRef) => ids.has(r.e) && !!point(ents, r);
  return cons.filter((c) => {
    if (c.t === 'h' || c.t === 'v') return ents.some((e) => e.id === c.e && e.t === 'line');
    if (c.t === 'coincident') return has(c.a) && has(c.b);
    return has((c as { a: PtRef }).a) && ids.has(c.e);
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

/**
 * Move geometry so the constraints and driving dimensions hold. `pinned` are ref keys that must not move.
 * Returns true when it converged.
 */
export function solve(ents: SketchEntity[], cons: SketchConstraint[], pinned: Set<string> = new Set(), iterations = 400): boolean {
  const origin: Vec2 = [0, 0];
  const byId = new Map(ents.map((e) => [e.id, e]));
  const w = (r: PtRef) => (r.e === 'origin' || pinned.has(refKey(r)) ? 0 : 1);
  const P = (r: PtRef) => point(ents, r, origin);
  const lineRefs = (id: string): [PtRef, PtRef] => [{ e: id, k: 'p0' }, { e: id, k: 'p1' }];
  for (const e of ents) if (e.t === 'circle' && e.dd! > 0) e.r = e.dd! / 2;

  let moved = 0;
  const shift = (p: Vec2, dx: number, dy: number) => {
    p[0] += dx;
    p[1] += dy;
    moved = Math.max(moved, Math.abs(dx), Math.abs(dy));
  };
  for (let it = 0; it < iterations; it++) {
    moved = 0;
    for (const c of cons) {
      if (c.t === 'coincident') {
        const a = P(c.a), b = P(c.b);
        if (!a || !b) continue;
        const wa = w(c.a), wb = w(c.b), s = wa + wb;
        if (!s) continue;
        const dx = b[0] - a[0], dy = b[1] - a[1];
        shift(a, (dx * wa) / s, (dy * wa) / s);
        shift(b, (-dx * wb) / s, (-dy * wb) / s);
      } else if (c.t === 'h' || c.t === 'v') {
        const [ra, rb] = lineRefs(c.e);
        const a = P(ra), b = P(rb);
        if (!a || !b) continue;
        const wa = w(ra), wb = w(rb), s = wa + wb;
        if (!s) continue;
        const i = c.t === 'h' ? 1 : 0, d = b[i] - a[i];
        const da = (d * wa) / s, db = (-d * wb) / s;
        if (i) { shift(a, 0, da); shift(b, 0, db); } else { shift(a, da, 0); shift(b, db, 0); }
      } else if (c.t === 'midpoint') {
        const [ra, rb] = lineRefs(c.e);
        const p = P(c.a), a = P(ra), b = P(rb);
        if (!p || !a || !b) continue;
        const wp = w(c.a), wa = w(ra), wb = w(rb), s = wp + (wa + wb) / 4;
        if (!s) continue;
        const gx = p[0] - (a[0] + b[0]) / 2, gy = p[1] - (a[1] + b[1]) / 2;
        const lx = gx / s, ly = gy / s;
        shift(p, -wp * lx, -wp * ly);
        shift(a, (wa * lx) / 2, (wa * ly) / 2);
        shift(b, (wb * lx) / 2, (wb * ly) / 2);
      } else if (c.t === 'onCurve') {
        const p = P(c.a), e = byId.get(c.e);
        if (!p || !e) continue;
        const wp = w(c.a);
        if (e.t === 'line') {
          const [ra, rb] = lineRefs(e.id);
          const a = e.p![0], b = e.p![1];
          const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy);
          if (L < 1e-9) continue;
          const nx = -dy / L, ny = dx / L, g = (p[0] - a[0]) * nx + (p[1] - a[1]) * ny; // signed distance
          const wa = w(ra), wb = w(rb), s = wp + (wa + wb) / 2;
          if (!s) continue;
          const l = g / s;
          shift(p, -wp * l * nx, -wp * l * ny);
          shift(a, (wa * l * nx) / 2, (wa * l * ny) / 2);
          shift(b, (wb * l * nx) / 2, (wb * l * ny) / 2);
        } else if (e.t === 'circle') {
          const rc: PtRef = { e: e.id, k: 'c' }, cc = e.c!;
          const dx = p[0] - cc[0], dy = p[1] - cc[1], d = Math.hypot(dx, dy);
          if (d < 1e-9) continue;
          const g = d - e.r!, ux = dx / d, uy = dy / d;
          const wc = w(rc), wr = e.dd! > 0 || pinned.has(e.id + ':r') ? 0 : 1, s = wp + wc + wr;
          if (!s) continue;
          const l = g / s;
          shift(p, -wp * l * ux, -wp * l * uy);
          shift(cc, wc * l * ux, wc * l * uy);
          if (wr) { e.r! += wr * l; moved = Math.max(moved, Math.abs(l)); }
        }
      }
    }
    // driving line dimensions: true length, or horizontal / vertical extent
    for (const e of ents) {
      if (e.t !== 'line' || !(e.d! > 0)) continue;
      const [ra, rb] = lineRefs(e.id);
      const a = e.p![0], b = e.p![1];
      const wa = w(ra), wb = w(rb), s = wa + wb;
      if (!s) continue;
      const dx = b[0] - a[0], dy = b[1] - a[1];
      if (e.dMode === 'h' || e.dMode === 'v') {
        const i = e.dMode === 'h' ? 0 : 1, cur = i ? dy : dx;
        const g = cur - (cur < 0 ? -1 : 1) * e.d!;
        const da = (g * wa) / s, db = (-g * wb) / s;
        if (i) { shift(a, 0, da); shift(b, 0, db); } else { shift(a, da, 0); shift(b, db, 0); }
        continue;
      }
      const L = Math.hypot(dx, dy) || 1e-9;
      const g = L - e.d!, ux = dx / L, uy = dy / L;
      shift(a, (ux * g * wa) / s, (uy * g * wa) / s);
      shift(b, (-ux * g * wb) / s, (-uy * g * wb) / s);
    }
    if (moved < 1e-10) break;
  }
  // make coincident points exactly equal, so profiles chain cleanly in the kernel
  for (const c of cons) {
    if (c.t !== 'coincident') continue;
    const a = P(c.a), b = P(c.b);
    if (!a || !b) continue;
    if (w(c.b) === 0 && w(c.a) !== 0) { a[0] = b[0]; a[1] = b[1]; } else { b[0] = a[0]; b[1] = a[1]; }
  }
  for (const e of ents) {
    for (const p of e.t === 'line' ? e.p! : e.t === 'circle' ? [e.c!] : []) {
      p[0] = +p[0].toFixed(9);
      p[1] = +p[1].toFixed(9);
    }
    if (e.t === 'circle') e.r = Math.abs(+e.r!.toFixed(9));
  }
  return moved < 1e-6;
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
