// How far apart two face or edge signatures are (see refs.js for what a signature holds).
// Plain math with no geometry kernel, so the app's main thread can use it too (src/assembly/mateRefs.ts).
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

export const logRatio = (a, b) => (a > 1e-9 && b > 1e-9 ? Math.abs(Math.log(a / b)) : a === b ? 0 : 1);

/** 0 = identical, Infinity = different kinds. `diag` is the diagonal of the part's box (mm). */
export function score(s0, s, diag) {
  if (!s || s.k !== s0.k) return Infinity;
  // where it sits: in mm (scaled by the part's size) and relative to the part's box. Growing the part
  // moves its edges in mm but not relative to the box, and the other way round, so the closer of the
  // two counts fully and the other by half: an edge that moved both ways scores worse.
  const da = dist(s.p, s0.p) / diag, dm = dist(s.m, s0.m);
  let v = (Math.min(da, dm) + 0.5 * Math.max(da, dm)) * 2;
  if (s0.d && s.d) v += (1 - Math.abs(dot(s.d, s0.d))) * 5;
  if (s0.n && s.n) {
    if (Array.isArray(s0.n[0])) {
      // edge: the faces meeting there
      const unmatched = s0.n.filter((a) => !s.n.some((b) => dot(a, b) > 0.99)).length;
      v += unmatched * 0.5 + (s0.n.length !== s.n.length ? 0.25 : 0);
    } else v += (1 - dot(s.n, s0.n)) * 2;
  }
  if (s0.r !== undefined && s.r !== undefined) v += logRatio(s.r, s0.r) * 0.5;
  if (s0.l !== undefined && s.l !== undefined) v += logRatio(s.l, s0.l) * 0.1;
  if (s0.a !== undefined && s.a !== undefined) v += logRatio(s.a, s0.a) * 0.1;
  return v;
}
