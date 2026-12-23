// Where the drag handle of the feature being edited goes, and what dragging it sets. UI-free: DragHandle.tsx draws it.
import * as THREE from 'three';
import { sampleEntity } from '../kernel/sketchGeom.js';
import type { Frame, MeshPart, RebuildResult } from '../kernel/types';
import { shellOutward, type EdgeRef, type FaceRef, type Feature, type SketchFeature } from '../model/document';
import { planeFrame, sketchFrameOf } from './geometry';

type V3 = THREE.Vector3;
const v3 = (a: readonly number[]) => new THREE.Vector3(a[0], a[1], a[2]);

interface Base {
  /** the field it changes, and that field's label in the dialog */
  field: string;
  label: string;
  /** the value now: signed where dragging through zero turns the feature round */
  value: number;
  min?: number;
  max?: number;
  /** zero builds nothing, so the handle steps over it */
  noZero?: boolean;
  /** what a dragged value changes in the feature */
  patch: (value: number) => Partial<Feature>;
}
/** An arrow: its tip is `value * scale` mm along dir from `at`. */
export interface ArrowHandle extends Base { kind: 'arrow'; at: V3; dir: V3; scale: number }
/** Turns `at` round an axis by `value` degrees. */
export interface TurnHandle extends Base { kind: 'turn'; at: V3; origin: V3; axis: V3 }
export type Handle = ArrowHandle | TurnHandle;

/** Middle of a sketch's outline, in the sketch plane. */
function middleOf(sk: SketchFeature): [number, number] | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const e of sk.ents) {
    if (e.construction) continue;
    for (const [x, y] of sampleEntity(e) as [number, number][]) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  }
  return x0 <= x1 ? [(x0 + x1) / 2, (y0 + y1) / 2] : null;
}
const inWorld = (f: Frame, p: readonly number[]) => v3(f.o).addScaledVector(v3(f.x), p[0]).addScaledVector(v3(f.y), p[1]);

const corner = (m: MeshPart, vertex: number) => new THREE.Vector3().fromArray(m.vertices, vertex * 3);
function triangle(m: MeshPart, i: number): [V3, V3, V3] {
  return [corner(m, m.triangles[i]), corner(m, m.triangles[i + 1]), corner(m, m.triangles[i + 2])];
}
const normalOf = ([a, b, c]: [V3, V3, V3]) => b.clone().sub(a).cross(c.clone().sub(a)).normalize();

type EdgeSpot = { at: V3; out: V3 } | null;
// looking through every triangle is slow on a big part, and a drag asks again for each move
const edgeSpots = new WeakMap<MeshPart, Map<number, EdgeSpot>>();
function edgeSpot(m: MeshPart, e: number): EdgeSpot {
  let known = edgeSpots.get(m);
  if (!known) edgeSpots.set(m, (known = new Map()));
  if (!known.has(e)) known.set(e, findEdgeSpot(m, e));
  return known.get(e)!;
}
/** Middle of an edge and the way out of the part there, between its two faces. */
function findEdgeSpot(m: MeshPart, e: number): EdgeSpot {
  const line = m.edges[e];
  if (!line?.length) return null;
  const k = Math.floor(line.length / 12) * 6;
  const a = v3([line[k], line[k + 1], line[k + 2]]), b = v3([line[k + 3], line[k + 4], line[k + 5]]);
  const near = a.distanceTo(b) * 1e-3 + 1e-4;
  const out = new THREE.Vector3();
  for (let i = 0; i < m.triangles.length; i += 3) {
    const t = triangle(m, i);
    if (t.some((p) => p.distanceTo(a) < near) && t.some((p) => p.distanceTo(b) < near)) out.add(normalOf(t));
  }
  const at = a.add(b).multiplyScalar(0.5);
  if (out.length() < 0.1) {
    if (!m.box) return null;
    out.copy(at).sub(v3(m.box.lo).addScaledVector(v3(m.box.size), 0.5));
  }
  return { at, out: out.normalize() };
}

/** Middle of the longest straight piece of a face's outline and the way into the face from there. */
function rimSpot(m: MeshPart, f: number): { at: V3; into: V3 } | null {
  const g = m.faceGroups.find((x) => x.faceId === f);
  if (!g) return null;
  // an outline piece belongs to one triangle of the face, an inner one to two
  const sides = new Map<string, { a: V3; b: V3; tip: V3 } | null>();
  const key = (p: V3) => p.toArray().map((x) => Math.round(x * 1e4)).join();
  for (let i = g.start; i < g.start + g.count; i += 3) {
    const t = triangle(m, i);
    for (let s = 0; s < 3; s++) {
      const a = t[s], b = t[(s + 1) % 3], id = [key(a), key(b)].sort().join('|');
      sides.set(id, sides.has(id) ? null : { a, b, tip: t[(s + 2) % 3] });
    }
  }
  let best: { a: V3; b: V3; tip: V3 } | null = null;
  for (const s of sides.values()) if (s && (!best || s.a.distanceTo(s.b) > best.a.distanceTo(best.b))) best = s;
  if (!best) return null;
  const along = best.b.clone().sub(best.a).normalize();
  const into = best.tip.clone().sub(best.a);
  into.addScaledVector(along, -into.dot(along)).normalize();
  return { at: best.a.clone().add(best.b).multiplyScalar(0.5), into };
}

/** Middle of a face and its normal there: the centre of a flat one, a point on a round one. */
function faceSpot(m: MeshPart, f: number): { at: V3; out: V3 } | null {
  const c = m.connectors.find((k) => k.id === 'f' + f) ?? m.connectors.find((k) => k.face === f);
  if (c && m.faceKinds?.[f] === 'PLANE') return { at: v3(c.origin), out: v3(c.z).normalize() };
  const g = m.faceGroups.find((x) => x.faceId === f);
  if (!g) return null;
  const t = triangle(m, g.start + Math.floor(g.count / 6) * 3);
  return { at: t[0].clone().add(t[1]).add(t[2]).divideScalar(3), out: normalOf(t) };
}

const AXES = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] } as const;

/** `parts` is the model on screen: for features picked on geometry, the one before the feature. */
export function handleFor(d: Feature, features: Feature[], result: RebuildResult | null, parts: MeshPart[]): Handle | null {
  const partOf = (r: EdgeRef | FaceRef | undefined) => parts.find((p) => p.id === r?.b);
  switch (d.type) {
    case 'extrude': {
      const sk = features.find((f): f is SketchFeature => f.type === 'sketch' && f.id === d.sketch);
      const frame = sk && sketchFrameOf(sk, features, result, parts), mid = sk && middleOf(sk);
      if (!frame || !mid) return null;
      const base = { kind: 'arrow' as const, field: 'depth', label: 'Depth', at: inWorld(frame, mid), dir: v3(frame.n), noZero: true };
      if (d.symmetric) return { ...base, scale: 0.5, value: Math.abs(d.depth), min: 0, patch: (v) => ({ depth: v }) };
      return { ...base, scale: 1, value: d.flip ? -d.depth : d.depth, patch: (v) => ({ depth: Math.abs(v), flip: v < 0 }) };
    }
    case 'revolve': {
      const sk = features.find((f): f is SketchFeature => f.type === 'sketch' && f.id === d.sketch);
      const frame = sk && sketchFrameOf(sk, features, result, parts), mid = sk && middleOf(sk);
      if (!frame || !mid) return null;
      const line = sk.ents.find((e) => e.id === d.axis);
      const [a, b] = d.axis === 'x' ? [[0, 0], [1, 0]] : d.axis === 'y' ? [[0, 0], [0, 1]] : line?.t === 'line' ? line.p! : [];
      if (!a || !b) return null;
      const from = inWorld(frame, a), axis = inWorld(frame, b).sub(from).normalize(), at = inWorld(frame, mid);
      const origin = from.addScaledVector(axis, at.clone().sub(from).dot(axis));
      if (at.distanceTo(origin) < 1e-3) return null;
      return { kind: 'turn', field: 'angle', label: 'Angle', at, origin, axis, value: d.angle || 360, min: d.angle < 0 ? -360 : 0, max: d.angle < 0 ? 0 : 360, noZero: true, patch: (v) => ({ angle: v }) };
    }
    case 'fillet':
    case 'chamfer': {
      const ref = d.edges.at(-1), m = partOf(ref), s = m && edgeSpot(m, ref!.e);
      return s ? { kind: 'arrow', field: 'radius', label: d.type === 'fillet' ? 'Radius' : 'Distance', at: s.at, dir: s.out, scale: 1, value: d.radius, min: 0, noZero: true, patch: (v) => ({ radius: v }) } : null;
    }
    case 'shell': {
      const ref = d.faces.at(-1), m = partOf(ref), s = m && rimSpot(m, ref!.f);
      return s ? { kind: 'arrow', field: 'thickness', label: 'Thickness', at: s.at, dir: shellOutward(d) ? s.into.negate() : s.into, scale: 1, value: d.thickness, min: 0, noZero: true, patch: (v) => ({ thickness: v }) } : null;
    }
    case 'moveFace': {
      const ref = d.faces[0], m = partOf(ref), s = m && faceSpot(m, ref.f);
      if (!s) return null;
      let dir = s.out;
      if (d.mode === 'translate') {
        if (d.dir && d.dir !== 'normal') dir = v3(AXES[d.dir]);
        if (d.flip) dir = dir.clone().negate();
      }
      return { kind: 'arrow', field: 'distance', label: 'Distance', at: s.at, dir, scale: 1, value: d.distance, noZero: true, patch: (v) => ({ distance: v }) };
    }
    case 'plane': {
      const f = planeFrame(d.base);
      return { kind: 'arrow', field: 'offset', label: 'Distance', at: v3(f.o), dir: v3(f.n), scale: 1, value: d.offset, patch: (v) => ({ offset: v }) };
    }
    default:
      return null;
  }
}

/** A dragged value on a round step, within the handle's range and never at a useless zero. */
export function settle(h: Pick<Base, 'min' | 'max' | 'noZero' | 'value'>, raw: number, step: number): number {
  const v = Math.max(h.min ?? -Infinity, Math.min(h.max ?? Infinity, Math.round(raw / step) * step));
  if (h.noZero && Math.abs(v) < step / 2) return +((h.max === 0 || (h.min === undefined && raw < 0) ? -1 : 1) * step).toFixed(6);
  return +v.toFixed(6) + 0;
}

/** The nearest 1, 2 or 5 times a power of ten. */
export function niceStep(x: number) {
  const e = 10 ** Math.floor(Math.log10(x)), m = x / e;
  return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * e;
}
