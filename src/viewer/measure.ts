import * as THREE from 'three';
import type { MeshPart } from '../kernel/types';
import { faceOfTriangle } from './meshObject';
import type { Viewer } from './Viewer';
import { subscribeUnits } from '../model/units';

/** Pixels: how close the pointer must be to a vertex or centre point to snap to it, and to an edge. */
const SNAP_POINT_PX = 11;
const SNAP_EDGE_PX = 7;

export type SnapKind = 'vertex' | 'centre' | 'midpoint' | 'edge' | 'face' | 'circle';

/** A circular edge, arc or cylindrical face, in world space. */
export interface CircleInfo {
  centre: THREE.Vector3;
  /** unit axis of the circle (the cylinder axis for faces) */
  normal: THREE.Vector3;
  radius: number;
  /** the circle's own points, for drawing it */
  pts: THREE.Vector3[];
  /** arcs: the angle they sweep, degrees. Full circles and cylinders leave it out. */
  arcDeg?: number;
  source: 'edge' | 'cylinder';
}

/** Centre, radius and axis of a B-rep edge's polyline, when it is a circle or arc. */
export function circleOfPolyline(edge: Float32Array, W: THREE.Matrix4): Omit<CircleInfo, 'source'> | null {
  const pts: THREE.Vector3[] = [];
  for (let i = 0; i + 5 < edge.length; i += 6) pts.push(new THREE.Vector3().fromArray(edge, i).applyMatrix4(W));
  if (edge.length >= 6) pts.push(new THREE.Vector3().fromArray(edge, edge.length - 3).applyMatrix4(W));
  if (pts.length < 3) return null;
  const closed = pts[0].distanceTo(pts[pts.length - 1]) < 1e-6;
  const n = closed ? pts.length - 1 : pts.length;
  const a = pts[0], b = pts[Math.floor(n / 3)], c = pts[Math.floor((2 * n) / 3)];
  const ab = b.clone().sub(a), ac = c.clone().sub(a);
  const nrm = ab.clone().cross(ac);
  const n2 = nrm.lengthSq();
  if (n2 < 1e-12) return null;
  const off = nrm.clone().cross(ab).multiplyScalar(ac.lengthSq()).add(ac.clone().cross(nrm).multiplyScalar(ab.lengthSq())).multiplyScalar(1 / (2 * n2));
  const centre = a.clone().add(off);
  const radius = pts.reduce((s, p) => s + p.distanceTo(centre), 0) / pts.length;
  const normal = nrm.normalize();
  let arcDeg: number | undefined;
  if (!closed) {
    // sum the turns between neighbouring points, so arcs over 180° come out right
    let ang = 0;
    for (let i = 1; i < pts.length; i++) ang += pts[i - 1].clone().sub(centre).angleTo(pts[i].clone().sub(centre));
    arcDeg = THREE.MathUtils.radToDeg(ang);
    if (arcDeg > 359.9) arcDeg = undefined;
  }
  return { centre, normal, radius, pts, arcDeg };
}

const polylineLength = (edge: Float32Array, W: THREE.Matrix4) => {
  let len = 0;
  const p = new THREE.Vector3(), q = new THREE.Vector3();
  for (let i = 0; i + 5 < edge.length; i += 6) len += p.fromArray(edge, i).applyMatrix4(W).distanceTo(q.fromArray(edge, i + 3).applyMatrix4(W));
  return len;
};

/** A picked point: where it is, what it snapped to, and the face normal when it sits on a flat face. */
export interface MeasurePoint {
  p: THREE.Vector3;
  kind: SnapKind;
  label: string;
  /** world normal of the flat face the point was picked on */
  planeNormal?: THREE.Vector3;
  /** kind 'circle': the picked circle, arc or cylinder (p is its centre) */
  circle?: CircleInfo;
  /** kind 'edge': length of the straight or curved edge the point sits on */
  edgeLength?: number;
}

/**
 * One result. With b null it is a single circle, arc or cylinder (a.circle): its radius and diameter.
 * Otherwise it is the distance from a to b, where a circle stands for its centre.
 */
export interface Measurement {
  id: number;
  a: MeasurePoint;
  b: MeasurePoint | null;
  distance: number;
  delta: THREE.Vector3;
  /** one end is a cylinder: shortest distance from the other point to its axis */
  axisDistance?: number;
  /** both points on parallel flat faces: distance between the faces along their normal */
  faceGap?: number;
  /** both points on flat faces that are not parallel: angle between the faces (degrees, 0..90) */
  faceAngle?: number;
}

export interface MeasureState {
  list: Measurement[];
  /** first point of the measurement being made */
  first: MeasurePoint | null;
  hover: MeasurePoint | null;
}

const COLOR_LINE = 0x1f5bc4;
const COLOR_DOT = 0x174aa3;
const COLOR_HOVER = 0xe08a00;
const AXIS_COLORS = [0xd64545, 0x2f9e44, 0x2b6fdb];

let dotTexture: THREE.Texture | null = null;
function roundDot() {
  if (dotTexture) return dotTexture;
  const c = document.createElement('canvas');
  c.width = c.height = 32;
  const g = c.getContext('2d')!;
  g.fillStyle = '#fff';
  g.beginPath();
  g.arc(16, 16, 13, 0, Math.PI * 2);
  g.fill();
  dotTexture = new THREE.CanvasTexture(c);
  return dotTexture;
}

/** Work out the numbers for two picked points. */
export function measureBetween(a: MeasurePoint, b: MeasurePoint, id = 0): Measurement {
  const delta = b.p.clone().sub(a.p);
  const out: Measurement = { id, a, b, distance: delta.length(), delta };
  const cyl = b.circle?.source === 'cylinder' ? b : a.circle?.source === 'cylinder' ? a : null;
  if (cyl && !(a.circle && b.circle)) {
    const other = cyl === a ? b : a;
    out.axisDistance = other.p.clone().sub(cyl.circle!.centre).cross(cyl.circle!.normal).length();
  }
  if (a.planeNormal && b.planeNormal) {
    const c = Math.abs(a.planeNormal.dot(b.planeNormal));
    if (c > 0.99999) out.faceGap = Math.abs(delta.dot(a.planeNormal));
    else out.faceAngle = THREE.MathUtils.radToDeg(Math.acos(Math.min(1, c)));
  }
  return out;
}

/**
 * Tape measure: click a point, then another; the distance between them shows in the view and the panel.
 * Clicking a circular edge, arc or cylindrical face measures its radius and diameter (as the second pick it
 * stands for its centre, and a cylinder also gives the distance to its axis). Points snap to vertices, circle and face centres and edge midpoints, then to edges, then the face itself.
 * Works on anything the viewer shows (Part Studio parts and assembly instances alike).
 */
export class MeasureTool {
  private state: MeasureState = { list: [], first: null, hover: null };
  private group = new THREE.Group();
  private labels: { el: HTMLDivElement; at: () => THREE.Vector3; beside: boolean }[] = [];
  private nextId = 1;
  private frame = () => this.placeLabels();
  private unsubUnits: () => void;

  constructor(
    private viewer: Viewer,
    private labelLayer: HTMLElement,
    private onChange: (s: MeasureState) => void,
  ) {
    this.group.renderOrder = 20;
    viewer.overlay.add(this.group);
    viewer.frameListeners.add(this.frame);
    viewer.tool = {
      hover: (e) => this.setHover(this.snap(e)),
      click: (e) => {
        this.pick(this.snap(e));
        return true;
      },
      leave: () => this.setHover(null),
    };
    viewer.setCursor('crosshair');
    viewer.sectionListeners.add(this.redrawOnSection);
    this.unsubUnits = subscribeUnits(() => this.update()); // labels follow the document unit
  }

  dispose() {
    if (this.viewer.tool) this.viewer.tool = null;
    this.viewer.setCursor('');
    this.viewer.frameListeners.delete(this.frame);
    this.viewer.sectionListeners.delete(this.redrawOnSection);
    this.unsubUnits();
    this.clearGraphics();
    this.viewer.overlay.remove(this.group);
  }

  get current() {
    return this.state;
  }

  clear() {
    this.state = { list: [], first: null, hover: this.state.hover };
    this.update();
  }

  remove(id: number) {
    this.state = { ...this.state, list: this.state.list.filter((m) => m.id !== id) };
    this.update();
  }

  /** Drop the half-made measurement (Esc). Returns false when there was none. */
  cancelFirst() {
    if (!this.state.first) return false;
    this.state = { ...this.state, first: null };
    this.update();
    return true;
  }

  /** Redraw labels (e.g. after the unit system changes). */
  refresh() {
    this.update();
  }

  private redrawOnSection = () => this.update();

  private pick(p: MeasurePoint | null) {
    if (!p) return;
    const { first } = this.state;
    if (!first && p.kind === 'circle') {
      // a circle, arc or cylinder on its own: its radius and diameter, straight away
      const m: Measurement = { id: this.nextId++, a: p, b: null, distance: 0, delta: new THREE.Vector3() };
      this.state = { ...this.state, list: [...this.state.list, m] };
    } else if (!first) this.state = { ...this.state, first: p };
    else {
      const m = measureBetween(first, p, this.nextId++);
      this.state = { ...this.state, first: null, list: [...this.state.list, m] };
    }
    this.update();
  }

  private setHover(h: MeasurePoint | null) {
    const old = this.state.hover;
    if (old === h || (old && h && old.p.equals(h.p) && old.kind === h.kind)) return;
    this.state = { ...this.state, hover: h };
    this.update();
  }

  /** The point under the pointer, snapped. */
  private snap(e: PointerEvent): MeasurePoint | null {
    const v = this.viewer;
    const hit = v.hitBody(e);
    const ray = v.ray(e).ray.clone();
    const rect = v.renderer.domElement.getBoundingClientRect();
    const mx = e.clientX - rect.left, my = e.clientY - rect.top;
    const hitPart = hit?.object.userData.part as MeshPart | undefined;
    const face = hit && hitPart ? faceOfTriangle(hitPart, hit.faceIndex) : -1;
    const flat = hitPart && face >= 0 && hitPart.faceKinds?.[face] === 'PLANE' && hit?.normal ? hit.normal.clone().normalize() : undefined;
    // Points behind the hovered surface are hidden. Off the parts (pointer just past a corner) nothing hides them.
    const hitDepth = hit ? hit.point.clone().sub(ray.origin).dot(ray.direction) : Infinity;
    const tol = Math.max(0.05, 6 * v.pixelSize());
    const visible = (p: THREE.Vector3) => p.clone().sub(ray.origin).dot(ray.direction) <= hitDepth + tol && v.keepsPoint(p);
    const onFace = (p: THREE.Vector3, kind: SnapKind, label: string, n = flat): MeasurePoint => ({ p, kind, label, planeNormal: n });

    // the hovered part, or with nothing under the pointer every part whose bounds come near it
    const meshes: THREE.Mesh[] = [];
    if (hit) meshes.push(hit.object);
    else {
      const reach = SNAP_POINT_PX * v.pixelSize();
      const sphere = new THREE.Sphere();
      for (const b of v.bodyList) {
        b.object.traverseVisible((o) => {
          const m = o as THREE.Mesh;
          if (!m.isMesh || !m.userData.part) return;
          if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere();
          sphere.copy(m.geometry.boundingSphere!).applyMatrix4(m.matrixWorld);
          if (ray.distanceToPoint(sphere.center) <= sphere.radius + reach) meshes.push(m);
        });
      }
    }

    let best: MeasurePoint | null = null;
    let bd = SNAP_POINT_PX;
    for (const mesh of meshes) {
      const part = mesh.userData.part as MeshPart;
      if (!part) continue;
      mesh.updateWorldMatrix(true, false);
      const W = mesh.matrixWorld;
      const consider = (p: THREE.Vector3, kind: SnapKind, label: string, n?: THREE.Vector3) => {
        const [sx, sy] = v.toScreen(p);
        const d = Math.hypot(sx - mx, sy - my);
        if (d < bd && visible(p)) {
          bd = d;
          best = onFace(p, kind, label, n);
        }
      };
      // circle centres, face centres and edge midpoints of the hovered face (the mate connector points)
      if (mesh === hit?.object) {
        for (const c of part.connectors) {
          if (c.legacy || c.face !== face) continue;
          const kind: SnapKind = /m\d+$/.test(c.id) ? 'midpoint' : /p\d+[se]$/.test(c.id) ? 'vertex' : 'centre';
          consider(new THREE.Vector3(...c.origin).applyMatrix4(W), kind, kind === 'vertex' ? 'Vertex' : c.name.replace(/^Face \d+(: )?/, '') || 'Face centre', flat);
        }
      }
      // ends of every edge (vertices)
      const a = new THREE.Vector3();
      for (const edge of part.edges) {
        if (edge.length < 6) continue;
        consider(a.fromArray(edge, 0).applyMatrix4(W).clone(), 'vertex', 'Vertex', mesh === hit?.object ? flat : undefined);
        consider(a.fromArray(edge, edge.length - 3).applyMatrix4(W).clone(), 'vertex', 'Vertex', mesh === hit?.object ? flat : undefined);
      }
    }
    if (best) return best;
    // nearest point on an edge
    let edgeBest: THREE.Vector3 | null = null;
    let edgeOnHit = false;
    let edgeOf: { part: MeshPart; j: number; W: THREE.Matrix4 } | null = null;
    let ed = SNAP_EDGE_PX;
    const p0 = new THREE.Vector3(), p1 = new THREE.Vector3();
    for (const mesh of meshes) {
      const part = mesh.userData.part as MeshPart;
      if (!part) continue;
      const W = mesh.matrixWorld;
      part.edges.forEach((edge, j) => {
        for (let i = 0; i + 5 < edge.length; i += 6) {
          p0.fromArray(edge, i).applyMatrix4(W);
          p1.fromArray(edge, i + 3).applyMatrix4(W);
          const [ax, ay] = v.toScreen(p0), [bx, by] = v.toScreen(p1);
          const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
          const t = len2 > 0 ? Math.max(0, Math.min(1, ((mx - ax) * dx + (my - ay) * dy) / len2)) : 0;
          const d = Math.hypot(ax + t * dx - mx, ay + t * dy - my);
          if (d >= ed) continue;
          const q = p0.clone().lerp(p1, t); // orthographic camera: screen and world interpolate alike
          if (!visible(q)) continue;
          ed = d;
          edgeBest = q;
          edgeOnHit = mesh === hit?.object;
          edgeOf = { part, j, W };
        }
      });
    }
    if (edgeBest && edgeOf) {
      const { part, j, W } = edgeOf as { part: MeshPart; j: number; W: THREE.Matrix4 };
      if (part.edgeKinds?.[j] === 'CIRCLE') {
        const c = circleOfPolyline(part.edges[j], W);
        if (c) return { p: c.centre, kind: 'circle', label: c.arcDeg != null ? 'Arc' : 'Circle', circle: { ...c, source: 'edge' } };
      }
      const pt = onFace(edgeBest, 'edge', 'Point on edge', edgeOnHit ? flat : undefined);
      pt.edgeLength = polylineLength(part.edges[j], W);
      return pt;
    }
    if (!hit) return null;
    // a cylindrical face (hole, boss, fillet): its circle comes from one of its circular edges
    if (hitPart && face >= 0 && hitPart.faceKinds?.[face] === 'CYLINDRE') {
      const W = hit.object.matrixWorld;
      for (const conn of hitPart.connectors) {
        if (conn.face !== face || conn.edge == null || conn.legacy) continue;
        const c = circleOfPolyline(hitPart.edges[conn.edge], W);
        if (c) return { p: c.centre, kind: 'circle', label: 'Cylinder', circle: { ...c, arcDeg: undefined, source: 'cylinder' } };
      }
    }
    return onFace(hit.point.clone(), 'face', flat ? 'Point on flat face' : 'Point on face');
  }

  // ---------- drawing ----------

  private clearGraphics() {
    this.group.traverse((c) => {
      (c as THREE.Mesh).geometry?.dispose();
      const m = (c as THREE.Mesh).material as THREE.Material | undefined;
      m?.dispose?.();
    });
    this.group.clear();
    for (const l of this.labels) l.el.remove();
    this.labels = [];
  }

  private line(a: THREE.Vector3, b: THREE.Vector3, color: number, dashed = false) {
    const geo = new THREE.BufferGeometry().setFromPoints([a, b]);
    const mat = dashed
      ? new THREE.LineDashedMaterial({ color, dashSize: 3 * this.viewer.pixelSize(), gapSize: 3 * this.viewer.pixelSize(), depthTest: false, transparent: true })
      : new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true });
    const l = new THREE.Line(geo, mat);
    if (dashed) l.computeLineDistances();
    l.renderOrder = 20;
    this.group.add(l);
  }

  private polyline(pts: THREE.Vector3[], color: number) {
    const l = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true, linewidth: 2 }));
    l.renderOrder = 20;
    this.group.add(l);
  }

  /** The circle itself, its centre, and a radius line out to a point on it. Returns that point. */
  private drawCircle(c: CircleInfo, color: number) {
    this.polyline(c.pts, color);
    const rim = c.pts[Math.floor(c.pts.length / 3)];
    this.line(c.centre, rim, color, true);
    this.dots([c.centre], color, 7);
    return rim;
  }

  private dots(pts: THREE.Vector3[], color: number, size = 9) {
    if (!pts.length) return;
    const d = new THREE.Points(
      new THREE.BufferGeometry().setFromPoints(pts),
      new THREE.PointsMaterial({ color, size, sizeAttenuation: false, depthTest: false, transparent: true, map: roundDot(), alphaTest: 0.5 }),
    );
    d.renderOrder = 21;
    this.group.add(d);
  }

  private label(text: string, at: () => THREE.Vector3, cls = '') {
    const el = document.createElement('div');
    el.className = 'measure-label ' + cls;
    el.textContent = text;
    this.labelLayer.appendChild(el);
    this.labels.push({ el, at, beside: cls === 'snap' });
  }

  private placeLabels() {
    for (const { el, at, beside } of this.labels) {
      const [x, y] = this.viewer.toScreen(at());
      // snap hints sit up and to the right of the point, so they never cover a distance label
      el.style.transform = beside ? `translate(${x + 10}px, ${y - 28}px)` : `translate(${x}px, ${y}px) translate(-50%, -50%)`;
    }
  }

  private update() {
    this.clearGraphics();
    const { list, first, hover } = this.state;
    const fmt = this.viewer.lengths;
    const dia = (c: CircleInfo) => 'Ø' + fmt.format(c.radius * 2);
    list.forEach((m, i) => {
      const last = i === list.length - 1 && !first;
      if (!m.b) {
        const c = m.a.circle!;
        const rim = this.drawCircle(c, COLOR_LINE);
        const at = c.centre.clone().lerp(rim, 0.5);
        this.label(dia(c), () => at, last ? 'last' : '');
        return;
      }
      for (const end of [m.a, m.b]) if (end.circle) this.drawCircle(end.circle, COLOR_LINE);
      this.line(m.a.p, m.b.p, COLOR_LINE);
      this.dots([m.a.p, m.b.p], COLOR_DOT);
      if (last) {
        // X, Y, Z legs, like a tape measure's components
        let p = m.a.p.clone();
        for (let k = 0; k < 3; k++) {
          const d = m.delta.getComponent(k);
          if (Math.abs(d) < 1e-6) continue;
          const q = p.clone();
          q.setComponent(k, q.getComponent(k) + d);
          this.line(p, q, AXIS_COLORS[k], true);
          p = q;
        }
      }
      const mid = m.a.p.clone().add(m.b.p).multiplyScalar(0.5);
      this.label(fmt.format(m.distance), () => mid, last ? 'last' : '');
    });
    if (first) {
      this.dots([first.p], COLOR_DOT);
      if (hover) {
        this.line(first.p, hover.p, COLOR_HOVER, true);
        const mid = first.p.clone().add(hover.p).multiplyScalar(0.5);
        this.label(fmt.format(first.p.distanceTo(hover.p)), () => mid, 'live');
      }
    }
    if (hover?.circle) {
      const rim = this.drawCircle(hover.circle, COLOR_HOVER);
      const c = hover.circle;
      const text = `${hover.label} ${dia(c)}` + (c.arcDeg != null ? `, R${fmt.format(c.radius)}` : '');
      this.label(text, () => rim, 'snap');
    } else if (hover) {
      this.dots([hover.p], COLOR_HOVER, hover.kind === 'face' ? 7 : 11);
      const p = hover.p;
      const text = hover.edgeLength != null ? `${hover.label} (edge ${fmt.format(hover.edgeLength)})` : hover.label;
      if (hover.kind !== 'face') this.label(text, () => p, 'snap');
    }
    this.placeLabels();
    this.onChange(this.state);
  }
}
