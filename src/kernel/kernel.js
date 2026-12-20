// RobShape modeling kernel: replays a Part Studio's feature history with Replicad (OpenCascade),
// meshes parts for the viewport, and imports STEP files.
// Framework-free. Runs inside worker.js, or directly in Node for tests (see scripts/kernel-test.mjs).
import * as R from 'replicad';
import { PLANES } from './planes.js';
import { arcPoint, entityEnds, fitEdge, sampleEntity, splineBeziers } from './sketchGeom.js';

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
  let d = R.draw(pr.start);
  pr.chain.forEach(({ e, rev }, i) => {
    const [a, b] = entityEnds(e);
    const end = rev ? a : b;
    const last = i === pr.chain.length - 1;
    if (e.t === 'line') { if (!last) d = d.lineTo(end); }
    else if (e.t === 'arc') d = d.threePointsArcTo(end, arcPoint(e, 0.5));
    else if (e.t === 'spline') {
      let segs = splineBeziers(e.pts);
      if (rev) segs = segs.reverse().map(([p0, c1, c2, p3]) => [p3, c2, c1, p0]);
      for (const [, c1, c2, p3] of segs) d = d.cubicBezierCurveTo(p3, c1, c2);
    }
  });
  return d.close();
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
export function rebuild(features, { upTo = features.length } = {}) {
  const bodies = []; // {id, name, shape}
  const status = {};
  const byId = Object.fromEntries(features.map((f) => [f.id, f]));
  const frames = {}; // sketch id -> frame, resolved when the sketch replays
  for (let fi = 0; fi < Math.min(upTo, features.length); fi++) {
    const f = features[fi];
    if (f.suppressed) { status[f.id] = { ok: true, suppressed: true }; continue; }
    try {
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
      if (f.type === 'plane') {
        if (!PLANES[f.base]) throw new Error('Pick a base plane');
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
          const sel = idxs.map((i) => all[i]).filter(Boolean);
          if (sel.length !== idxs.length) throw new Error('Edge reference lost (part changed)');
          const cfg = (e) => (sel.some((s) => s.isSame(e)) ? r : null);
          body.shape = f.type === 'fillet' ? body.shape.fillet(cfg) : body.shape.chamfer(cfg);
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
          body.shape = body.shape.shell({ thickness: f.outward ? t : -t, filter: { find: () => sel } });
        }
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
      }
      status[f.id] = { ok: true };
    } catch (err) {
      // OpenCascade throws bare WebAssembly exceptions with no message.
      status[f.id] = { ok: false, error: err instanceof Error ? err.message : 'The geometry kernel could not build this. Try other references or sizes.' };
    }
  }
  return { bodies, status };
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

function applyOp(bodies, tool, f) {
  const op = f.op || 'new';
  if (op === 'new' || !bodies.length) {
    if (op === 'remove' || op === 'intersect') throw new Error('Nothing to ' + op + ' from');
    bodies.push({ id: f.id, name: f.partName || 'Part ' + (bodies.length + 1), shape: tool });
  } else if (op === 'add') {
    const b = bodies[bodies.length - 1];
    b.shape = b.shape.fuse(tool);
  } else if (op === 'remove') {
    for (const b of bodies) b.shape = b.shape.cut(tool.clone());
  } else if (op === 'intersect') {
    const b = bodies[bodies.length - 1];
    b.shape = b.shape.intersect(tool);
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
  return bodies.map((b) => meshShape(b.shape, b.id, b.name));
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
    connectors: connectorsOf(shape),
  };
}

// Mate-connector candidates: part origin, planar face centres (Z = outward normal),
// circular edge centres (Z = circle axis). `face` is the face index a connector sits on, when known.
function connectorsOf(shape) {
  const out = [{ id: 'origin', name: 'Part origin', origin: [0, 0, 0], z: [0, 0, 1], x: [1, 0, 0] }];
  try {
    shape.faces.forEach((f, i) => {
      if (f.geomType !== 'PLANE') return;
      const c = f.center, n = f.normalAt(c);
      const z = [n.x, n.y, n.z];
      out.push({ id: 'f' + i, name: 'Face ' + i, origin: [c.x, c.y, c.z], z, x: perp(z), face: i });
    });
    const seen = new Set();
    shape.edges.forEach((e, i) => {
      if (e.geomType !== 'CIRCLE') return;
      const p0 = e.pointAt(0), p1 = e.pointAt(0.33), p2 = e.pointAt(0.66);
      const cc = circleCenter([p0.x, p0.y, p0.z], [p1.x, p1.y, p1.z], [p2.x, p2.y, p2.z]);
      if (!cc) return;
      const k = cc.c.map((v) => v.toFixed(3)).join();
      if (seen.has(k)) return;
      seen.add(k);
      out.push({ id: 'e' + i, name: 'Circle ' + i + ' (r ' + cc.r.toFixed(2) + ')', origin: cc.c, z: cc.n, x: perp(cc.n), edge: i });
    });
  } catch { /* connectors are best effort */ }
  return out;
}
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
 * Reads a STEP file and returns one meshed part per solid, in the file's own coordinates (mm),
 * so an imported assembly keeps its layout. Shapes with no solids (surfaces only) come in as one part.
 */
export async function importStep(bytes, fileName = 'Imported') {
  const shape = await R.importSTEP(new Blob([bytes]));
  const base = String(fileName).replace(/\.(step|stp)$/i, '');
  let solids = [];
  try { solids = shape.solids; } catch { solids = []; }
  const list = solids.length ? solids : [shape];
  const parts = list.map((s, i) => meshShape(s, 'p' + i, list.length === 1 ? base : `${base} ${i + 1}`));
  for (const s of list) if (s !== shape) try { s.delete(); } catch { /* already freed */ }
  try { shape.delete(); } catch { /* already freed */ }
  return parts;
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
