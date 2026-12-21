// Stable face and edge references.
//
// Features point at a part's faces and edges as {b: part id, f: face index} / {b, e: edge index}. OpenCascade
// numbers faces and edges afresh on every rebuild, so an index alone can land on a different face once an
// earlier feature changes. Each reference therefore also carries a signature `s` of what it pointed at:
// its kind (plane, cylinder, line, circle...), where it sits (in mm and relative to the part's box), its
// direction or normal, its size, and for edges the normals of the two faces that meet there.
//
// Before a feature replays, resolveRefs() finds every reference in it and matches the signature against the
// part as it is now: the same index when it still fits, otherwise the best-fitting face or edge, provided it
// clearly beats the runner-up. A reference with no good match is lost: the feature fails with "Missing item"
// instead of quietly using the wrong edge. References picked before this existed have no signature; they keep
// their index and get one, so they are protected from then on. The resolved feature (new indices and
// signatures) goes back to the editor in status[id].fixed, which writes it into the document.
//
// Framework-free; runs in the worker and in Node.
import * as R from 'replicad';

const sub = (a, b) => a.map((v, i) => v - b[i]);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const unit = (a) => { const l = len(a); return l < 1e-12 ? null : a.map((v) => v / l); };
const vec = (p) => [p.x, p.y, p.z];
const r6 = (a) => a.map((v) => +v.toFixed(6) + 0);
/** a direction with no sign (a line runs both ways): flip so the largest component is positive */
const unsigned = (d) => { const i = [0, 1, 2].reduce((m, k) => (Math.abs(d[k]) > Math.abs(d[m]) ? k : m), 0); return d[i] < 0 ? d.map((v) => -v) : d; };

/**
 * Accept a match when its score is below ACCEPT and beats the runner-up by MARGIN. Round items (holes,
 * bosses, circular edges) of an unchanged radius may move further when nothing else comes close.
 */
const ACCEPT = 0.4;
const MARGIN = 0.04;
const ACCEPT_ROUND = 1.0;
const MARGIN_ROUND = 0.5;
/** Below this the old index is taken as the same item without searching. */
const SAME = 0.01;

// ---- per-shape data, cached while the shape lives ----
const cache = new WeakMap();
function info(shape) {
  let c = cache.get(shape);
  if (!c) {
    const [lo, hi] = shape.boundingBox.bounds;
    const size = sub(hi, lo);
    const diag = len(size) || 1;
    c = { lo, size: size.map((s) => Math.max(s, diag * 0.01)), diag, edges: null, faces: null, edgeFaces: null, esig: [], fsig: [] };
    cache.set(shape, c);
  }
  return c;
}
const rel = (c, p) => p.map((v, i) => (v - c.lo[i]) / c.size[i]);

function edgeFaces(shape, c) {
  if (c.edgeFaces) return c.edgeFaces;
  c.edges ??= shape.edges;
  c.faces ??= shape.faces;
  const byHash = new Map();
  c.edges.forEach((e, i) => {
    const h = e.hashCode;
    if (!byHash.has(h)) byHash.set(h, []);
    byHash.get(h).push(i);
  });
  c.edgeFaces = c.edges.map(() => []);
  for (const f of c.faces) {
    for (const fe of f.edges) {
      const i = (byHash.get(fe.hashCode) || []).find((k) => c.edges[k].isSame(fe));
      if (i !== undefined && !c.edgeFaces[i].includes(f)) c.edgeFaces[i].push(f);
    }
  }
  return c.edgeFaces;
}

function circle3(a, b, d) {
  const ab = sub(b, a), ad = sub(d, a), n = cross(ab, ad), n2 = dot(n, n);
  if (n2 < 1e-12) return null;
  const t = cross(n, ab).map((v, i) => v * dot(ad, ad) + cross(ad, n)[i] * dot(ab, ab));
  const off = t.map((v) => v / (2 * n2));
  return { c: a.map((v, i) => v + off[i]), r: len(off), n: unit(n) };
}

/** Signature of edge i of a shape. */
export function edgeSig(shape, i) {
  const c = info(shape);
  if (c.esig[i]) return c.esig[i];
  c.edges ??= shape.edges;
  const e = c.edges[i];
  if (!e) return null;
  const p = vec(e.pointAt(0.5));
  const s = { k: e.geomType, p: r6(p), m: r6(rel(c, p)), l: +e.length.toFixed(6) };
  if (s.k === 'LINE') {
    const d = unit(sub(vec(e.endPoint), vec(e.startPoint)));
    if (d) s.d = r6(unsigned(d));
  } else if (s.k === 'CIRCLE') {
    const cc = circle3(vec(e.pointAt(0)), vec(e.pointAt(0.33)), vec(e.pointAt(0.66)));
    if (cc) { s.r = +cc.r.toFixed(6); s.d = r6(unsigned(cc.n)); }
  }
  const ns = [];
  for (const f of edgeFaces(shape, c)[i]) {
    try {
      const n = unit(vec(f.normalAt(e.pointAt(0.5))));
      if (n) ns.push(r6(n));
    } catch { /* degenerate face */ }
  }
  s.n = ns.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  return (c.esig[i] = s);
}

/** Signature of face i of a shape. */
export function faceSig(shape, i) {
  const c = info(shape);
  if (c.fsig[i]) return c.fsig[i];
  c.faces ??= shape.faces;
  const f = c.faces[i];
  if (!f) return null;
  const p = vec(f.center);
  const s = { k: f.geomType, p: r6(p), m: r6(rel(c, p)) };
  try { s.a = +R.measureArea(f).toFixed(6); } catch { /* no area */ }
  try {
    const n = unit(vec(f.normalAt(f.center)));
    if (n && s.k === 'PLANE') s.n = r6(n);
  } catch { /* no normal */ }
  if (s.k === 'CYLINDRE' || s.k === 'CONE') {
    // the axis from three points on one circular edge
    const ce = f.edges.find((x) => x.geomType === 'CIRCLE');
    if (ce) {
      const cc = circle3(vec(ce.pointAt(0)), vec(ce.pointAt(0.33)), vec(ce.pointAt(0.66)));
      if (cc) { s.d = r6(unsigned(cc.n)); if (s.k === 'CYLINDRE') s.r = +cc.r.toFixed(6); }
    }
  }
  return (c.fsig[i] = s);
}

const logRatio = (a, b) => (a > 1e-9 && b > 1e-9 ? Math.abs(Math.log(a / b)) : a === b ? 0 : 1);

/** How far apart two signatures are: 0 = identical, Infinity = different kinds. */
function score(s0, s, c) {
  if (!s || s.k !== s0.k) return Infinity;
  // where it sits: in mm (scaled by the part's size) and relative to the part's box. Growing the part
  // moves its edges in mm but not relative to the box, and the other way round, so the closer of the
  // two counts fully and the other by half: an edge that moved both ways scores worse.
  const da = len(sub(s.p, s0.p)) / c.diag, dm = len(sub(s.m, s0.m));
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

/** Find the face or edge a reference means on the shape as it is now: {i, s} or null when lost. */
function match(shape, kind, i0, s0) {
  const sig = kind === 'e' ? edgeSig : faceSig;
  const c = info(shape);
  const count = kind === 'e' ? (c.edges ??= shape.edges).length : (c.faces ??= shape.faces).length;
  if (!s0) return i0 >= 0 && i0 < count ? { i: i0, s: sig(shape, i0) } : null; // legacy: adopt the index
  if (i0 >= 0 && i0 < count && score(s0, sig(shape, i0), c) < SAME) return { i: i0, s: s0 };
  let best = -1, bs = Infinity, second = Infinity;
  for (let k = 0; k < count; k++) {
    const v = score(s0, sig(shape, k), c);
    if (v < bs) { second = bs; bs = v; best = k; } else if (v < second) second = v;
  }
  if (best < 0) return null;
  const ok = (bs <= ACCEPT && second - bs >= MARGIN) || (s0.r !== undefined && bs <= ACCEPT_ROUND && second - bs >= MARGIN_ROUND);
  if (!ok) return null;
  return { i: best, s: sig(shape, best) };
}

const isRef = (o) => o && typeof o === 'object' && !Array.isArray(o) && typeof o.b === 'string' && (typeof o.e === 'number' || typeof o.f === 'number');

/**
 * Resolve every face and edge reference in a feature against the parts as they are now.
 * Returns {feature, changed, lost}: a copy with updated indices and signatures, whether anything
 * changed, and how many references found nothing. Converted (U) sketch edges are allowed to be lost
 * (the sketch keeps their last shape); they are left as they were.
 */
export function resolveRefs(feature, bodies) {
  let changed = false, lost = 0;
  const walk = (o, soft) => {
    if (Array.isArray(o)) return o.map((x) => walk(x, soft));
    if (!o || typeof o !== 'object') return o;
    if (isRef(o)) {
      const body = bodies.find((b) => b.id === o.b);
      const kind = typeof o.e === 'number' ? 'e' : 'f';
      const m = body ? match(body.shape, kind, o[kind], o.s) : null;
      if (!m) {
        if (!soft) lost++;
        return o;
      }
      if (m.i === o[kind] && m.s === o.s) return o;
      changed = true;
      return { ...o, [kind]: m.i, s: m.s };
    }
    const out = {};
    for (const [k, v] of Object.entries(o)) out[k] = walk(v, soft || k === 'ents');
    return out;
  };
  const f = walk(feature, false);
  return { feature: changed ? f : feature, changed, lost };
}

/** A fresh signature for a reference picked in the UI (so it is protected from its first rebuild). */
export function signRef(bodies, ref) {
  const body = bodies.find((b) => b.id === ref.b);
  if (!body) return ref;
  const s = typeof ref.e === 'number' ? edgeSig(body.shape, ref.e) : faceSig(body.shape, ref.f);
  return s ? { ...ref, s } : ref;
}
