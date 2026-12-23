// Mates that stay attached when their part is edited.
//
// A mate points at a connector by id (`f3e7`: circle 7 seen from face 3), and OpenCascade numbers faces and
// edges afresh on every rebuild. So each reference to a Part Studio part also carries a signature of the
// connector it means (ConnSig in model/document.ts), and is matched against the part as it is now, the way
// features find their faces and edges (kernel/refs.js): the same connector when it still fits, otherwise the
// best-fitting one of the same kind, provided nothing else comes close. When there is no good match the
// reference is lost and the mate reports "Missing item" instead of jumping to another face.
//
// Matching happens on every lookup, so an assembly is always solved with the right connectors.
// updateMateRefs() writes new ids and signatures back into the document.
import * as THREE from 'three';
import { logRatio, score } from '../kernel/refMatch.js';
import type { Connector, MeshPart } from '../kernel/types';
import type { Assembly, ConnSig, Instance, MateConnector, MateRef, RefSig, RsDocument } from '../model/document';

/** A match must score below ACCEPT and be clear of the runner-up; further moves need a wider gap. */
const ACCEPT = 0.4;
const MARGIN = 0.04;
const ACCEPT_FAR = 1.0;
const MARGIN_FAR = 0.3;
/** Below this nothing moved: the old id still means the same connector. */
const SAME = 1e-4;
/** Two connectors at the same place (mm). */
const COINCIDENT = 1e-3;
const NEIGHBOURS = 24;

type V3 = [number, number, number];
const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const dist = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const r6 = (a: number[]) => a.map((v) => +v.toFixed(6) + 0);

function kindOf(id: string): ConnSig['k'] | null {
  if (/^f\d+$/.test(id)) return 'c';
  if (/^f\d+e\d+$/.test(id)) return 'e';
  if (/^f\d+m\d+$/.test(id)) return 'm';
  if (/^f\d+p\d+[se]$/.test(id)) return 'p';
  if (/^e\d+$/.test(id)) return 'x';
  return null; // origin: always there
}
/** Connectors on an axis, whose Z may come out either way round after a rebuild. */
const twoWay = (k: ConnSig['k'], face: { k: string } | null | undefined) => k === 'x' || (k === 'c' && face?.k === 'CYLINDRE');

// ---- per-mesh data, kept while the mesh lives (a rebuild makes new meshes) ----
interface Cache { byId: Map<string, Connector>; faces: Map<number, RefSig>; found: WeakMap<ConnSig, Connector | null> }
const caches = new WeakMap<MeshPart, Cache>();
function cacheOf(mesh: MeshPart) {
  let c = caches.get(mesh);
  if (!c) caches.set(mesh, (c = { byId: new Map(mesh.connectors.map((x) => [x.id, x])), faces: new Map(), found: new WeakMap() }));
  return c;
}
const rel = (mesh: MeshPart, p: number[]) => p.map((v, i) => (v - mesh.box!.lo[i]) / mesh.box!.size[i]);
/** Signature of the face a connector is on, from that face's own connector (its centre or axis). */
function faceSig(mesh: MeshPart, c: Connector): RefSig | undefined {
  if (c.face === undefined) return undefined;
  const { faces, byId } = cacheOf(mesh);
  let s = faces.get(c.face);
  const f = s ? undefined : byId.get('f' + c.face);
  if (f) {
    const k = mesh.faceKinds?.[c.face] ?? 'PLANE';
    s = { k, p: r6(f.origin), m: r6(rel(mesh, f.origin)), ...(k === 'PLANE' ? { n: r6(f.z) } : { d: r6(f.z), r: +f.r!.toFixed(6) }) };
    faces.set(c.face, s);
  }
  return s;
}

/** Signature of a connector, or undefined when it needs none (the part origin, imported files). */
export function connSig(mesh: MeshPart, c: Connector): ConnSig | undefined {
  const k = kindOf(c.id);
  if (!k || !mesh.box) return undefined;
  const f = faceSig(mesh, c);
  const near: { p: number[]; d: number }[] = [];
  for (const o of mesh.connectors) {
    if (kindOf(o.id) !== k) continue;
    const g = faceSig(mesh, o);
    if (g?.k !== f?.k || (g?.n && f?.n && dot(g.n as number[], f.n as number[]) < 0.99)) continue;
    const d = dist(o.origin, c.origin);
    if (d < COINCIDENT || near.some((n) => dist(n.p, o.origin) < COINCIDENT)) continue;
    if (near.length === NEIGHBOURS && d >= near[NEIGHBOURS - 1].d) continue;
    near.push({ p: o.origin, d });
    near.sort((a, b) => a.d - b.d);
    near.length = Math.min(near.length, NEIGHBOURS);
  }
  return {
    k, p: r6(c.origin), m: r6(rel(mesh, c.origin)), z: r6(c.z),
    ...(c.r !== undefined ? { r: +c.r.toFixed(6) } : {}),
    ...(f ? { f } : {}),
    ...(near.length ? { o: near.map((n) => r6(n.p)) } : {}),
  };
}

function connScore(mesh: MeshPart, s: ConnSig, c: Connector) {
  const f = faceSig(mesh, c);
  let v = 0;
  if (s.f) v += score(s.f, f, mesh.box!.diag) * 0.5;
  if (v === Infinity) return v;
  const da = dist(c.origin, s.p) / mesh.box!.diag, dm = dist(rel(mesh, c.origin), s.m);
  v += Math.min(da, dm) * 2 + Math.max(da, dm) * 0.5;
  const along = dot(c.z, s.z);
  v += 1 - (twoWay(s.k, f) ? Math.abs(along) : along);
  if (s.r !== undefined && c.r !== undefined) v += logRatio(c.r, s.r) * 0.5;
  return v;
}

/** The connector with its Z the way round it was when it was picked. */
function oriented(mesh: MeshPart, s: ConnSig, c: Connector): Connector {
  if (!twoWay(s.k, faceSig(mesh, c)) || dot(c.z, s.z) >= 0) return c;
  return { ...c, z: c.z.map((v) => -v + 0) as V3 };
}

/** The connector a reference means on the part as it is now, or undefined when it is gone. */
export function findConnector(mesh: MeshPart, id: string, s?: ConnSig): Connector | undefined {
  const cache = cacheOf(mesh);
  const old = cache.byId.get(id);
  if (!s || !mesh.box) return old;
  const hit = cache.found.get(s);
  if (hit !== undefined) return hit ?? undefined;
  const found = search(mesh, old, s);
  cache.found.set(s, found);
  return found ?? undefined;
}

function search(mesh: MeshPart, old: Connector | undefined, s: ConnSig): Connector | null {
  if (old && kindOf(old.id) === s.k && connScore(mesh, s, old) < SAME) return oriented(mesh, s, old);
  const list: { c: Connector; v: number }[] = [];
  let inPlace: Connector | null = null;
  for (const c of mesh.connectors) {
    if (kindOf(c.id) !== s.k) continue;
    // exactly where one of its neighbours was: that is the neighbour, not this one
    if (s.o?.some((p) => dist(p, c.origin) < COINCIDENT)) continue;
    if (!inPlace && dist(s.p, c.origin) < COINCIDENT && dot(c.z, s.z) > 0.9999) inPlace = c;
    const v = connScore(mesh, s, c);
    if (v <= ACCEPT_FAR + MARGIN_FAR) list.push({ c, v });
  }
  list.sort((a, b) => a.v - b.v);
  const best = list[0];
  if (!best) return inPlace;
  // concentric circles, or a corner listed by either of its edges, give the same frame: no ambiguity
  const next = list.find((x) => dist(x.c.origin, best.c.origin) > COINCIDENT || Math.abs(dot(x.c.z, best.c.z)) < 0.9999)?.v ?? Infinity;
  const clear = next - best.v >= MARGIN || best.v <= next * 0.4;
  const ok = (best.v <= ACCEPT && clear) || (best.v <= ACCEPT_FAR && next - best.v >= MARGIN_FAR);
  if (ok) return oriented(mesh, s, best.c);
  // its face changed too much to be sure (split, or merged with another), but there is still a point of this kind
  // exactly here and nothing else that fits: the mate can stay where it is
  const other = list.find((x) => dist(x.c.origin, s.p) > COINCIDENT)?.v ?? Infinity;
  return inPlace && other > ACCEPT ? inPlace : null;
}

// ---- fixed frames (mates imported from Onshape) ----
type Frame = NonNullable<MateConnector['frame']>;

/** The connector of the part that a fixed frame sits on, if any. */
function anchorFor(mesh: MeshPart, frame: Frame): MateConnector['anchor'] {
  let best: Connector | null = null;
  for (const c of mesh.connectors) {
    if (!kindOf(c.id) || c.legacy || dist(c.origin, frame.origin) > COINCIDENT || Math.abs(dot(c.z, frame.z)) < 0.9999) continue;
    // a hole's rim belongs to a flat face and to the cylinder: take the flat face
    if (!best || (faceSig(mesh, best)?.k !== 'PLANE' && faceSig(mesh, c)?.k === 'PLANE')) best = c;
  }
  const s = best && connSig(mesh, best);
  return best && s ? { conn: best.id, s } : undefined;
}

/** A fixed frame, moved along with the connector it sits on. Without an anchor, or when that is gone, it stays put. */
export function frameNow(mesh: MeshPart | null, mc: MateConnector): Frame {
  const { frame, anchor } = mc as { frame: Frame; anchor?: MateConnector['anchor'] };
  const c = mesh && anchor && findConnector(mesh, anchor.conn, anchor.s);
  if (!c || (dist(c.origin, anchor.s.p) < 1e-6 && dot(c.z, anchor.s.z) > 1 - 1e-9)) return frame;
  const turn = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(...(anchor.s.z as V3)).normalize(), new THREE.Vector3(...c.z).normalize());
  const v = (a: number[]) => new THREE.Vector3(...(a as V3)).applyQuaternion(turn).toArray() as V3;
  const from = v(frame.origin.map((x, i) => x - anchor.s.p[i]));
  return { origin: r6(from.map((x, i) => x + c.origin[i])) as V3, z: v(frame.z), x: v(frame.x) };
}

// ---- writing back ----
/** What the assembly knows about a part right now. */
export interface PartNow {
  mesh: MeshPart | null;
  /** the mesh was built from the Part Studio as it is in the document now */
  current?: boolean;
  /**
   * every feature is built: nothing rolled back, suppressed or failed. Otherwise the part may only be missing
   * geometry for a moment, so references are matched but the document keeps what they were.
   */
  complete?: boolean;
}

/**
 * The document with every mate reference updated to its part as it is now (first signatures, new ids), or
 * null when nothing changed. Lost references are left alone, so they come back when the edit is undone.
 */
export function updateMateRefs(doc: RsDocument, partOf: (inst: Instance) => PartNow | undefined): RsDocument | null {
  let changed = false;
  const tabs = doc.tabs.map((t) => {
    if (t.kind !== 'assembly') return t;
    const next = updateAssembly(t, partOf);
    if (next !== t) changed = true;
    return next;
  });
  return changed ? { ...doc, tabs } : null;
}

function updateAssembly(asm: Assembly, partOf: (inst: Instance) => PartNow | undefined): Assembly {
  const insts = new Map(asm.instances.map((i) => [i.id, i]));
  const at = (id: string) => {
    const inst = insts.get(id);
    const now = inst && partOf(inst);
    return now?.mesh?.box && now.current ? { mesh: now.mesh, complete: !!now.complete } : null;
  };
  /** new {conn, s} for a reference, or null to leave it */
  const update = (instId: string, id: string, s?: ConnSig) => {
    const now = at(instId);
    if (!now || !kindOf(id) || (s && !now.complete)) return null;
    const c = findConnector(now.mesh, id, s);
    if (!c || (s && c.id === id && connScore(now.mesh, s, c) < SAME)) return null;
    const sig = connSig(now.mesh, c);
    return sig ? { conn: c.id, s: sig } : null;
  };
  let changed = false;
  const side = (r: MateRef): MateRef => {
    const u = r?.inst && !r.conn.startsWith('mc:') ? update(r.inst, r.conn, r.s) : null;
    if (!u) return r;
    changed = true;
    return { ...r, ...u };
  };
  const mates = asm.mates.map((m) => {
    const a = side(m.a), b = side(m.b);
    return a === m.a && b === m.b ? m : { ...m, a, b };
  });
  const connectors = (asm.connectors ?? []).map((mc) => {
    if (!mc.frame) {
      const u = update(mc.inst, mc.base, mc.s);
      if (!u) return mc;
      changed = true;
      return { ...mc, base: u.conn, s: u.s };
    }
    const now = at(mc.inst);
    if (!now) return mc;
    if (!mc.anchor) {
      const anchor = anchorFor(now.mesh, mc.frame);
      if (!anchor) return mc;
      changed = true;
      return { ...mc, anchor };
    }
    const u = update(mc.inst, mc.anchor.conn, mc.anchor.s);
    if (!u) return mc;
    changed = true;
    return { ...mc, frame: frameNow(now.mesh, mc), anchor: u };
  });
  return changed ? { ...asm, mates, connectors } : asm;
}
