// RobShape modeling kernel: replays a Part Studio's feature history with Replicad (OpenCascade),
// meshes parts for the viewport, and imports STEP files.
// Framework-free. Runs inside worker.js, or directly in Node for tests (see scripts/kernel-test.mjs).
import * as R from 'replicad';
import { PLANES } from './planes.js';
import { arcPoint, entityEnds, fitEdge, sampleEntity, splineBeziers } from './sketchGeom.js';
import { stepStructure } from './stepStructure.js';
import { resolveRefs } from './refs.js';

export { PLANES };

const EPS = 1e-6;
const key = (p) => `${Math.round(p[0] / EPS)},${Math.round(p[1] / EPS)}`;

// ---------- 2D profiles from sketch entities ----------
// Construction entities (toggled with Q in the sketcher) never make profiles.
// Closed entities (circle, legacy rect) are profiles on their own; open curves (line, arc, spline)
// are chained end to end into closed loops.
export function sketchProfiles(sk) {
  const ents = sk.ents.filter((e) => !e.construction);
  const profiles = [];
  for (const e of ents) {
    if (e.t === 'rect') {
      const [[x1, y1], [x2, y2]] = e.p;
      if (Math.abs(x2 - x1) < EPS || Math.abs(y2 - y1) < EPS) continue;
      profiles.push({ kind: 'rect', x1: Math.min(x1, x2), y1: Math.min(y1, y2), x2: Math.max(x1, x2), y2: Math.max(y1, y2) });
    } else if (e.t === 'circle' && e.r > EPS) {
      profiles.push({ kind: 'circle', c: e.c, r: e.r });
    }
  }
  const edges = ents.filter((e) => entityEnds(e));
  const adj = new Map();
  edges.forEach((l, i) => {
    for (const p of entityEnds(l)) {
      const k = key(p);
      if (!adj.has(k)) adj.set(k, []);
      adj.get(k).push(i);
    }
  });
  const used = new Set();
  for (let i = 0; i < edges.length; i++) {
    if (used.has(i)) continue;
    const [s0, s1] = entityEnds(edges[i]);
    const startKey = key(s0);
    const chain = [{ e: edges[i], rev: false }];
    const ids = [i];
    let cur = i, at = s1, ok = key(s1) === startKey;
    for (let guard = 0; !ok && guard < edges.length + 1; guard++) {
      const k = key(at);
      const nexts = (adj.get(k) || []).filter((j) => j !== cur && !ids.includes(j));
      if (nexts.length !== 1) break;
      cur = nexts[0];
      ids.push(cur);
      const [a, b] = entityEnds(edges[cur]);
      const rev = key(a) !== k;
      chain.push({ e: edges[cur], rev });
      at = rev ? a : b;
      if (key(at) === startKey) ok = true;
    }
    if (ok && (chain.length >= 2 || chain[0].e.t === 'spline')) {
      ids.forEach((j) => used.add(j));
      profiles.push({ kind: 'chain', start: s0, chain });
    }
  }
  return profiles;
}

function chainPoints(pr) {
  const out = [];
  for (const { e, rev } of pr.chain) {
    const pts = sampleEntity(e, 0.5);
    if (rev) pts.reverse();
    out.push(...pts.slice(0, -1));
  }
  return out;
}

function polyOf(pr) {
  if (pr.kind === 'rect') return [[pr.x1, pr.y1], [pr.x2, pr.y1], [pr.x2, pr.y2], [pr.x1, pr.y2]];
  if (pr.kind === 'circle') return Array.from({ length: 72 }, (_, i) => {
    const a = (i / 72) * Math.PI * 2;
    return [pr.c[0] + pr.r * Math.cos(a), pr.c[1] + pr.r * Math.sin(a)];
  });
  return chainPoints(pr);
}
const area = (P) => Math.abs(P.reduce((s, p, i) => { const q = P[(i + 1) % P.length]; return s + p[0] * q[1] - q[0] * p[1]; }, 0) / 2);
function inside(pt, P) {
  let c = false;
  for (let i = 0, j = P.length - 1; i < P.length; j = i++) {
    const [xi, yi] = P[i], [xj, yj] = P[j];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

function drawingOf(pr) {
  if (pr.kind === 'rect') return R.drawRectangle(pr.x2 - pr.x1, pr.y2 - pr.y1).translate([(pr.x1 + pr.x2) / 2, (pr.y1 + pr.y2) / 2]);
  if (pr.kind === 'circle') return R.drawCircle(pr.r).translate(pr.c);
  return penChain(pr, true);
}

// Draws a chain of lines / arcs / splines; closed chains skip the last line (close() draws it).
function penChain(pr, closed) {
  let d = R.draw(pr.start);
  pr.chain.forEach(({ e, rev }, i) => {
    const [a, b] = entityEnds(e);
    const end = rev ? a : b;
    const last = i === pr.chain.length - 1;
    if (e.t === 'line') { if (!last || !closed) d = d.lineTo(end); }
    else if (e.t === 'arc') d = d.threePointsArcTo(end, arcPoint(e, 0.5));
    else if (e.t === 'spline') {
      let segs = splineBeziers(e.pts);
      if (rev) segs = segs.reverse().map(([p0, c1, c2, p3]) => [p3, c2, c1, p0]);
      for (const [, c1, c2, p3] of segs) d = d.cubicBezierCurveTo(p3, c1, c2);
    }
  });
  return closed ? d.close() : d.done();
}

// Combine profiles with even/odd nesting: an outline inside another is a hole, an island inside a hole is solid again.
export function sketchDrawing(sk) {
  const profs = sketchProfiles(sk);
  if (!profs.length) throw new Error('Sketch has no closed profile');
  const polys = profs.map(polyOf);
  const areas = polys.map(area);
  const depth = profs.map((_, i) => polys.reduce((n, P, j) => n + (j !== i && areas[j] > areas[i] && inside(edgeMid(polys[i]), P) ? 1 : 0), 0));
  const order = profs.map((_, i) => i).sort((a, b) => depth[a] - depth[b]);
  let acc = null;
  for (const i of order) {
    const d = drawingOf(profs[i]);
    if (depth[i] % 2 === 0) acc = acc ? acc.fuse(d) : d;
    else if (acc) acc = acc.cut(d);
  }
  return acc;
}
function edgeMid(P) { // a point on the boundary: robust enough for nesting tests
  const [a, b] = [P[0], P[1]];
  return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
}

const add3 = (a, b) => a.map((v, i) => v + b[i]);
const mul3 = (a, s) => a.map((v) => v * s);

/**
 * Where a sketch lives, as a frame {o, x, y, n} in world space (mm).
 * Priority: a planar face of a part, then a Plane feature, then a default plane with an offset.
 * On a face the frame origin is the world origin projected onto the face, and the sketch x axis
 * stays horizontal (or world X on faces that face up or down), so sketches read upright.
 */
export function sketchPlane(sk, byId, bodies = []) {
  if (sk.face) {
    const body = bodies.find((b) => b.id === sk.face.b);
    if (!body) throw new Error('Sketch face is missing (part changed)');
    const face = body.shape.faces[sk.face.f];
    if (!face) throw new Error('Sketch face is missing (part changed)');
    if (face.geomType !== 'PLANE') throw new Error('Sketch face is not flat');
    return faceFrame(face);
  }
  let plane = sk.plane, offset = Number(sk.offset) || 0;
  if (sk.planeRef) {
    const pf = byId[sk.planeRef];
    if (!pf || pf.type !== 'plane') throw new Error('Sketch plane is missing');
    plane = pf.base;
    offset = Number(pf.offset) || 0;
  }
  const pl = PLANES[plane];
  if (!pl) throw new Error('Pick a sketch plane');
  return { o: mul3(pl.n, offset), x: [...pl.x], y: [...pl.y], n: [...pl.n] };
}

export function faceFrame(face) {
  const c = face.center, nv = face.normalAt(c);
  const n = norm([nv.x, nv.y, nv.z]);
  const x = Math.abs(n[2]) > 0.999 ? [1, 0, 0] : norm(cross([0, 0, 1], n));
  const y = cross(n, x);
  const o = mul3(n, dot([c.x, c.y, c.z], n));
  const r = (v) => v.map((a) => +a.toFixed(9) + 0);
  return { o: r(o), x: r(x), y: r(y), n: r(n) };
}

/**
 * Current geometry of a sketch's linked (Use / convert) entities: id -> {t, p | c, r | pts},
 * or null for one whose model edge no longer exists. Undefined when the sketch has none.
 */
export function projectLinked(sk, frame, bodies) {
  const linked = sk.ents.filter((e) => e.src);
  if (!linked.length) return undefined;
  const out = {};
  for (const e of linked) {
    const edge = bodies.find((b) => b.id === e.src.b)?.shape.edges[e.src.e];
    if (!edge) { out[e.id] = null; continue; }
    const lines = edge.meshEdges({ tolerance: 0.01, angularTolerance: 0.1 }).lines;
    const pts = [];
    for (let i = 0; i < lines.length; i += 6) {
      for (const k of i === 0 ? [0, 3] : [3]) {
        const w = [lines[i + k] - frame.o[0], lines[i + k + 1] - frame.o[1], lines[i + k + 2] - frame.o[2]];
        pts.push([+dot(w, frame.x).toFixed(9), +dot(w, frame.y).toFixed(9)]);
      }
    }
    out[e.id] = fitEdge(pts);
  }
  return out;
}

const toPlane = (fr) => new R.Plane(fr.o, fr.x, fr.n);

// ---------- feature replay ----------
/**
 * Replays features into solids.
 * resume: {at, store}: while one feature is edited over and over, `store` keeps the model just before it (index
 *   `at`), so only that feature and the ones after it are replayed. The store is filled and checked here; the
 *   caller only holds on to it.
 * quick: for a size being dragged: a feature that fails says so without the slow search for the cause.
 */
export function rebuild(features, { upTo = features.length, imports = new Map(), resume, quick = false } = {}) {
  const byId = Object.fromEntries(features.map((f) => [f.id, f]));
  const kept = resume && resume.at > 0 && resume.at < upTo ? storedModel(resume, features) : null;
  const bodies = kept ? kept.bodies : []; // {id, name, shape}
  const status = kept ? kept.status : {};
  const frames = kept ? kept.frames : {}; // sketch id -> frame, resolved when the sketch replays
  const curves = kept ? kept.curves : []; // {id, name, wire}: helixes (shown in the view, usable as sweep paths)
  const fixed = kept ? kept.fixed : new Map(); // feature id -> the feature with its face/edge references updated (refs.js)
  if (kept) Object.assign(byId, kept.replaced);
  for (let fi = kept ? resume.at : 0; fi < Math.min(upTo, features.length); fi++) {
    if (!kept && resume && fi === resume.at && fi > 0) storeModel(resume, features, { bodies, status, frames, curves, fixed, byId });
    let f = features[fi];
    if (f.suppressed) { status[f.id] = { ok: true, suppressed: true }; continue; }
    const before = bodies.map((b) => [b, b.shape]);
    const lenient = new Map();
    let warning = null;
    try {
      // faces and edges are found again by what they look like, not only by number (see refs.js)
      const rr = resolveRefs(f, bodies);
      if (rr.lost) {
        status[f.id] = { ok: false, missing: rr.lost, error: `Missing item: ${rr.lost === 1 ? 'a picked face or edge no longer exists' : `${rr.lost} picked faces or edges no longer exist`} after an earlier change. Edit the feature and pick ${rr.lost === 1 ? 'it' : 'them'} again.` };
        continue;
      }
      if (rr.changed) {
        f = rr.feature;
        byId[f.id] = f;
        fixed.set(f.id, f);
      }
      if (f.type === 'sketch') {
        const frame = sketchPlane(f, byId, bodies);
        frames[f.id] = frame;
        // converted (U) edges follow the model: re-project them and build from the fresh geometry
        const projected = projectLinked(f, frame, bodies);
        let sk = f;
        if (projected) {
          sk = { ...f, ents: f.ents.map((e) => (projected[e.id] ? { id: e.id, ...projected[e.id], fixed: true, src: e.src, ...(e.construction ? { construction: true } : {}) } : e)) };
          byId[f.id] = sk;
        }
        sketchProfiles(sk);
        const lost = f.ents.filter((e) => e.src && projected?.[e.id] === null).map((e) => e.id);
        status[f.id] = { ok: true, frame, ...(projected ? { projected } : {}), ...(lost.length ? { warning: 'A converted edge is missing from the model; it keeps its last shape.' } : {}) };
        continue;
      }
      if (f.type === 'import') {
        bodies.push(...importBodies(f, imports.get(f.file)));
        status[f.id] = { ok: true };
        continue;
      }
      if (f.type === 'plane') {
        if (!PLANES[f.base]) throw new Error('Pick a base plane');
        status[f.id] = { ok: true };
        continue;
      }
      if (f.type === 'helix') {
        curves.push({ id: f.id, name: f.name, wire: helixWire(f, byId, frames, bodies) });
        status[f.id] = { ok: true };
        continue;
      }
      if (f.type === 'sweep') {
        const sk = usableSketch(f.sketch, byId, status, frames, 'Pick a profile sketch');
        const path = sweepPath(f.path, byId, status, frames, curves);
        const profile = sketchDrawing(sk).sketchOnPlane(toPlane(frames[sk.id]));
        const faces = profile.faces().faces;
        let tool = null;
        const along = (w) => R.genericSweep(w, path.wire, { frenet: path.helix, transitionMode: 'round' });
        for (const face of faces) {
          const holes = face.clone().innerWires(); // both calls free the face they are called on
          let solid = along(face.outerWire());
          for (const hole of holes) solid = solid.cut(along(hole));
          tool = tool ? tool.fuse(solid) : solid;
        }
        if (!tool) throw new Error('Profile sketch has no region');
        applyOp(bodies, tool, f);
        checkValid(bodies, before);
        status[f.id] = { ok: true };
        continue;
      }
      if (f.type === 'extrude' || f.type === 'revolve') {
        const sk = byId[f.sketch];
        if (!sk || sk.type !== 'sketch') throw new Error('Pick a sketch');
        if (status[sk.id] && status[sk.id].suppressed) throw new Error('Sketch is suppressed');
        const pl = frames[sk.id];
        if (!pl) throw new Error('Sketch did not build');
        const onPlane = () => sketchDrawing(sk).sketchOnPlane(toPlane(pl));
        let tool;
        if (f.type === 'extrude') {
          const depth = Number(f.depth) || 0;
          if (Math.abs(depth) < EPS) throw new Error('Depth must not be zero');
          const s = f.symmetric ? depth : f.flip ? -depth : depth;
          tool = onPlane().extrude(s);
          if (f.symmetric) tool = tool.translate(mul3(pl.n, -depth / 2));
        } else {
          let origin = [...pl.o], dir;
          const toW = (p) => add3(origin, add3(mul3(pl.x, p[0]), mul3(pl.y, p[1])));
          if (f.axis === 'x') dir = pl.x;
          else if (f.axis === 'y') dir = pl.y;
          else {
            const ln = sk.ents.find((e) => e.id === f.axis);
            if (!ln) throw new Error('Pick an axis');
            const a = toW(ln.p[0]), b = toW(ln.p[1]);
            dir = b.map((v, i) => v - a[i]);
            origin = a;
          }
          tool = onPlane().revolve(dir, { origin, angle: Number(f.angle) || 360 });
        }
        applyOp(bodies, tool, f);
      } else if (f.type === 'fillet' || f.type === 'chamfer') {
        const r = Number(f.radius);
        if (!(r > 0)) throw new Error('Size must be above zero');
        if (!f.edges.length) throw new Error('Select edges');
        for (const [bid, idxs] of groupRefs(f.edges, 'e')) {
          const body = bodyOf(bodies, bid);
          const all = body.shape.edges;
          // a rounded / chamfered edge changes the volume by about (1 - pi/4) r^2 per mm of edge; allow
          // generously more, for sharp angles and edges the fillet runs on to along tangent faces
          lenient.set(body, idxs.reduce((s, i) => s + (all[i] ? all[i].length : 0), 0) * r * r * 6 + 1e-6);
          const sel = idxs.map((i) => all[i]).filter(Boolean);
          if (sel.length !== idxs.length) throw new Error('Edge reference lost (part changed)');
          const smooth = smoothEdges(body.shape, idxs);
          if (idxs.some((i) => smooth[i])) throw new Error('A selected edge is smooth (its faces already blend into each other) or a seam, so it cannot be rounded. Pick a sharp edge.');
          const res = tryRound(body.shape, sel, r, f.type, lenient.get(body));
          if (!res && quick) throw new Error(`${f.type === 'fillet' ? 'Fillet' : 'Chamfer'} fails at ${fmtMM(r)}`);
          if (!res) throw memoDiagnosis(f, body, () => roundFailure(f, body, idxs, sel, r, lenient.get(body)));
          body.shape = res;
        }
      } else if (f.type === 'shell') {
        const t = Number(f.thickness);
        if (!(t > 0)) throw new Error('Thickness must be above zero');
        if (!f.faces.length) throw new Error('Select faces to remove');
        for (const [bid, idxs] of groupRefs(f.faces, 'f')) {
          const body = bodyOf(bodies, bid);
          const all = body.shape.faces;
          const sel = idxs.map((i) => all[i]).filter(Boolean);
          if (sel.length !== idxs.length) throw new Error('Face reference lost (part changed)');
          // Replicad only calls filter.find(shape); hand it the picked faces directly.
          const res = tryShell(body.shape, sel, t, shellOutward(f));
          if (!res && quick) throw new Error(`Shell fails at ${fmtMM(t)}`);
          if (!res) throw memoDiagnosis(f, body, () => shellFailure(f, body, idxs, t));
          body.shape = res;
        }
        if (!f.side && !f.outward) warning = `Made before Shell was fixed: its ${fmtMM(t)} wall is on the outside, so the part is bigger than you drew it. For a wall on the inside, edit it and turn off Thicken outward.`;
      } else if (f.type === 'boolean') {
        const targets = (f.targets || []).map((id) => bodyOf(bodies, id));
        const tools = (f.tools || []).map((id) => bodyOf(bodies, id));
        if (f.op === 'union') {
          const all = [...targets, ...tools];
          if (all.length < 2) throw new Error('Select at least two parts');
          const [first, ...rest] = all;
          for (const b of rest) first.shape = first.shape.fuse(b.shape);
          removeBodies(bodies, rest);
        } else {
          if (!targets.length || !tools.length) throw new Error('Select targets and tools');
          if (targets.some((t) => tools.includes(t))) throw new Error('A part cannot be both target and tool');
          for (const t of targets) for (const tl of tools) {
            t.shape = f.op === 'intersect' ? t.shape.intersect(tl.shape.clone()) : t.shape.cut(tl.shape.clone());
          }
          if (!f.keepTools) removeBodies(bodies, tools);
        }
      } else if (f.type === 'draft') {
        draftFaces(f, bodies);
      } else if (f.type === 'split') {
        splitParts(f, byId, bodies);
      } else if (f.type === 'moveFace') {
        warning = moveFaces(f, bodies);
      }
      checkValid(bodies, before, lenient);
      status[f.id] = warning ? { ok: true, warning } : { ok: true };
    } catch (err) {
      // OpenCascade throws bare WebAssembly exceptions with no message.
      status[f.id] = { ok: false, error: err instanceof Error ? err.message : 'The geometry kernel could not build this. Try other references or sizes.' };
      if (err instanceof FeatureError) Object.assign(status[f.id], err.extra);
    }
  }
  for (const [id, f] of fixed) if (status[id]?.ok) status[id].fixed = f;
  return { bodies, status, curves };
}

/** What the model before feature `at` depends on: the features up to there, and planes, which can be used from anywhere. */
const modelKey = (features, at) => JSON.stringify([features.slice(0, at), features.slice(at).filter((f) => f.type === 'plane')]);
const copyBodies = (list) => list.map((b) => ({ ...b, shape: b.shape.clone() }));
const copyCurves = (list) => list.map((c) => ({ ...c, wire: c.wire.clone() }));

function storeModel({ at, store }, features, m) {
  dropStoredModel(store);
  const replaced = {};
  for (const f of features.slice(0, at)) if (m.byId[f.id] !== f) replaced[f.id] = m.byId[f.id];
  store.model = { key: modelKey(features, at), bodies: copyBodies(m.bodies), curves: copyCurves(m.curves), status: { ...m.status }, frames: { ...m.frames }, fixed: new Map(m.fixed), replaced };
}
function storedModel({ at, store }, features) {
  const m = store.model;
  if (!m || m.key !== modelKey(features, at)) return null;
  const status = Object.fromEntries(Object.entries(m.status).map(([id, s]) => [id, { ...s }]));
  return { ...m, bodies: copyBodies(m.bodies), curves: copyCurves(m.curves), status, frames: { ...m.frames }, fixed: new Map(m.fixed) };
}
export function dropStoredModel(store) {
  for (const b of store.model?.bodies ?? []) b.shape.delete();
  for (const c of store.model?.curves ?? []) c.wire.delete();
  store.model = null;
}

// ---------- failures that point at their cause ----------
/** A feature error that carries what caused it (status.cause), so the editor can highlight it. */
export class FeatureError extends Error {
  constructor(message, extra) {
    super(message);
    this.extra = extra;
  }
}

const fmtMM = (v) => `${+v.toFixed(v < 1 ? 3 : 2)} mm`;
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

/** Fillet or chamfer `sel` edges at size r; the new shape, or null when OpenCascade fails or breaks the part. */
function tryRound(shape, sel, r, type, lenientMax) {
  let res;
  try {
    const cfg = (e) => (sel.some((s) => s.isSame(e)) ? r : null);
    res = type === 'fillet' ? shape.fillet(cfg) : shape.chamfer(cfg);
  } catch {
    return null;
  }
  if (isValidShape(res) || !isValidShape(shape)) return res;
  if (lenientMax != null && isValidShape(res, false)) {
    let dv = Infinity;
    try { dv = Math.abs(R.measureVolume(res) - R.measureVolume(shape)); } catch { /* not a solid */ }
    if (dv <= lenientMax) return res;
  }
  return null;
}

/** Round down to two significant digits (0.734 -> 0.73, 12.6 -> 12). */
const roundDown = (v) => {
  const k = 10 ** (Math.floor(Math.log10(v)) - 1);
  return Math.floor(v / k + 1e-9) * k;
};

/** Close to the largest size below `size` that works (two significant digits), or 0 when 10% of it fails too. */
function largestThatWorks(size, attempt, steps = 4) {
  let fail = size, ok = 0;
  for (const k of [0.5, 0.25, 0.1]) {
    if (attempt(size * k)) { ok = size * k; break; }
    fail = size * k;
  }
  if (!ok) return 0;
  for (let i = 0; i < steps; i++) {
    const mid = (ok + fail) / 2;
    if (attempt(mid)) ok = mid;
    else fail = mid;
  }
  const nice = roundDown(ok);
  return nice > 0 && nice < size ? +nice.toPrecision(2) : +ok.toPrecision(3);
}

const MAX_EDGE_TRIALS = 40;
/** Diagnosing tries the feature many times; stop looking after this long (ms). */
const DIAGNOSE_BUDGET = 4000;

/**
 * Diagnoses are remembered: a failing feature stays failing while the user edits later features, and
 * each rebuild would otherwise pay for the search again. Keyed by the feature and the part's geometry.
 */
const diagnoses = new Map();
function memoDiagnosis(f, body, make) {
  let key;
  try {
    const bb = body.shape.boundingBox.bounds.flat().map((v) => v.toFixed(4)).join(',');
    key = `${JSON.stringify(f)}|${body.id}|${body.shape.faces.length}|${body.shape.edges.length}|${bb}`;
  } catch {
    return make();
  }
  const hit = diagnoses.get(key);
  if (hit) return new FeatureError(hit.message, structuredClone(hit.extra));
  const err = make();
  diagnoses.set(key, { message: err.message, extra: structuredClone(err.extra) });
  if (diagnoses.size > 40) diagnoses.delete(diagnoses.keys().next().value);
  return err;
}

/**
 * A fillet / chamfer failed: find which edges fail on their own, and how big each can be.
 * status.cause = {edges: [{b, e, max}], size, combined}. max = largest size tried that works (0 = none).
 */
function roundFailure(f, body, idxs, sel, r, lenientMax) {
  const what = f.type === 'fillet' ? 'Fillet' : 'Chamfer';
  const word = f.type === 'fillet' ? 'radius' : 'size';
  if (sel.length > MAX_EDGE_TRIALS) {
    const max = largestThatWorks(r, (x) => tryRound(body.shape, sel, x, f.type, lenientMax));
    return new FeatureError(
      `${what} fails at ${fmtMM(r)} on these ${sel.length} edges.${max ? ` It works at ${fmtMM(max)}.` : ''} Pick fewer edges at a time to find the ones that fail.`,
      { cause: { edges: [], size: r, max } },
    );
  }
  const deadline = Date.now() + DIAGNOSE_BUDGET;
  const bad = [];
  let untested = 0;
  sel.forEach((edge, k) => {
    if (sel.length > 1 && Date.now() > deadline) return void untested++;
    if (sel.length > 1 && tryRound(body.shape, [edge], r, f.type, lenientMax)) return;
    bad.push({ b: body.id, e: idxs[k], max: 0 });
  });
  if (!bad.length && !untested) {
    // each edge works alone: they clash where they meet or run into each other
    const max = largestThatWorks(r, (x) => tryRound(body.shape, sel, x, f.type, lenientMax), 2);
    return new FeatureError(
      `${what} fails where these edges meet: each one works on its own at ${fmtMM(r)}, but not together.${max ? ` Together they work at ${fmtMM(max)}.` : ''} Try a smaller ${word}, or round them in two ${what.toLowerCase()}s.`,
      { cause: { edges: idxs.map((e) => ({ b: body.id, e })), size: r, max, combined: true } },
    );
  }
  // one size search for the failing edges together (per edge when there is only one)
  const badSel = bad.map((x) => sel[idxs.indexOf(x.e)]);
  const max = bad.length ? largestThatWorks(r, (x) => tryRound(body.shape, badSel, x, f.type, lenientMax), bad.length === 1 ? 4 : 2) : 0;
  for (const x of bad) x.max = max;
  const head = sel.length === 1 ? `${what} fails on this edge at ${fmtMM(r)}.` : `${what} fails on ${bad.length} of ${sel.length} edges (shown in red)${untested ? `; ${untested} more not checked` : ''}.`;
  const them = bad.length === 1 ? 'it' : 'them';
  const tail = max
    ? `${bad.length === 1 ? 'It works' : 'They work'} at ${fmtMM(max)}${bad.length > 1 ? ' or less' : ''}: the faces next to ${them} are too small for ${fmtMM(r)}.`
    : `${bad.length === 1 ? 'It fails' : 'They fail'} even at ${fmtMM(r * 0.1)}, often because of tiny faces or gaps nearby: leave ${them} out.`;
  return new FeatureError(`${head} ${bad.length ? tail : ''}`.trim(), { cause: { edges: bad, size: r, max } });
}

/**
 * Does this shell add its wall outside the part? `side` says so. Shells from before `side` existed were
 * built the wrong way round (`outward` off put the wall outside); they keep the shape they had.
 */
export const shellOutward = (f) => (f.side ? f.side === 'out' : !f.outward);

/** Shell, or null when OpenCascade fails or breaks the part. A positive thickness goes into the part. */
function tryShell(shape, sel, t, outward) {
  let res;
  try {
    // Replicad only calls filter.find(shape); hand it the picked faces directly.
    res = shape.shell({ thickness: outward ? -t : t, filter: { find: () => sel } });
  } catch {
    return null;
  }
  return isValidShape(res) || !isValidShape(shape) ? res : null;
}

/** Radius of curvature of a round face (cylinder, sphere, torus tube), or null. */
function bendRadius(face) {
  const oc = R.getOC();
  const ad = new oc.BRepAdaptor_Surface(face.wrapped, true);
  try {
    const t = ad.GetType(), T = oc.GeomAbs_SurfaceType;
    const take = (o, get) => { try { return get(o); } finally { o.delete(); } };
    if (t === T.GeomAbs_Cylinder) return take(ad.Cylinder(), (c) => c.Radius());
    if (t === T.GeomAbs_Sphere) return take(ad.Sphere(), (c) => c.Radius());
    if (t === T.GeomAbs_Torus) return take(ad.Torus(), (c) => c.MinorRadius());
  } catch { /* not readable */ } finally { ad.delete(); }
  return null;
}

/**
 * A shell failed: point at faces a wall this thick cannot follow (rounds tighter than the wall, slivers),
 * and find a thickness that works. status.cause = {faces: [{b, f, r?}], size, max}.
 */
function shellFailure(f, body, idxs, t) {
  const outward = shellOutward(f);
  const removed = new Set(idxs);
  const faces = body.shape.faces;
  const picked = idxs.map((i) => faces[i]);
  const max = largestThatWorks(t, (x) => tryShell(body.shape, picked, x, outward));
  const other = tryShell(body.shape, picked, t, !outward);
  // rounds no wider than the wall only explain the failure when a thinner wall gets past them
  const tight = [], tiny = [];
  faces.forEach((face, i) => {
    if (removed.has(i)) return;
    const r = bendRadius(face);
    if (r != null && r <= t * 1.001) {
      if (max && r > max) tight.push({ b: body.id, f: i, r });
      return;
    }
    let a = Infinity;
    try { a = R.measureArea(face); } catch { /* no area */ }
    if (a < t * t * 0.25) tiny.push({ b: body.id, f: i });
  });
  const parts = [`Shell fails at ${fmtMM(t)}.`];
  if (tight.length) {
    const rmin = Math.min(...tight.map((x) => x.r));
    parts.push(`Likely cause: ${plural(tight.length, 'rounded face')} (red) ${tight.length === 1 ? 'has' : 'have'} a radius no bigger than the wall (smallest ${fmtMM(rmin)}), which OpenCascade often cannot offset.`);
  }
  if (tiny.length) parts.push(`${plural(tiny.length, 'very small face')} (red) may ${tight.length ? 'also ' : ''}get in the way.`);
  if (!max) parts.push(`Even a ${fmtMM(t * 0.1)} wall fails, so the cause is likely in the part itself, such as tiny gaps or overlapping faces from an export.`);
  else if (!tight.length && !tiny.length) parts.push('No face stands out as the cause.');
  const fixes = [];
  if (max) fixes.push(`a ${fmtMM(max)} wall works`);
  if (other) fixes.push(`shelling ${outward ? 'inward' : 'outward'} works at ${fmtMM(t)}`);
  if (tight.length && !outward && !body.id.includes(':')) fixes.push('shell before the small fillets');
  if (fixes.length) parts.push(fixes.join(', or ').replace(/^./, (c) => c.toUpperCase()) + '.');
  return new FeatureError(parts.join(' '), { cause: { faces: [...tight, ...tiny], size: t, max, flip: !!other } });
}

// ---------- result check ----------
/** Is this a valid solid (no broken faces, gaps or self-intersections OpenCascade can detect)? */
/** OpenCascade's shape check; geometry = false checks the topology only. */
export function isValidShape(shape, geometry = true) {
  const oc = R.getOC();
  const a = new oc.BRepCheck_Analyzer(shape.wrapped, geometry, false);
  try { return a.IsValid(); } finally { a.delete(); }
}

/**
 * After a feature: every part it changed or added must still be a valid solid. OpenCascade can
 * "succeed" with broken geometry (a fillet that tears a face, say); that must not reach export.
 * A part that was already invalid before the feature (some imported files) is let through.
 * On failure the parts go back to how they were and the feature reports an error.
 *
 * lenient: part -> largest believable volume change. Imported parts (Onshape exports split round
 * faces in halves) often come out of a good fillet failing OpenCascade's strict geometry check;
 * such a result is kept when its topology checks out and its volume changed by a believable amount.
 */
function checkValid(bodies, before, lenient = new Map()) {
  const old = new Map(before);
  for (const b of bodies) {
    if (old.get(b) === b.shape) continue;
    if (isValidShape(b.shape)) continue;
    if (old.has(b) && !isValidShape(old.get(b))) continue;
    if (lenient.has(b) && old.has(b) && isValidShape(b.shape, false)) {
      let dv = Infinity;
      try { dv = Math.abs(R.measureVolume(b.shape) - R.measureVolume(old.get(b))); } catch { /* not a solid */ }
      if (dv <= lenient.get(b)) continue;
    }
    bodies.splice(0, bodies.length, ...before.map(([ob, sh]) => { ob.shape = sh; return ob; }));
    throw new Error(`This would make ${b.name} invalid (broken faces). Try a smaller size or other edges/faces.`);
  }
}

// ---------- move face (direct edits for parts without history, such as imports) ----------
/** Axis, radius and length range of a cylindrical face, and whether it is a hole (concave) or a boss. */
export function cylinderOf(face) {
  const oc = R.getOC();
  const ad = new oc.BRepAdaptor_Surface(face.wrapped, true);
  let axis;
  try {
    const cyl = ad.Cylinder(), ax = cyl.Axis(), l = ax.Location(), d = ax.Direction();
    axis = { p: [l.X(), l.Y(), l.Z()], d: norm([d.X(), d.Y(), d.Z()]), r: cyl.Radius() };
    for (const o of [d, l, ax, cyl]) o.delete();
  } finally { ad.delete(); }
  const { uMin, uMax } = face.UVBounds;
  const along = face.edges.flatMap((e) => [0, 0.25, 0.5, 0.75, 1].map((t) => { const v = e.pointAt(t); return dot(sub([v.x, v.y, v.z], axis.p), axis.d); }));
  const q = face.pointOnSurface(0.5, 0.5), n = face.normalAt();
  const qv = sub([q.x, q.y, q.z], axis.p);
  const radial = sub(qv, mul3(axis.d, dot(qv, axis.d)));
  return { ...axis, lo: Math.min(...along), hi: Math.max(...along), sweep: uMax - uMin, hole: dot([n.x, n.y, n.z], radial) < 0 };
}

const cylinderSolid = (c, r, shift = [0, 0, 0]) => R.makeCylinder(r, c.hi - c.lo, add3(add3(c.p, mul3(c.d, c.lo)), shift), c.d);

/**
 * Move face: changes parts that have no feature history (imported STEP), like Onshape's Move face.
 * Offset mode moves each face along its own normal by `distance` (positive = out of the material,
 * adding material): a flat face moves, a round hole or boss changes radius.
 * Translate mode moves faces by `distance` along X, Y, Z or the first face's normal: flat faces
 * only along their own normal, round holes and bosses in any direction.
 * Flat faces are moved by adding or cutting the prism they sweep, so their neighbours must be
 * square to them (walls, through-holes); a round face must go all the way round (both halves can be picked).
 */
function moveFaces(f, bodies) {
  const dist = Number(f.distance);
  if (!isFinite(dist) || Math.abs(dist) < EPS) throw new Error('Distance must not be zero');
  if (!f.faces.length) throw new Error('Select faces to move');
  let warn = null;
  for (const [bid, idxs] of groupRefs(f.faces, 'f')) {
    const body = bodyOf(bodies, bid);
    const all = body.shape.faces;
    const sel = idxs.map((i) => all[i]).filter(Boolean);
    if (sel.length !== idxs.length) throw new Error('Face reference lost (part changed)');
    // read every face before changing anything
    const plans = [];
    const rounds = [];
    const sameCyl = (a, b) => Math.abs(a.r - b.r) < 1e-6 && Math.abs(Math.abs(dot(a.d, b.d)) - 1) < 1e-9 && Math.hypot(...cross(sub(b.p, a.p), a.d)) < 1e-6 && a.hole === b.hole;
    let cyls = null; // every round face of the part, read once when needed
    let slanted = 0;
    for (const face of sel) {
      if (face.geomType === 'PLANE') {
        const n = face.normalAt();
        const pn = norm([n.x, n.y, n.z]);
        plans.push({ kind: 'plane', face, n: pn });
        // the faces around it are not extended: say so when one is not square to it (a fillet, a slope)
        for (const e of face.edges) {
          const nb = all.find((x) => x !== face && !x.isSame(face) && x.edges.some((y) => y.isSame(e)));
          if (!nb) continue;
          const p = e.pointAt(0.5), q = nb.normalAt(p);
          if (Math.abs(dot(pn, [q.x, q.y, q.z])) > 1e-3) { slanted++; break; }
        }
      } else if (face.geomType === 'CYLINDRE') {
        const c = cylinderOf(face);
        if (rounds.some((o) => o.members.some((m) => m.isSame(face)))) continue;
        // a round face is often split in two at a seam: take every face of the same cylinder that touches it
        cyls ??= all.filter((x) => x.geomType === 'CYLINDRE').map((x) => ({ face: x, c: cylinderOf(x) }));
        const group = { ...c, members: [face], sweep: c.sweep };
        let grew = true;
        while (grew) {
          grew = false;
          for (const o of cyls) {
            if (group.members.some((m) => m.isSame(o.face)) || !sameCyl(group, o.c)) continue;
            const t = dot(sub(o.c.p, group.p), group.d), sg = Math.sign(dot(o.c.d, group.d));
            const lo = t + Math.min(sg * o.c.lo, sg * o.c.hi), hi = t + Math.max(sg * o.c.lo, sg * o.c.hi);
            if (lo > group.hi + 1e-6 || hi < group.lo - 1e-6) continue;
            group.members.push(o.face);
            group.sweep += o.c.sweep;
            group.lo = Math.min(group.lo, lo);
            group.hi = Math.max(group.hi, hi);
            grew = true;
          }
        }
        rounds.push(group);
      } else throw new Error('Only flat faces and round holes or bosses can be moved');
    }
    for (const c of rounds) {
      if (c.sweep < 2 * Math.PI - 1e-6) throw new Error('Only round faces that go all the way round (holes, bosses) can be moved; this one is part of a rounded edge or slot');
      plans.push({ kind: 'round', c });
    }
    const n0 = plans[0].kind === 'plane' ? plans[0].n : null;
    const dirs = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };
    let move = null;
    if (f.mode === 'translate') {
      const d = dirs[f.dir] || n0;
      if (!d) throw new Error('Pick a direction (X, Y or Z) to move a round face');
      move = mul3(d, dist * (f.flip ? -1 : 1));
    }
    let shape = body.shape;
    for (const pl of plans) {
      if (pl.kind === 'plane') {
        let d = dist;
        if (move) {
          d = dot(move, pl.n);
          if (Math.abs(Math.abs(d) - Math.hypot(...move)) > 1e-6) throw new Error('A flat face can only move along its own normal');
        }
        const prism = R.basicFaceExtrusion(pl.face, new R.Vector(mul3(pl.n, d)));
        shape = d > 0 ? shape.fuse(prism) : shape.cut(prism);
      } else {
        const { c } = pl;
        if (move) {
          // fill the old hole (or remove the old boss) and make it again at the new place
          shape = c.hole ? shape.fuse(cylinderSolid(c, c.r)).cut(cylinderSolid(c, c.r, move)) : shape.cut(cylinderSolid(c, c.r)).fuse(cylinderSolid(c, c.r, move));
        } else {
          // offset out of the material: a hole gets smaller, a boss bigger
          const r = c.hole ? c.r - dist : c.r + dist;
          if (!(r > EPS)) throw new Error(`That would close a Ø${(2 * c.r).toFixed(2)} mm hole completely`);
          if (c.hole) shape = r > c.r ? shape.cut(cylinderSolid(c, r)) : shape.fuse(cylinderSolid(c, c.r)).cut(cylinderSolid(c, r));
          else shape = r > c.r ? shape.fuse(cylinderSolid(c, r)) : shape.cut(cylinderSolid(c, c.r).cut(cylinderSolid(c, r)));
        }
      }
    }
    body.shape = shape;
    if (slanted) warn = `${slanted} moved flat face${slanted > 1 ? 's meet' : ' meets'} a fillet or sloped face, which was not extended; check the edges around ${slanted > 1 ? 'them' : 'it'}.`;
  }
  return warn;
}

function usableSketch(id, byId, status, frames, missing) {
  const sk = byId[id];
  if (!sk || sk.type !== 'sketch') throw new Error(missing);
  if (status[sk.id] && status[sk.id].suppressed) throw new Error(sk.name + ' is suppressed');
  if (!frames[sk.id]) throw new Error(sk.name + ' did not build');
  return sk;
}

// ---------- sweep ----------
/**
 * The path of a sweep: a helix, or the curves of a sketch (lines, arcs, splines joined end to end
 * into one chain, open or closed; a lone circle works too). Construction geometry is ignored.
 */
function sweepPath(id, byId, status, frames, curves) {
  const pf = byId[id];
  if (!pf) throw new Error('Pick a path');
  if (pf.type === 'helix') {
    const c = curves.find((k) => k.id === id);
    if (!c) throw new Error(pf.name + ' did not build');
    return { wire: c.wire.clone(), helix: true };
  }
  const sk = usableSketch(id, byId, status, frames, 'Pick a path');
  const plane = toPlane(frames[sk.id]);
  const ents = sk.ents.filter((e) => !e.construction);
  const circles = ents.filter((e) => e.t === 'circle');
  const edges = ents.filter((e) => entityEnds(e));
  if (!edges.length && circles.length === 1) return { wire: R.drawCircle(circles[0].r).translate(circles[0].c).sketchOnPlane(plane).wire, helix: false };
  if (!edges.length) throw new Error(sk.name + ' has no curves to follow');
  if (circles.length) throw new Error('A path is one chain of curves; remove the circles from ' + sk.name);
  const deg = new Map();
  for (const e of edges) for (const p of entityEnds(e)) deg.set(key(p), (deg.get(key(p)) || 0) + 1);
  if ([...deg.values()].some((n) => n > 2)) throw new Error('The path branches; a path is one chain of curves');
  // start from a free end when the chain is open
  const first = edges.find((e) => entityEnds(e).some((p) => deg.get(key(p)) === 1)) || edges[0];
  const [a0, b0] = entityEnds(first);
  const startRev = deg.get(key(a0)) !== 1 && deg.get(key(b0)) === 1;
  const chain = [{ e: first, rev: startRev }];
  let at = startRev ? a0 : b0;
  const start = startRev ? b0 : a0;
  while (chain.length < edges.length) {
    const next = edges.find((e) => !chain.some((c) => c.e === e) && entityEnds(e).some((p) => key(p) === key(at)));
    if (!next) break;
    const [a, b] = entityEnds(next);
    const rev = key(a) !== key(at);
    chain.push({ e: next, rev });
    at = rev ? a : b;
  }
  if (chain.length < edges.length) throw new Error('The path has gaps; its curves must join end to end');
  const closed = key(at) === key(start) && chain.length > 1;
  return { wire: penChain({ start, chain }, closed).sketchOnPlane(plane).wire, helix: false };
}

// ---------- helix ----------
/**
 * Axis of a helix: a circle in a sketch, a circular edge, or a cylindrical face of a part.
 * A cylindrical face also gives its own length (used when fitHeight is on) and starts at one end.
 */
function helixAxis(f, byId, frames, bodies) {
  const ref = f.ref || {};
  if (ref.circle) {
    const sk = byId[ref.circle.sketch];
    const fr = sk && frames[sk.id];
    const e = sk && sk.ents.find((x) => x.id === ref.circle.ent);
    if (!fr || !e) throw new Error('Circle reference lost (sketch changed)');
    const r = e.t === 'circle' ? e.r : e.t === 'arc' ? Math.hypot(e.p[0][0] - e.c[0], e.p[0][1] - e.c[1]) : 0;
    if (!(r > 0)) throw new Error('Pick a circle');
    const c = add3(fr.o, add3(mul3(fr.x, e.c[0]), mul3(fr.y, e.c[1])));
    return { c, d: [...fr.n], r };
  }
  if (ref.edge) {
    const edge = bodyOf(bodies, ref.edge.b).shape.edges[ref.edge.e];
    if (!edge) throw new Error('Edge reference lost (part changed)');
    const cc = edge.geomType === 'CIRCLE' && circleOfEdge(edge);
    if (!cc) throw new Error('Pick a circular edge or a cylindrical face');
    // run along the part rather than away from it
    const [lo, hi] = bodyOf(bodies, ref.edge.b).shape.boundingBox.bounds;
    const mid = lo.map((v, i) => (v + hi[i]) / 2);
    return { c: cc.c, d: dot(sub(mid, cc.c), cc.n) < -EPS ? mul3(cc.n, -1) : cc.n, r: cc.r };
  }
  if (ref.face) {
    const face = bodyOf(bodies, ref.face.b).shape.faces[ref.face.f];
    if (!face) throw new Error('Face reference lost (part changed)');
    if (face.geomType !== 'CYLINDRE') throw new Error('Pick a cylindrical face');
    const circles = face.edges.filter((e) => e.geomType === 'CIRCLE').map(circleOfEdge).filter(Boolean);
    if (!circles.length) throw new Error('Could not find the axis of this face');
    const [c1, c2] = circles;
    const far = c2 && Math.hypot(...sub(c2.c, c1.c)) > EPS ? c2 : null;
    return far ? { c: c1.c, d: norm(sub(far.c, c1.c)), r: c1.r, h: Math.hypot(...sub(far.c, c1.c)) } : { c: c1.c, d: c1.n, r: c1.r };
  }
  throw new Error('Pick a circle, a circular edge or a cylindrical face');
}

function helixWire(f, byId, frames, bodies) {
  const ax = helixAxis(f, byId, frames, bodies);
  let { c, d } = ax;
  let height = f.fitHeight && ax.h ? ax.h : Number(f.height);
  if (!(height > 0)) throw new Error('Height must be above zero');
  if (f.flip) {
    if (ax.h) c = add3(c, mul3(d, ax.h)); // a face helix flips to start at the other end
    d = mul3(d, -1);
  }
  const pitch = f.mode === 'turns' ? height / Number(f.turns) : Number(f.pitch);
  if (!(pitch > 0) || !isFinite(pitch)) throw new Error(f.mode === 'turns' ? 'Turns must be above zero' : 'Pitch must be above zero');
  if (height / pitch > 500) throw new Error('More than 500 turns; use a larger pitch');
  let wire = R.makeHelix(pitch, height, ax.r, c, d, !!f.leftHand);
  // turn it so it starts at the start angle, measured from a fixed reference: world X for vertical
  // axes, the horizontal direction otherwise (same rule as sketches on faces)
  const ref = Math.abs(d[2]) > 0.999 ? [1, 0, 0] : norm(cross([0, 0, 1], d));
  const s = wire.startPoint;
  const v = sub([s.x, s.y, s.z], c);
  const radial = norm(sub(v, mul3(d, dot(v, d))));
  const have = Math.atan2(dot(cross(ref, radial), d), dot(ref, radial));
  const want = ((Number(f.startAngle) || 0) * Math.PI) / 180;
  const turn = ((want - have) * 180) / Math.PI;
  if (Math.abs(turn) > 1e-9) wire = wire.rotate(turn, c, d);
  return wire;
}

function circleOfEdge(edge) {
  const p = [0, 0.33, 0.66].map((t) => { const v = edge.pointAt(t); return [v.x, v.y, v.z]; });
  return circleCenter(...p);
}

// ---------- draft ----------
/**
 * Tapers faces by an angle. The fixed edge (neutral plane) is either a picked flat face or, by default,
 * the bottom (or top) of the picked faces along the pull direction. The pull direction is found from the
 * faces themselves: world Z, Y or X when the faces run along it, otherwise the line they all share.
 * A positive angle leans faces inward going away from the fixed end (narrower, like a moulded part).
 */
function draftFaces(f, bodies) {
  const angle = Number(f.angle);
  if (!(Math.abs(angle) > 0) || Math.abs(angle) >= 89) throw new Error('Angle must be between 0 and 89 degrees');
  if (!f.faces.length) throw new Error('Select faces to draft');
  let fixed = null; // {p, n}: point on the neutral plane, pull direction away from it
  if (f.neutral) {
    const nf = bodyOf(bodies, f.neutral.b).shape.faces[f.neutral.f];
    if (!nf) throw new Error('Fixed face reference lost (part changed)');
    if (nf.geomType !== 'PLANE') throw new Error('The fixed face must be flat');
    const c = nf.center, n = nf.normalAt(c);
    fixed = { p: [c.x, c.y, c.z], n: [-n.x, -n.y, -n.z] }; // pull away from the face, into the part
  }
  const oc = R.getOC();
  for (const [bid, idxs] of groupRefs(f.faces, 'f')) {
    const body = bodyOf(bodies, bid);
    const all = body.shape.faces;
    const sel = idxs.map((i) => all[i]).filter(Boolean);
    if (sel.length !== idxs.length) throw new Error('Face reference lost (part changed)');
    if (sel.some((x) => !['PLANE', 'CYLINDRE', 'CONE'].includes(x.geomType))) throw new Error('Only flat, cylindrical or conical faces can be drafted');
    let pull = fixed;
    if (!pull) {
      const dir = pullDirection(sel);
      const along = sel.flatMap((x) => x.edges.flatMap((e) => [0, 0.25, 0.5, 0.75, 1].map((t) => { const v = e.pointAt(t); return dot([v.x, v.y, v.z], dir); })));
      const lo = Math.min(...along), hi = Math.max(...along);
      pull = f.fixedAt === 'top' ? { p: mul3(dir, hi), n: mul3(dir, -1) } : { p: mul3(dir, lo), n: dir };
    }
    const sign = f.outward ? -1 : 1;
    const builder = new oc.BRepOffsetAPI_DraftAngle(body.shape.wrapped);
    const gDir = new oc.gp_Dir(pull.n[0], pull.n[1], pull.n[2]);
    const gPnt = new oc.gp_Pnt(pull.p[0], pull.p[1], pull.p[2]);
    const pln = new oc.gp_Pln(gPnt, gDir);
    try {
      for (const face of sel) {
        builder.Add(face.wrapped, gDir, (sign * angle * Math.PI) / 180, pln, true);
        if (!builder.AddDone()) throw new Error('This face cannot be drafted in that direction; try picking the fixed face');
      }
      builder.Build();
      if (!builder.IsDone()) throw new Error('The draft failed; try a smaller angle or other faces');
      body.shape = R.cast(builder.Shape());
    } finally {
      builder.delete(); gDir.delete(); gPnt.delete(); pln.delete();
    }
  }
}

function faceDirections(face) {
  if (face.geomType === 'PLANE') { const n = face.normalAt(face.center); return [[n.x, n.y, n.z]]; }
  return [[0.2, 0.5], [0.45, 0.5], [0.7, 0.5]].map(([u, v]) => { const n = face.normalAt(face.pointOnSurface(u, v)); return [n.x, n.y, n.z]; });
}
function pullDirection(faces) {
  const ns = faces.flatMap(faceDirections);
  for (const cand of [[0, 0, 1], [0, 1, 0], [1, 0, 0]]) if (ns.every((n) => Math.abs(dot(n, cand)) < 0.2)) return cand;
  let best = null, bestLen = 0.1;
  for (let i = 0; i < ns.length; i++) for (let j = i + 1; j < ns.length; j++) {
    const c = cross(ns[i], ns[j]), l = Math.hypot(...c);
    if (l > bestLen) { best = c; bestLen = l; }
  }
  if (!best) throw new Error('Could not tell which way to draft; pick the fixed face');
  best = norm(best);
  if (!ns.every((n) => Math.abs(dot(n, best)) < 0.2)) throw new Error('These faces do not share a pull direction; pick the fixed face');
  return best[2] < -EPS || (Math.abs(best[2]) < EPS && (best[1] < -EPS || (Math.abs(best[1]) < EPS && best[0] < 0))) ? mul3(best, -1) : best;
}

// ---------- split ----------
/**
 * Cuts parts in two with a plane, a Plane feature or a flat face (taken as its whole plane).
 * Every separate solid becomes its own part. keep: 'both' (default), 'front' (the side the plane's
 * normal points to) or 'back'. The first piece keeps the part's id so later features still find it.
 */
function splitParts(f, byId, bodies) {
  if (!(f.targets || []).length) throw new Error('Select parts to split');
  const t = f.tool || {};
  if (!t.plane && !t.planeRef && !t.face) throw new Error('Select a plane or flat face to split with');
  const fr = sketchPlane({ plane: t.plane, offset: 0, planeRef: t.planeRef, face: t.face }, byId, bodies);
  for (const id of f.targets) {
    const body = bodyOf(bodies, id);
    const [[x0, y0, z0], [x1, y1, z1]] = body.shape.boundingBox.bounds;
    const L = Math.hypot(x1 - x0, y1 - y0, z1 - z0) * 2 + 100;
    const mid = [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2];
    const o = sub(mid, mul3(fr.n, dot(sub(mid, fr.o), fr.n)));
    const half = R.drawRectangle(2 * L, 2 * L).sketchOnPlane(new R.Plane(o, fr.x, fr.n)).extrude(L);
    const front = f.keep === 'back' ? [] : solidsOf(body.shape.intersect(half.clone()));
    const back = f.keep === 'front' ? [] : solidsOf(body.shape.cut(half));
    const pieces = [...front, ...back];
    if ((f.keep || 'both') === 'both' ? !front.length || !back.length : !pieces.length)
      throw new Error((f.keep || 'both') === 'both' ? `The plane does not cut ${body.name}` : `Nothing of ${body.name} is on that side`);
    const at = bodies.indexOf(body);
    const parts = pieces.map((shape, k) => ({ id: k ? `${body.id}.${f.id}.${k}` : body.id, name: k ? `${body.name} (${k + 1})` : body.name, shape }));
    bodies.splice(at, 1, ...parts);
  }
}
function solidsOf(shape) {
  let list = [];
  try { list = shape.solids; } catch { list = []; }
  return list.filter((s) => { try { return R.measureVolume(s) > 1e-6; } catch { return false; } });
}

function groupRefs(refs, k) {
  const groups = new Map();
  for (const ref of refs) {
    if (!groups.has(ref.b)) groups.set(ref.b, []);
    groups.get(ref.b).push(ref[k]);
  }
  return groups;
}
function bodyOf(bodies, id) {
  const b = bodies.find((x) => x.id === id);
  if (!b) throw new Error('Part reference lost (part changed)');
  return b;
}
function removeBodies(bodies, list) {
  for (const b of list) {
    const i = bodies.indexOf(b);
    if (i >= 0) bodies.splice(i, 1);
  }
}

/**
 * Joins or cuts parts with a tool solid. f.scope lists the parts to change. Without it (features from
 * before scope existed) Add and Intersect change the newest part and Remove cuts every part.
 */
function applyOp(bodies, tool, f) {
  const op = f.op || 'new';
  if (op === 'new' || !bodies.length) {
    if (op === 'remove' || op === 'intersect') throw new Error('Nothing to ' + op + ' from');
    bodies.push({ id: f.id, name: f.partName || 'Part ' + (bodies.length + 1), shape: tool });
    return;
  }
  const targets = f.scope ? f.scope.map((id) => bodies.find((b) => b.id === id)) : op === 'remove' ? [...bodies] : [bodies[bodies.length - 1]];
  if (!targets.length) throw new Error(`Pick the part to ${op === 'add' ? 'add to' : op === 'remove' ? 'cut' : 'intersect'}`);
  if (targets.some((b) => !b)) throw new Error('Missing item: a part this feature changes no longer exists. Edit the feature and pick the part again.');
  for (const b of targets) {
    if (op === 'add') b.shape = b.shape.fuse(tool.clone());
    else if (op === 'remove') b.shape = b.shape.cut(tool.clone());
    else if (op === 'intersect') b.shape = b.shape.intersect(tool.clone());
  }
}

// ---------- meshing for the viewport + mate connectors for assemblies ----------
function meshTolerance(shape) {
  try {
    const bb = shape.boundingBox;
    const [[x0, y0, z0], [x1, y1, z1]] = bb.bounds;
    const diag = Math.hypot(x1 - x0, y1 - y0, z1 - z0);
    return Math.max(0.05, diag * 0.0008);
  } catch {
    return 0.1;
  }
}

/**
 * Per part: {id, name, vertices, normals, triangles, faceGroups, edges, connectors}.
 * edges[i] is a Float32 line list for shape.edges[i] (used for fillet picking);
 * faceGroups map triangle ranges to shape.faces indices (used for shell picking).
 */
export function meshBodies(bodies) {
  return bodies.map((b) => {
    const m = meshShape(b.shape, b.id, b.name);
    if (b.color) m.color = b.color;
    m.box = meshBox(m.vertices);
    return m;
  });
}

/** A part's box from its mesh: corner, size (never 0) and diagonal, as mate signatures use it (assembly/mateRefs.ts). */
function meshBox(v) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < v.length; i++) { const k = i % 3; if (v[i] < lo[k]) lo[k] = v[i]; if (v[i] > hi[k]) hi[k] = v[i]; }
  const size = hi.map((h, k) => h - lo[k]), diag = Math.hypot(...size) || 1;
  return { lo, size: size.map((s) => Math.max(s, diag * 0.01)), diag };
}

/** Helixes and other curves: one Float32 line list each. */
export function meshCurves(curves) {
  return curves.map((c) => ({ id: c.id, name: c.name, lines: Float32Array.from(c.wire.meshEdges({ tolerance: 0.05, angularTolerance: 0.1 }).lines) }));
}

export function meshShape(shape, id, name) {
  const tolerance = meshTolerance(shape);
  const m = shape.mesh({ tolerance, angularTolerance: 0.25 });
  const edges = shape.edges.map((e) => Float32Array.from(e.meshEdges({ tolerance, angularTolerance: 0.25 }).lines));
  // Replicad tags face groups with OpenCascade hash codes; turn them into shape.faces indices.
  const hashes = shape.faces.map((f) => f.hashCode);
  const faceGroups = m.faceGroups.map((g) => ({ ...g, faceId: hashes.indexOf(g.faceId) }));
  return {
    id, name,
    vertices: Float32Array.from(m.vertices), normals: Float32Array.from(m.normals), triangles: Uint32Array.from(m.triangles),
    faceGroups, edges,
    // surface / curve type per face and edge, so the UI only offers valid picks (e.g. helix on a cylinder)
    faceKinds: shape.faces.map((f) => f.geomType),
    edgeKinds: shape.edges.map((e) => e.geomType),
    edgeSmooth: smoothEdges(shape),
    connectors: connectorsOf(shape),
  };
}

/**
 * Per edge of shape.edges: true where its two faces meet tangentially (a smooth edge, such as
 * where a fillet runs into a flat face), and for seams of round faces (one face on both sides).
 * Such an edge cannot be filleted or chamfered itself.
 */
export function smoothEdges(shape, only = null) {
  const edges = shape.edges;
  const want = only ? new Set(only) : null;
  const byHash = new Map();
  edges.forEach((e, i) => {
    const h = e.hashCode;
    if (!byHash.has(h)) byHash.set(h, []);
    byHash.get(h).push(i);
  });
  const facesOf = edges.map(() => []);
  for (const f of shape.faces) {
    for (const fe of f.edges) {
      const i = (byHash.get(fe.hashCode) || []).find((k) => edges[k].isSame(fe));
      if (i !== undefined && !facesOf[i].includes(f)) facesOf[i].push(f);
    }
  }
  return edges.map((e, i) => {
    if (want && !want.has(i)) return false;
    const fs = facesOf[i];
    if (fs.length < 2) return true;
    if (fs.length > 2) return false;
    try {
      const p = e.pointAt(0.5);
      // normalAt is not unit length on every surface type (cylinders): normalise before comparing
      const a = fs[0].normalAt(p), b = fs[1].normalAt(p);
      const la = Math.hypot(a.x, a.y, a.z), lb = Math.hypot(b.x, b.y, b.z);
      if (la < 1e-12 || lb < 1e-12) return false;
      return Math.abs(a.x * b.x + a.y * b.y + a.z * b.z) / (la * lb) > 0.9995;
    } catch {
      return false;
    }
  });
}

// Mate-connector candidates, like Onshape's implicit mate connectors.
//   origin            part origin
//   f<i>              planar face centre (Z = outward normal) or cylinder axis centre (Z = axis)
//   f<i>e<j>          centre of circular edge j, seen from face i (Z = face normal, or the cylinder axis)
//   f<i>m<j>          midpoint of straight edge j on planar face i (Z = face normal)
//   f<i>p<j>s / ...e  corner points (edge j start / end) on planar face i (Z = face normal)
//   e<j>              centre of circular edge j with no face (kept so older mates still resolve)
// `face` tells the picker which face a connector belongs to, so hovering a face shows its own points.
const MAX_FACES_FOR_POINTS = 2500; // skip corners and midpoints on very large imports
function connectorsOf(shape) {
  const out = [{ id: 'origin', name: 'Part origin', origin: [0, 0, 0], z: [0, 0, 1], x: [1, 0, 0] }];
  try {
    const edgeHashes = shape.edges.map((e) => e.hashCode);
    const faces = shape.faces;
    const points = faces.length <= MAX_FACES_FOR_POINTS;
    faces.forEach((f, i) => {
      const type = f.geomType;
      if (type !== 'PLANE' && type !== 'CYLINDRE') return;
      const fEdges = f.edges.map((e) => ({ e, j: edgeHashes.indexOf(e.hashCode) })).filter((x) => x.j >= 0);
      const circles = [];
      for (const { e, j } of fEdges) {
        if (e.geomType !== 'CIRCLE') continue;
        const p0 = e.pointAt(0), p1 = e.pointAt(0.33), p2 = e.pointAt(0.66);
        const cc = circleCenter([p0.x, p0.y, p0.z], [p1.x, p1.y, p1.z], [p2.x, p2.y, p2.z]);
        if (cc) circles.push({ ...cc, j });
      }
      const seen = new Set();
      const push = (c) => {
        const k = c.origin.map((v) => v.toFixed(3)).join();
        if (seen.has(k)) return;
        seen.add(k);
        out.push({ ...c, x: perp(c.z), face: i });
      };
      if (type === 'PLANE') {
        const c = f.center, n = f.normalAt(c);
        const z = [n.x, n.y, n.z];
        push({ id: 'f' + i, name: `Face ${i} centre`, origin: [c.x, c.y, c.z], z });
        for (const cc of circles) push({ id: `f${i}e${cc.j}`, name: `Face ${i}: circle centre Ø${(cc.r * 2).toFixed(2)}`, origin: cc.c, z, edge: cc.j, r: cc.r });
        if (!points) return;
        for (const { e, j } of fEdges) {
          if (e.geomType !== 'LINE') continue;
          const a = e.startPoint, b = e.endPoint;
          push({ id: `f${i}m${j}`, name: `Face ${i}: edge midpoint`, origin: [(a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2], z, edge: j });
        }
        for (const { e, j } of fEdges) {
          if (e.geomType === 'CIRCLE' && distance(e.startPoint, e.endPoint) < 1e-6) continue; // full circle: no corner
          push({ id: `f${i}p${j}s`, name: `Face ${i}: corner`, origin: vec(e.startPoint), z, edge: j });
          push({ id: `f${i}p${j}e`, name: `Face ${i}: corner`, origin: vec(e.endPoint), z, edge: j });
        }
      } else if (circles.length) {
        // cylinder: axis from its circular edges; centre point halfway between the end circles
        const n = circles[0].n;
        const ts = circles.map((c) => dot(c.c, n));
        const lo = circles[ts.indexOf(Math.min(...ts))], hi = circles[ts.indexOf(Math.max(...ts))];
        const mid = lo.c.map((v, k) => (v + hi.c[k]) / 2);
        const dia = (circles[0].r * 2).toFixed(2);
        push({ id: 'f' + i, name: `Cylinder Ø${dia}: axis centre`, origin: mid, z: n, r: circles[0].r });
        // end centres point out of the cylinder (like the face of a hole's rim), so face-to-face mates need no flip
        for (const cc of circles) {
          const out = sub(cc.c, mid), len = Math.hypot(...out);
          push({ id: `f${i}e${cc.j}`, name: `Cylinder Ø${dia}: end centre`, origin: cc.c, z: len > 1e-6 ? norm(out) : n, edge: cc.j, r: cc.r });
        }
      }
    });
    // face-less circle centres, for mates saved before per-face connectors existed
    const seen = new Set();
    shape.edges.forEach((e, j) => {
      if (e.geomType !== 'CIRCLE') return;
      const p0 = e.pointAt(0), p1 = e.pointAt(0.33), p2 = e.pointAt(0.66);
      const cc = circleCenter([p0.x, p0.y, p0.z], [p1.x, p1.y, p1.z], [p2.x, p2.y, p2.z]);
      if (!cc) return;
      const k = cc.c.map((v) => v.toFixed(3)).join();
      if (seen.has(k)) return;
      seen.add(k);
      out.push({ id: 'e' + j, name: `Circle centre Ø${(cc.r * 2).toFixed(2)}`, origin: cc.c, z: cc.n, x: perp(cc.n), edge: j, r: cc.r, legacy: true });
    });
  } catch { /* connectors are best effort */ }
  return out;
}
const vec = (p) => [p.x, p.y, p.z];
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const sub = (a, b) => a.map((v, i) => v - b[i]);
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(...a) || 1; return a.map((v) => v / l); };
function perp(z) { const t = Math.abs(z[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]; return norm(cross(cross(z, t), z)); }
function circleCenter(a, b, c) {
  const ab = sub(b, a), ac = sub(c, a), n = cross(ab, ac), n2 = dot(n, n);
  if (n2 < 1e-12) return null;
  const t = add3(mul3(cross(n, ab), dot(ac, ac)), mul3(cross(ac, n), dot(ab, ab)));
  const off = mul3(t, 1 / (2 * n2));
  return { c: add3(a, off), r: Math.hypot(...off), n: norm(n) };
}

// ---------- STEP import ----------
/**
 * Reads a STEP file into its distinct solids, each in its own coordinates (mm), plus every placed
 * copy of them. Names, colours and the assembly tree come from the file's text (stepStructure.js);
 * each solid is then translated on its own, so repeated parts (bolts, nuts) are read once.
 * Returns { solids: Map(partId -> {shape, name, color}), occurrences: [{part, T, path}], assembly, rootName }.
 * Files the structure reader cannot follow fall back to one part per solid, in file coordinates.
 */
export function readStep(bytes) {
  const oc = R.getOC();
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let st = null;
  try { st = stepStructure(new TextDecoder('latin1').decode(data)); } catch { st = null; }
  const path = `/rs-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}.step`;
  oc.FS.writeFile(path, data);
  const reader = new oc.STEPControl_Reader();
  try {
    const status = reader.ReadFile(path);
    if (status !== oc.IFSelect_ReturnStatus.IFSelect_RetDone) throw new Error('Could not read this STEP file');
    const solids = new Map();
    if (st && st.solids.length) {
      for (const s of st.solids) {
        try {
          reader.ClearShapes();
          const progress = new oc.Message_ProgressRange();
          const n = reader.TransferList(reader.GiveList('#' + s.id, ''), progress);
          progress.delete();
          if (!n) continue;
          solids.set('s' + s.id, { shape: R.cast(reader.OneShape()), name: s.name, color: s.color });
        } catch { /* skip a solid OpenCascade cannot translate */ }
      }
    }
    if (solids.size) {
      const occurrences = st.occurrences.filter((o) => solids.has('s' + o.solid)).map((o) => ({ part: 's' + o.solid, T: o.T, path: o.path }));
      return { solids, occurrences, assembly: st.assembly, rootName: st.rootName };
    }
    // fallback: the whole file, one part per solid, as laid out in the file
    reader.ClearShapes();
    reader.TransferRoots(new oc.Message_ProgressRange());
    const shape = R.cast(reader.OneShape());
    let list = [];
    try { list = shape.solids; } catch { list = []; }
    if (!list.length) list = [shape];
    const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    list.forEach((sh, i) => solids.set('p' + i, { shape: sh, name: null, color: null }));
    return { solids, occurrences: list.map((_, i) => ({ part: 'p' + i, T: I, path: [] })), assembly: false, rootName: null };
  } finally {
    try { oc.FS.unlink(path); } catch { /* gone */ }
    reader.delete();
  }
}

/**
 * Meshes a STEP file for the app: { parts: MeshPart[] (distinct solids, own coordinates, with colour),
 * occurrences, assembly, rootName }. Unnamed solids are called after the file.
 */
export function importStep(bytes, fileName = 'Imported') {
  const read = readStep(bytes);
  const result = meshStep(read, fileName);
  for (const s of read.solids.values()) try { s.shape.delete(); } catch { /* already freed */ }
  return result;
}

/** importStep() for a file already read with readStep(); the solids are kept. */
export function meshStep(read, fileName = 'Imported') {
  const base = String(fileName).replace(/\.(step|stp)$/i, '');
  const entries = [...read.solids.entries()];
  const parts = entries.map(([id, s], i) => {
    const m = meshShape(s.shape, id, s.name || (entries.length === 1 ? base : `${base} ${i + 1}`));
    if (s.color) m.color = s.color;
    return m;
  });
  return { parts, occurrences: read.occurrences, assembly: read.assembly, rootName: read.rootName || base };
}

/** A shape moved by a column-major 4x4 rigid transform (mm). */
export function placeShape(shape, T) {
  const oc = R.getOC();
  const t = new oc.gp_Trsf();
  t.SetValues(T[0], T[4], T[8], T[12], T[1], T[5], T[9], T[13], T[2], T[6], T[10], T[14]);
  const loc = new oc.TopLoc_Location(t);
  const moved = R.cast(shape.wrapped.Moved(loc, false));
  t.delete();
  loc.delete();
  return moved;
}

/** Bodies an Import feature adds: every placed copy of every solid, named like the file's parts. */
function importBodies(f, data) {
  if (!data) throw new Error('The imported file is not loaded. Import it again.');
  const count = new Map();
  const out = [];
  for (const o of data.occurrences) {
    const s = data.solids.get(o.part);
    if (!s) continue;
    if (f.parts && !f.parts.includes(o.part)) continue;
    const k = (count.get(o.part) || 0) + 1;
    count.set(o.part, k);
    const total = data.occurrences.filter((x) => x.part === o.part).length;
    const name = (s.name || 'Part') + (total > 1 ? ` <${k}>` : '');
    out.push({ id: `${f.id}:${o.part}${k > 1 ? '#' + k : ''}`, name, shape: placeShape(s.shape.clone(), o.T), color: s.color });
  }
  if (!out.length) throw new Error('The imported file has no solids');
  return out;
}

// ---------- STEP export ----------
const hex = (c) => '#' + c.map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('');
/** STEP file (mm) of the given parts, each a named solid with its colour (the app's part colour if it has none). */
export async function exportStepBytes(bodies) {
  if (!bodies.length) throw new Error('Nothing to export');
  const blob = R.exportSTEP(bodies.map((b) => ({ shape: b.shape, name: b.name, color: b.color ? hex(b.color) : '#b4c3d6' })), { unit: 'MM', modelUnit: 'MM' });
  return new Uint8Array(await blob.arrayBuffer());
}

// wasm: a URL string, or bytes already fetched (so the page can show download progress)
export async function init(opencascade, wasm) {
  const opts = typeof wasm === 'string' ? { locateFile: () => wasm } : {
    instantiateWasm(imports, done) {
      WebAssembly.instantiate(wasm, imports).then((r) => done(r.instance, r.module));
      return {};
    },
  };
  const oc = await opencascade(opts);
  R.setOC(oc);
  return oc;
}
