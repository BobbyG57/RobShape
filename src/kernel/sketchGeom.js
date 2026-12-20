// Shared 2D sketch geometry: used by the kernel (profiles) and the sketcher (drawing, picking),
// so what you see while sketching is exactly what gets extruded.
// Entities: line {p:[a,b]}, rect {p:[a,b]} (legacy), circle {c,r},
// arc {c, p:[start,end]} counter-clockwise from start to end, spline {pts} through its points.

const TAU = Math.PI * 2;

/** Arc radius and angles; a1 > a0, sweeping counter-clockwise. */
export function arcInfo(e) {
  const [s, t] = e.p, c = e.c;
  const r = Math.hypot(s[0] - c[0], s[1] - c[1]);
  const a0 = Math.atan2(s[1] - c[1], s[0] - c[0]);
  let a1 = Math.atan2(t[1] - c[1], t[0] - c[0]);
  while (a1 <= a0 + 1e-9) a1 += TAU;
  return { r, a0, a1 };
}

export function arcPoint(e, k) {
  const { r, a0, a1 } = arcInfo(e);
  const a = a0 + (a1 - a0) * k;
  return [e.c[0] + r * Math.cos(a), e.c[1] + r * Math.sin(a)];
}

/** Is angle `a` inside the arc's sweep? */
export function inSweep(e, a) {
  const { a0, a1 } = arcInfo(e);
  let x = a;
  while (x < a0) x += TAU;
  while (x > a0 + TAU) x -= TAU;
  return x <= a1 + 1e-9;
}

/** Cubic Bezier segments [p0, c1, c2, p3] of a Catmull-Rom spline through pts (ends extrapolated). */
export function splineBeziers(pts) {
  const n = pts.length;
  if (n < 2) return [];
  const P = (i) => {
    if (i < 0) return [2 * pts[0][0] - pts[1][0], 2 * pts[0][1] - pts[1][1]];
    if (i >= n) return [2 * pts[n - 1][0] - pts[n - 2][0], 2 * pts[n - 1][1] - pts[n - 2][1]];
    return pts[i];
  };
  const out = [];
  for (let i = 0; i < n - 1; i++) {
    const p0 = P(i - 1), p1 = P(i), p2 = P(i + 1), p3 = P(i + 2);
    out.push([
      p1,
      [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6],
      [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6],
      p2,
    ]);
  }
  return out;
}

function bez(b, t) {
  const u = 1 - t;
  return [
    u * u * u * b[0][0] + 3 * u * u * t * b[1][0] + 3 * u * t * t * b[2][0] + t * t * t * b[3][0],
    u * u * u * b[0][1] + 3 * u * u * t * b[1][1] + 3 * u * t * t * b[2][1] + t * t * t * b[3][1],
  ];
}

/** Polyline through an entity, for drawing, picking and nesting tests. */
export function sampleEntity(e, density = 1) {
  if (e.t === 'line') return [e.p[0], e.p[1]];
  if (e.t === 'rect') {
    const [[a, b], [c, d]] = e.p;
    return [[a, b], [c, b], [c, d], [a, d], [a, b]];
  }
  if (e.t === 'circle') {
    const n = Math.round(96 * density);
    return Array.from({ length: n + 1 }, (_, i) => {
      const t = (i / n) * TAU;
      return [e.c[0] + e.r * Math.cos(t), e.c[1] + e.r * Math.sin(t)];
    });
  }
  if (e.t === 'arc') {
    const { a1, a0 } = arcInfo(e);
    const n = Math.max(4, Math.round(((a1 - a0) / TAU) * 96 * density));
    return Array.from({ length: n + 1 }, (_, i) => arcPoint(e, i / n));
  }
  if (e.t === 'spline') {
    const out = [];
    const segs = splineBeziers(e.pts);
    const k = Math.max(4, Math.round(16 * density));
    segs.forEach((b, j) => {
      for (let i = j ? 1 : 0; i <= k; i++) out.push(bez(b, i / k));
    });
    return out;
  }
  return [];
}

/** End points of an open curve (line, arc, spline), or null for closed ones. */
export function entityEnds(e) {
  if (e.t === 'line' || e.t === 'arc') return [e.p[0], e.p[1]];
  if (e.t === 'spline' && e.pts.length >= 2) return [e.pts[0], e.pts[e.pts.length - 1]];
  return null;
}
