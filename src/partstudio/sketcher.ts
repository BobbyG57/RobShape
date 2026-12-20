// Sketch editing on a plane. Owns the viewport's left-button input while a sketch is open;
// the Part Studio passes changes on.
// Tools: select (drag points, lines, circle rims), line, rectangle, circle, dimension; Q toggles construction.
// Onshape-style inference: while drawing or dragging, the cursor snaps to points, midpoints, curves and
// horizontal/vertical alignments, and those snaps become constraints that the solver (solver.ts) keeps.
import * as THREE from 'three';
import { Line2 } from 'three/examples/jsm/lines/Line2.js';
import { LineGeometry } from 'three/examples/jsm/lines/LineGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import type { PtRef, SketchConstraint, SketchEntity, Vec2 } from '../model/document';
import type { Viewer } from '../viewer/Viewer';
import { ORIGIN, analyzeDof, coincidentGroup, point, pruneConstraints, rectLines, refKey, sameRef, solve, upgradeSketch } from './solver';

export type SketchTool = 'select' | 'line' | 'rect' | 'circle' | 'dim';

export const SKETCH_COLORS = { sketch: 0x2b6fdb, construction: 0x7a8594, hover: 0x9dbdf3, select: 0xe0a100, node: 0x1b2a3d, plane: 0x2b6fdb, dim: 0x26364a, defined: 0x111a26, selectLine: 0xc77d00 };

/** Sketch line weights in screen pixels (WebGL's own lines are always 1 px, so these are Line2 "fat" lines). */
export const SKETCH_WEIGHT = { line: 2.25, construction: 1.5, preview: 1.75, faint: 1.5 };

const uid = () => Math.random().toString(36).slice(2, 9);
const dist = (a: Vec2, b: Vec2) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const fmt = (v: number) => String(+(+v).toFixed(3));

export function entityPoints(e: SketchEntity): Vec2[] {
  if (e.t === 'line') return [e.p![0], e.p![1]];
  if (e.t === 'rect') {
    const [[a, b], [c, d]] = e.p!;
    return [[a, b], [c, b], [c, d], [a, d], [a, b]];
  }
  if (e.t === 'circle') return Array.from({ length: 97 }, (_, i) => {
    const t = (i / 96) * Math.PI * 2;
    return [e.c![0] + e.r! * Math.cos(t), e.c![1] + e.r! * Math.sin(t)] as Vec2;
  });
  return [];
}

/** A fat line for an entity, in sketch-plane coordinates. `faint` is for sketches shown outside sketch mode. */
export function entityLine(e: SketchEntity, color: number, faint = false, width?: number) {
  const pts = entityPoints(e);
  const geo = new LineGeometry();
  geo.setPositions(pts.flatMap(([x, y]) => [x, y, 0.01]));
  const m = new LineMaterial({
    color,
    linewidth: width ?? (faint ? SKETCH_WEIGHT.faint : e.construction ? SKETCH_WEIGHT.construction : SKETCH_WEIGHT.line),
    dashed: !!e.construction,
    dashSize: 2,
    gapSize: 1.5,
    transparent: true,
    opacity: faint ? (e.construction ? 0.5 : 0.7) : 1,
    depthTest: faint,
  });
  const l = new Line2(geo, m);
  if (e.construction) l.computeLineDistances();
  l.renderOrder = 5;
  return l;
}

/** Round dot texture for sketch nodes (THREE.Points are squares otherwise). */
let dotTexture: THREE.Texture | null = null;
function dot() {
  if (dotTexture) return dotTexture;
  const c = document.createElement('canvas');
  c.width = c.height = 32;
  const g = c.getContext('2d')!;
  g.fillStyle = '#fff';
  g.beginPath();
  g.arc(16, 16, 14, 0, Math.PI * 2);
  g.fill();
  dotTexture = new THREE.CanvasTexture(c);
  return dotTexture;
}

const ICONS: Record<string, string> = {
  h: '<svg viewBox="0 0 12 12"><path d="M1 6h10" stroke-width="2"/></svg>',
  v: '<svg viewBox="0 0 12 12"><path d="M6 1v10" stroke-width="2"/></svg>',
  coincident: '<svg viewBox="0 0 12 12"><circle cx="6" cy="6" r="3.2" class="f"/><circle cx="6" cy="6" r="5" stroke-width="1.2"/></svg>',
  midpoint: '<svg viewBox="0 0 12 12"><path d="M1 8h10" stroke-width="1.4"/><path d="M6 2.5l2.6 4H3.4z" class="f"/></svg>',
  onCurve: '<svg viewBox="0 0 12 12"><path d="M1.5 10.5a9 9 0 0 1 9-9" stroke-width="1.4"/><circle cx="4.7" cy="4.7" r="2" class="f"/></svg>',
};
const CON_TITLE: Record<string, string> = { h: 'Horizontal', v: 'Vertical', coincident: 'Coincident', midpoint: 'Midpoint', onCurve: 'Coincident (on curve)' };

interface Vertex { r: PtRef; p: Vec2 }
type Snap = { t: 'coincident'; r: PtRef } | { t: 'midpoint'; e: string } | { t: 'onCurve'; e: string };
interface Inference { p: Vec2; snap?: Snap; axis?: 'h' | 'v'; guides: [Vec2, Vec2][] }

type Drag =
  | { kind: 'pt'; r: PtRef; group: Set<string>; moved: boolean; inf?: Inference }
  | { kind: 'line'; e: SketchEntity; at: Vec2; orig: [Vec2, Vec2]; moved: boolean }
  | { kind: 'rim'; e: SketchEntity; moved: boolean }
  | { kind: 'box'; from: Vec2; client: [number, number]; to: Vec2; moved: boolean; additive: boolean; crossing?: boolean };

function segDist(p: Vec2, a: Vec2, b: Vec2) {
  return dist(p, segFoot(p, a, b, true));
}
function segFoot(p: Vec2, a: Vec2, b: Vec2, clamp: boolean): Vec2 {
  const dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy;
  let t = L ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L : 0;
  if (clamp) t = Math.max(0, Math.min(1, t));
  return [a[0] + t * dx, a[1] + t * dy];
}
function entityDist(e: SketchEntity, p: Vec2) {
  if (e.t === 'circle') return Math.abs(dist(p, e.c!) - e.r!);
  const pts = entityPoints(e);
  let d = Infinity;
  for (let i = 0; i < pts.length - 1; i++) d = Math.min(d, segDist(p, pts[i], pts[i + 1]));
  return d;
}
function niceStep(x: number) {
  const e = 10 ** Math.floor(Math.log10(x)), m = x / e;
  return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * e;
}
export function evalNum(s: string) {
  s = String(s).trim().replace(/mm$/, '');
  if (!/^[\d\s.+\-*/()]+$/.test(s)) return NaN;
  try {
    return Number(Function('"use strict";return (' + s + ')')());
  } catch {
    return NaN;
  }
}

export interface SketcherCallbacks {
  /** Entities or constraints changed. `final` is false while dragging. */
  onChange(ents: SketchEntity[], cons: SketchConstraint[], final: boolean): void;
  onHint(text: string): void;
  onToolChange(tool: SketchTool, construction: boolean): void;
  /** Constraint status and selection, for the sketch banner. dof = 0 means fully defined. */
  onStatus?(s: SketchStatus): void;
}

export interface SketchStatus {
  dof: number;
  selected: number;
}

export class Sketcher {
  ents: SketchEntity[];
  cons: SketchConstraint[];
  tool: SketchTool = 'line';
  construction = false;
  private group = new THREE.Group();
  private planeGroup = new THREE.Group();
  private preview: SketchEntity | null = null;
  private inference: Inference | null = null;
  private drawState: { from: Vec2; start: Vec2; startInf: Inference; chainRef?: PtRef; chainStart?: PtRef } | null = null;
  private drag: Drag | null = null;
  private dof: { dof: number; free: Set<string> } = { dof: 0, free: new Set() };
  private showConstraints = true;
  private boxEl: HTMLDivElement;
  private hover: string | null = null;
  private hoverVertex: string | null = null;
  private selected = new Set<string>();
  private layer: HTMLDivElement;
  private labels: { el: HTMLElement; at: Vec2; dx: number; dy: number }[] = [];
  private live: HTMLDivElement;
  private inferEl: HTMLDivElement;
  private dimEditor: HTMLDivElement | null = null;
  private frame = () => this.positionLabels();

  constructor(private viewer: Viewer, ents: SketchEntity[], cons: SketchConstraint[] | undefined, public plane: THREE.Matrix4, private cb: SketcherCallbacks) {
    const up = upgradeSketch(structuredClone(ents), cons ? structuredClone(cons) : undefined, uid);
    this.ents = up.ents;
    this.cons = up.cons;
    this.group.matrixAutoUpdate = false;
    this.group.matrix.copy(plane);
    this.planeGroup.matrixAutoUpdate = false;
    this.planeGroup.matrix.copy(plane);
    viewer.overlay.add(this.planeGroup, this.group);

    const host = viewer.renderer.domElement.parentElement!;
    this.layer = document.createElement('div');
    this.layer.className = 'sk-layer';
    host.appendChild(this.layer);
    this.live = document.createElement('div');
    this.live.className = 'sk-live';
    this.live.hidden = true;
    host.appendChild(this.live);
    this.inferEl = document.createElement('div');
    this.inferEl.className = 'sk-infer';
    this.inferEl.hidden = true;
    host.appendChild(this.inferEl);
    this.boxEl = document.createElement('div');
    this.boxEl.className = 'sk-box';
    this.boxEl.hidden = true;
    host.appendChild(this.boxEl);
    viewer.frameListeners.add(this.frame);

    viewer.interaction = {
      down: (e) => this.down(e),
      move: (e) => this.move(e),
      hover: (e) => this.move(e),
      up: () => this.up(),
      click: () => true,
      leave: () => { this.setHover(null); this.inferEl.hidden = true; },
    };
    window.addEventListener('keydown', this.onKey);
    this.buildPlane();
    this.analyze();
    this.setTool('line');
    if (up.changed) this.cb.onChange(structuredClone(this.ents), structuredClone(this.cons), true);
  }

  dispose() {
    window.removeEventListener('keydown', this.onKey);
    this.viewer.interaction = null;
    this.viewer.frameListeners.delete(this.frame);
    this.viewer.overlay.remove(this.group, this.planeGroup);
    this.disposeGroup(this.group);
    this.disposeGroup(this.planeGroup);
    this.layer.remove();
    this.live.remove();
    this.inferEl.remove();
    this.boxEl.remove();
    this.dimEditor?.remove();
    this.viewer.setCursor('');
  }

  setPlane(m: THREE.Matrix4) {
    this.plane = m;
    this.group.matrix.copy(m);
    this.planeGroup.matrix.copy(m);
    this.buildPlane();
    this.render();
  }

  setTool(t: SketchTool) {
    this.tool = t;
    this.drawState = null;
    this.preview = null;
    this.inference = null;
    this.live.hidden = true;
    this.inferEl.hidden = true;
    this.viewer.setCursor(t === 'select' ? '' : 'crosshair');
    this.cb.onToolChange(t, this.construction);
    this.hint();
    this.render();
  }

  /** Q: toggles selected entities between regular and construction, or the mode for new entities. */
  toggleConstruction() {
    const sel = this.ents.filter((e) => this.selected.has(e.id));
    if (sel.length) {
      const on = !sel[0].construction;
      for (const e of sel) e.construction = on || undefined;
      this.changed(true);
    } else {
      this.construction = !this.construction;
      this.cb.onToolChange(this.tool, this.construction);
    }
  }

  /** H / V on the selected lines. */
  constrain(t: 'h' | 'v') {
    const lines = this.ents.filter((e) => this.selected.has(e.id) && e.t === 'line');
    if (!lines.length) {
      this.cb.onHint(`Select one or more lines first, then press ${t.toUpperCase()}.`);
      return;
    }
    for (const l of lines) {
      this.cons = this.cons.filter((c) => !((c.t === 'h' || c.t === 'v') && c.e === l.id));
      this.cons.push({ id: uid(), t, e: l.id });
    }
    solve(this.ents, this.cons);
    this.changed(true);
  }

  setShowConstraints(on: boolean) {
    this.showConstraints = on;
    this.render();
  }

  private analyze() {
    this.dof = analyzeDof(structuredClone(this.ents), this.cons);
    this.status();
  }

  private status() {
    this.cb.onStatus?.({ dof: this.dof.dof, selected: this.ents.filter((e) => this.selected.has(e.id)).length });
  }

  deleteSelected() {
    if (!this.selected.size) return;
    this.ents = this.ents.filter((e) => !this.selected.has(e.id));
    this.cons = pruneConstraints(this.ents, this.cons.filter((c) => !this.selected.has(c.id)));
    this.selected.clear();
    this.changed(true);
  }

  // ---------- input ----------
  private onKey = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement;
    if (t.closest('input, select, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'escape') {
      if (this.drawState) { this.drawState = null; this.preview = null; this.inference = null; this.live.hidden = true; this.inferEl.hidden = true; this.hint(); this.render(); }
      else if (this.tool !== 'select') this.setTool('select');
      else { this.selected.clear(); this.render(); this.status(); }
    } else if (k === 'l') this.setTool('line');
    else if (k === 'g' || k === 'r') this.setTool('rect');
    else if (k === 'c') this.setTool('circle');
    else if (k === 'd') this.setTool('dim');
    else if (k === 's' && !e.shiftKey) this.setTool('select');
    else if (k === 'q') this.toggleConstruction();
    else if (k === 'h') this.constrain('h');
    else if (k === 'v') this.constrain('v');
    else if (k === 'delete' || k === 'backspace') this.deleteSelected();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  private local(e: { clientX: number; clientY: number }): Vec2 | null {
    const ray = this.viewer.ray(e).ray;
    const o = new THREE.Vector3().setFromMatrixPosition(this.plane);
    const n = new THREE.Vector3().setFromMatrixColumn(this.plane, 2);
    const hit = ray.intersectPlane(new THREE.Plane().setFromNormalAndCoplanarPoint(n, o), new THREE.Vector3());
    if (!hit) return null;
    hit.applyMatrix4(this.plane.clone().invert());
    return [hit.x, hit.y];
  }

  private vertices(): Vertex[] {
    const out: Vertex[] = [{ r: ORIGIN, p: [0, 0] }];
    for (const e of this.ents) {
      if (e.t === 'line') e.p!.forEach((p, i) => out.push({ r: { e: e.id, k: i ? 'p1' : 'p0' }, p }));
      if (e.t === 'circle') out.push({ r: { e: e.id, k: 'c' }, p: e.c! });
    }
    return out;
  }

  /**
   * Where the cursor lands and what it snaps to. Priority: existing points, line midpoints, curves,
   * then horizontal/vertical from the previous point and alignment with other points.
   */
  private infer(raw: Vec2, from?: Vec2, exclude: Set<string> = new Set(), excludeEnts: Set<string> = new Set()): Inference {
    const px = this.viewer.pixelSize();
    const tol = px * 10;
    const verts = this.vertices().filter((v) => !exclude.has(refKey(v.r)));
    let best: Vertex | null = null, bd = tol;
    for (const v of verts) { const d = dist(raw, v.p); if (d < bd) { bd = d; best = v; } }
    if (best) return { p: [best.p[0], best.p[1]], snap: { t: 'coincident', r: best.r }, guides: [] };

    for (const e of this.ents) {
      if (e.t !== 'line' || excludeEnts.has(e.id)) continue;
      const m: Vec2 = [(e.p![0][0] + e.p![1][0]) / 2, (e.p![0][1] + e.p![1][1]) / 2];
      if (dist(raw, m) < tol * 0.8) return { p: m, snap: { t: 'midpoint', e: e.id }, guides: [] };
    }

    let curve: SketchEntity | null = null, cd = tol * 0.7;
    for (const e of this.ents) {
      if (excludeEnts.has(e.id) || e.t === 'rect') continue;
      const d = entityDist(e, raw);
      if (d < cd) { cd = d; curve = e; }
    }
    if (curve) {
      let p: Vec2;
      if (curve.t === 'circle') {
        const c = curve.c!, d = dist(raw, c) || 1;
        p = [c[0] + ((raw[0] - c[0]) / d) * curve.r!, c[1] + ((raw[1] - c[1]) / d) * curve.r!];
      } else p = segFoot(raw, curve.p![0], curve.p![1], true);
      return { p, snap: { t: 'onCurve', e: curve.id }, guides: [] };
    }

    // light rounding keeps values tidy without a visible grid
    const step = niceStep(px * 6);
    let x = Math.round(raw[0] / step) * step, y = Math.round(raw[1] / step) * step;
    let axis: 'h' | 'v' | undefined;
    const guides: [Vec2, Vec2][] = [];
    let xFrom: Vec2 | null = null, yFrom: Vec2 | null = null;
    if (from) {
      if (Math.abs(raw[1] - from[1]) < tol) { y = from[1]; axis = 'h'; }
      else if (Math.abs(raw[0] - from[0]) < tol) { x = from[0]; axis = 'v'; }
    }
    let bx = tol, by = tol;
    for (const v of verts) {
      if (from && dist(v.p, from) < 1e-9) continue;
      if (axis !== 'v') { const d = Math.abs(raw[0] - v.p[0]); if (d < bx) { bx = d; xFrom = v.p; } }
      if (axis !== 'h') { const d = Math.abs(raw[1] - v.p[1]); if (d < by) { by = d; yFrom = v.p; } }
    }
    if (xFrom) x = xFrom[0];
    if (yFrom) y = yFrom[1];
    const p: Vec2 = [+x.toFixed(6), +y.toFixed(6)];
    if (xFrom) guides.push([xFrom, p]);
    if (yFrom) guides.push([yFrom, p]);
    return { p, axis, guides };
  }

  /** Turn an inference at a placed point into a constraint. */
  private addSnap(r: PtRef, inf: Inference | undefined) {
    const s = inf?.snap;
    if (!s) return;
    if (s.t === 'coincident') {
      if (sameRef(s.r, r) || coincidentGroup(this.cons, r).some((g) => sameRef(g, s.r))) return;
      this.cons.push({ id: uid(), t: 'coincident', a: r, b: s.r });
    } else if (s.e !== r.e) this.cons.push({ id: uid(), t: s.t, a: r, e: s.e });
  }

  private pickEntity(p: Vec2) {
    const tol = this.viewer.pixelSize() * 8;
    let best: SketchEntity | null = null, bd = tol;
    for (const e of this.ents) { const d = entityDist(e, p); if (d < bd) { bd = d; best = e; } }
    return best;
  }
  private pickVertex(p: Vec2) {
    const tol = this.viewer.pixelSize() * 8;
    let best: Vertex | null = null, bd = tol;
    for (const v of this.vertices()) {
      if (v.r.e === 'origin') continue;
      const d = dist(p, v.p);
      if (d < bd) { bd = d; best = v; }
    }
    return best;
  }

  private down(ev: PointerEvent): boolean {
    const raw = this.local(ev);
    if (!raw) return false;
    this.dimEditor?.remove();
    this.dimEditor = null;
    if (this.tool === 'select') {
      const v = this.pickVertex(raw);
      if (v) {
        const group = coincidentGroup(this.cons, v.r);
        if (group.some((g) => g.e === 'origin')) return false; // points on the origin stay put
        this.drag = { kind: 'pt', r: v.r, group: new Set(group.map(refKey)), moved: false };
        return true;
      }
      const e = this.pickEntity(raw);
      if (!ev.shiftKey) this.selected.clear();
      if (e) {
        if (this.selected.has(e.id) && ev.shiftKey) this.selected.delete(e.id);
        else this.selected.add(e.id);
        if (e.t === 'line') this.drag = { kind: 'line', e, at: raw, orig: [[...e.p![0]], [...e.p![1]]], moved: false };
        if (e.t === 'circle') this.drag = { kind: 'rim', e, moved: false };
      } else this.drag = { kind: 'box', from: raw, to: raw, client: [ev.clientX, ev.clientY], moved: false, additive: ev.shiftKey };
      this.render();
      this.status();
      return true;
    }
    if (this.tool === 'dim') {
      const e = this.pickEntity(raw);
      if (e) this.openDimEditor(e, ev);
      return false;
    }
    const inf = this.infer(raw, this.drawState?.from);
    const s = inf.p;
    if (!this.drawState) {
      this.drawState = { from: s, start: s, startInf: inf };
      this.hint();
      return false;
    }
    const a = this.drawState.from;
    if (dist(a, s) < 1e-6) return false;
    const base = this.construction ? { construction: true } : {};
    if (this.tool === 'line') {
      const l: SketchEntity = { id: uid(), t: 'line', p: [[a[0], a[1]], [s[0], s[1]]], ...base };
      this.ents.push(l);
      const p0: PtRef = { e: l.id, k: 'p0' }, p1: PtRef = { e: l.id, k: 'p1' };
      if (this.drawState.chainRef) this.cons.push({ id: uid(), t: 'coincident', a: p0, b: this.drawState.chainRef });
      else this.addSnap(p0, this.drawState.startInf);
      this.addSnap(p1, inf);
      if (inf.axis) this.cons.push({ id: uid(), t: inf.axis, e: l.id });
      const chainStart = this.drawState.chainStart ?? p0;
      const closed = inf.snap?.t === 'coincident' && coincidentGroup(this.cons, chainStart).some((g) => sameRef(g, p1));
      if (closed) this.drawState = null;
      else Object.assign(this.drawState, { from: s, chainRef: p1, chainStart, startInf: inf });
    } else if (this.tool === 'rect') {
      if (Math.abs(a[0] - s[0]) < 1e-6 || Math.abs(a[1] - s[1]) < 1e-6) return false;
      const r = rectLines(a, s, uid, this.construction);
      this.ents.push(...r.ents);
      this.cons.push(...r.cons);
      this.addSnap({ e: r.ents[0].id, k: 'p0' }, this.drawState.startInf);
      this.addSnap({ e: r.ents[1].id, k: 'p1' }, inf);
      this.drawState = null;
    } else if (this.tool === 'circle') {
      const c: SketchEntity = { id: uid(), t: 'circle', c: [a[0], a[1]], r: +dist(a, s).toFixed(6), ...base };
      this.ents.push(c);
      this.addSnap({ e: c.id, k: 'c' }, this.drawState.startInf);
      if (inf.snap?.t === 'coincident') this.cons.push({ id: uid(), t: 'onCurve', a: inf.snap.r, e: c.id });
      this.drawState = null;
    }
    solve(this.ents, this.cons);
    this.preview = null;
    this.inference = null;
    this.live.hidden = true;
    this.inferEl.hidden = true;
    this.hint();
    this.changed(true);
    return false;
  }

  private move(ev: PointerEvent) {
    const raw = this.local(ev);
    if (!raw) return;
    const d = this.drag;
    if (d?.kind === 'box') {
      d.to = raw;
      d.moved = d.moved || Math.hypot(ev.clientX - d.client[0], ev.clientY - d.client[1]) > 4;
      if (!d.moved) return;
      const r = this.viewer.renderer.domElement.getBoundingClientRect();
      const x0 = Math.min(d.client[0], ev.clientX) - r.left, y0 = Math.min(d.client[1], ev.clientY) - r.top;
      this.boxEl.hidden = false;
      d.crossing = ev.clientX < d.client[0];
      this.boxEl.classList.toggle('crossing', d.crossing);
      Object.assign(this.boxEl.style, { left: x0 + 'px', top: y0 + 'px', width: Math.abs(ev.clientX - d.client[0]) + 'px', height: Math.abs(ev.clientY - d.client[1]) + 'px' });
      return;
    }
    if (d) {
      if (d.kind === 'pt') {
        const owners = new Set([...d.group].map((k) => k.split(':')[0]));
        const inf = this.infer(raw, undefined, d.group, owners);
        const p = point(this.ents, d.r)!;
        p[0] = inf.p[0];
        p[1] = inf.p[1];
        solve(this.ents, this.cons, new Set([refKey(d.r)]));
        d.inf = inf;
        this.inference = inf;
        this.showInfer(ev, inf);
      } else if (d.kind === 'line') {
        const dx = raw[0] - d.at[0], dy = raw[1] - d.at[1];
        const [a, b] = d.e.p!;
        a[0] = d.orig[0][0] + dx; a[1] = d.orig[0][1] + dy;
        b[0] = d.orig[1][0] + dx; b[1] = d.orig[1][1] + dy;
        solve(this.ents, this.cons, new Set([d.e.id + ':p0', d.e.id + ':p1']));
      } else {
        if (d.e.dd! > 0) return; // diameter is driven by its dimension
        d.e.r = Math.max(1e-3, dist(raw, d.e.c!));
        solve(this.ents, this.cons, new Set([d.e.id + ':c', d.e.id + ':r']));
      }
      d.moved = true;
      this.changed(false);
      return;
    }
    if (this.tool === 'select' || this.tool === 'dim') {
      const v = this.tool === 'select' ? this.pickVertex(raw) : null;
      const e = v ? null : this.pickEntity(raw);
      this.viewer.setCursor(v ? 'move' : e ? 'pointer' : this.tool === 'dim' ? 'crosshair' : '');
      this.hoverVertex = v ? refKey(v.r) : null;
      this.setHover(e ? e.id : null, true);
      return;
    }
    const inf = this.infer(raw, this.drawState?.from);
    this.inference = inf;
    this.showInfer(ev, inf);
    if (this.drawState) {
      const a = this.drawState.from, s = inf.p;
      const c = this.construction || undefined;
      if (this.tool === 'line') this.preview = { id: 'preview', t: 'line', p: [a, s], construction: c };
      if (this.tool === 'rect') this.preview = { id: 'preview', t: 'rect', p: [a, s], construction: c };
      if (this.tool === 'circle') this.preview = { id: 'preview', t: 'circle', c: a, r: dist(a, s), construction: c };
      this.showLive(ev);
    }
    this.render();
  }

  private up() {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    this.inference = null;
    this.inferEl.hidden = true;
    if (d.kind === 'box') {
      this.boxEl.hidden = true;
      if (!d.moved) return;
      // left to right: entities fully inside; right to left: anything the box touches (as in Onshape)
      const crossing = !!d.crossing;
      const minX = Math.min(d.from[0], d.to[0]), maxX = Math.max(d.from[0], d.to[0]);
      const minY = Math.min(d.from[1], d.to[1]), maxY = Math.max(d.from[1], d.to[1]);
      const inside = (p: Vec2) => p[0] >= minX && p[0] <= maxX && p[1] >= minY && p[1] <= maxY;
      const sample = (e: SketchEntity) => {
        const pts = entityPoints(e), out: Vec2[] = [];
        for (let i = 0; i < pts.length - 1; i++) for (let k = 0; k <= 8; k++) out.push([pts[i][0] + ((pts[i + 1][0] - pts[i][0]) * k) / 8, pts[i][1] + ((pts[i + 1][1] - pts[i][1]) * k) / 8]);
        return out;
      };
      if (!d.additive) this.selected.clear();
      for (const e of this.ents) {
        const pts = sample(e);
        if (crossing ? pts.some(inside) : pts.every(inside)) this.selected.add(e.id);
      }
      this.render();
      this.status();
      return;
    }
    if (!d.moved) return;
    if (d.kind === 'pt' && d.inf?.snap) {
      this.addSnap(d.r, d.inf);
      solve(this.ents, this.cons, new Set([refKey(d.r)]));
    }
    this.changed(true);
  }

  private setHover(id: string | null, force = false) {
    if (id === this.hover && !force) return;
    this.hover = id;
    this.render();
  }

  private showInfer(ev: PointerEvent, inf: Inference) {
    const kinds = [inf.snap?.t, inf.axis].filter(Boolean) as string[];
    this.inferEl.hidden = !kinds.length;
    if (!kinds.length) return;
    this.inferEl.innerHTML = kinds.map((k) => `<span title="${CON_TITLE[k]}">${ICONS[k]}</span>`).join('');
    const r = this.viewer.renderer.domElement.getBoundingClientRect();
    this.inferEl.style.transform = `translate(${ev.clientX - r.left + 12}px, ${ev.clientY - r.top - 26}px)`;
  }

  private showLive(ev: PointerEvent) {
    const e = this.preview;
    if (!e) return;
    this.live.hidden = false;
    this.live.textContent = e.t === 'line' ? `${dist(e.p![0], e.p![1]).toFixed(2)} mm`
      : e.t === 'rect' ? `${Math.abs(e.p![1][0] - e.p![0][0]).toFixed(2)} × ${Math.abs(e.p![1][1] - e.p![0][1]).toFixed(2)} mm`
      : `⌀ ${(e.r! * 2).toFixed(2)} mm`;
    const r = this.viewer.renderer.domElement.getBoundingClientRect();
    this.live.style.transform = `translate(${ev.clientX - r.left + 14}px, ${ev.clientY - r.top + 14}px)`;
  }

  private hint() {
    const h: Record<SketchTool, string> = {
      select: 'Drag points, lines or circles. Select lines and press H or V to constrain. Q toggles construction, Delete removes.',
      line: this.drawState ? 'Click the next point. Snaps to points, midpoints and edges; H/V show when level. Click the first point to close, Esc to stop.' : 'Click the start point.',
      rect: this.drawState ? 'Click the opposite corner.' : 'Click the first corner.',
      circle: this.drawState ? 'Click to set the radius.' : 'Click the centre.',
      dim: 'Click a line or circle to set its size.',
    };
    this.cb.onHint(h[this.tool]);
  }

  private changed(final: boolean) {
    if (final) this.analyze();
    this.render();
    this.cb.onChange(structuredClone(this.ents), structuredClone(this.cons), final);
  }

  // ---------- drawing ----------
  private disposeGroup(g: THREE.Group) {
    for (const c of [...g.children]) {
      const l = c as THREE.Line;
      l.geometry.dispose();
      (l.material as THREE.Material).dispose();
      g.remove(c);
    }
  }

  /** The active sketch plane: a tinted square with a border, around the model and the sketch. */
  private buildPlane() {
    this.disposeGroup(this.planeGroup);
    const inv = this.plane.clone().invert();
    const box = new THREE.Box3();
    for (const b of this.viewer.bodyList) box.expandByObject(b.object);
    let cx = 0, cy = 0, half = 60;
    if (!box.isEmpty()) {
      const local = box.clone().applyMatrix4(inv);
      cx = (local.min.x + local.max.x) / 2;
      cy = (local.min.y + local.max.y) / 2;
      half = Math.max(half, Math.max(local.max.x - local.min.x, local.max.y - local.min.y) * 0.7, Math.abs(cx) + 20, Math.abs(cy) + 20);
    }
    for (const e of this.ents) for (const p of entityPoints(e)) half = Math.max(half, Math.abs(p[0] - cx) * 1.15, Math.abs(p[1] - cy) * 1.15);
    const geo = new THREE.PlaneGeometry(half * 2, half * 2);
    geo.translate(cx, cy, 0);
    const fill = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: SKETCH_COLORS.plane, transparent: true, opacity: 0.06, side: THREE.DoubleSide, depthWrite: false }));
    fill.renderOrder = 2;
    const border = new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ color: SKETCH_COLORS.plane, transparent: true, opacity: 0.8 }));
    border.renderOrder = 2;
    this.planeGroup.add(fill, border);
  }

  render() {
    this.disposeGroup(this.group);
    for (const e of this.ents) {
      // Onshape's rule: blue while an entity can still move, black once constraints and dimensions fix it
      const defined = !this.dof.free.has(e.id);
      const base = defined ? SKETCH_COLORS.defined : e.construction ? SKETCH_COLORS.construction : SKETCH_COLORS.sketch;
      const sel = this.selected.has(e.id), hov = this.hover === e.id;
      if (sel || hov) {
        // a soft wide halo under the line makes selection and preselection easy to see
        const halo = entityLine({ ...e, construction: undefined }, sel ? SKETCH_COLORS.select : SKETCH_COLORS.hover, false, sel ? 8 : 6);
        (halo.material as LineMaterial).opacity = sel ? 0.45 : 0.5;
        halo.renderOrder = 4;
        this.group.add(halo);
      }
      this.group.add(entityLine(e, sel ? SKETCH_COLORS.selectLine : base));
    }
    if (this.preview) this.group.add(entityLine(this.preview, SKETCH_COLORS.sketch, false, SKETCH_WEIGHT.preview));
    this.drawDimensions();

    // inference guides: dashed lines from the aligned point to the cursor
    const inf = this.inference;
    for (const [a, b] of inf?.guides ?? []) {
      const g = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(a[0], a[1], 0.02), new THREE.Vector3(b[0], b[1], 0.02)]);
      const px = this.viewer.pixelSize();
      const l = new THREE.Line(g, new THREE.LineDashedMaterial({ color: SKETCH_COLORS.plane, dashSize: px * 5, gapSize: px * 4, transparent: true, opacity: 0.7, depthTest: false }));
      l.computeLineDistances();
      l.renderOrder = 6;
      this.group.add(l);
    }

    // nodes: line ends and circle centres, the origin, and the snap target
    const nodes = new Map<string, Vec2>();
    for (const v of this.vertices()) {
      if (v.r.e === 'origin') continue;
      nodes.set(v.p[0].toFixed(5) + ',' + v.p[1].toFixed(5), v.p);
    }
    const pts = (list: Vec2[], color: number, size: number) => {
      if (!list.length) return;
      const p = new THREE.Points(
        new THREE.BufferGeometry().setFromPoints(list.map(([x, y]) => new THREE.Vector3(x, y, 0.03))),
        new THREE.PointsMaterial({ color, size, sizeAttenuation: false, depthTest: false, map: dot(), transparent: true, alphaTest: 0.4 }),
      );
      p.renderOrder = 7;
      this.group.add(p as unknown as THREE.Line);
    };
    pts([[0, 0]], SKETCH_COLORS.sketch, 9);
    pts([...nodes.values()], SKETCH_COLORS.node, 7);
    const hot: Vec2[] = [];
    if (inf?.snap?.t === 'coincident' || inf?.snap?.t === 'midpoint' || inf?.snap?.t === 'onCurve') hot.push(inf.p);
    if (this.hoverVertex) {
      const v = this.vertices().find((x) => refKey(x.r) === this.hoverVertex);
      if (v) hot.push(v.p);
    }
    if (this.drawState) hot.push(this.drawState.from);
    pts(hot, SKETCH_COLORS.select, 10);
    this.renderLabels();
  }

  /** Where a dimension's text goes by default: off the side of a line away from the sketch, or out from a circle at 45°. */
  private defaultDimAt(e: SketchEntity): Vec2 {
    const px = this.viewer.pixelSize();
    if (e.t === 'circle') { const k = (e.r! + px * 22) * Math.SQRT1_2; return [k, k]; }
    const [a, b] = e.p!, L = dist(a, b) || 1;
    let n: Vec2 = [-(b[1] - a[1]) / L, (b[0] - a[0]) / L];
    const all = this.ents.flatMap((x) => (x.t === 'circle' ? [x.c!] : x.p ?? []));
    const cx = all.reduce((s, p) => s + p[0], 0) / (all.length || 1), cy = all.reduce((s, p) => s + p[1], 0) / (all.length || 1);
    const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
    if ((mx - cx) * n[0] + (my - cy) * n[1] < 0) n = [-n[0], -n[1]];
    return [n[0] * px * 24, n[1] * px * 24];
  }

  /** Dimension drawing in sketch coordinates: text point, line segments and arrow tips (tip, outward direction). */
  private dimGeometry(e: SketchEntity) {
    const px = this.viewer.pixelSize();
    const segs: [Vec2, Vec2][] = [];
    const arrows: { tip: Vec2; dir: Vec2 }[] = [];
    const add = (p: Vec2, v: Vec2, k: number): Vec2 => [p[0] + v[0] * k, p[1] + v[1] * k];
    const unit = (v: Vec2): Vec2 => { const l = Math.hypot(v[0], v[1]) || 1; return [v[0] / l, v[1] / l]; };
    if (e.t === 'circle' && e.dd) {
      const c = e.c!, at = e.dAt ?? this.defaultDimAt(e);
      const T = add(c, at, 1), u = unit(at);
      const p1 = add(c, u, e.r!), p2 = add(c, u, -e.r!);
      segs.push([p2, Math.hypot(at[0], at[1]) > e.r! ? T : p1]);
      arrows.push({ tip: p1, dir: u }, { tip: p2, dir: [-u[0], -u[1]] });
      return { text: T, segs, arrows };
    }
    if (e.t !== 'line' || !e.d) return null;
    const [a, b] = e.p!;
    const mid: Vec2 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const at = e.dAt ?? this.defaultDimAt(e);
    const T = add(mid, at, 1);
    let A: Vec2, B: Vec2, text: Vec2;
    if (e.dMode === 'h') { A = [a[0], T[1]]; B = [b[0], T[1]]; text = T; }
    else if (e.dMode === 'v') { A = [T[0], a[1]]; B = [T[0], b[1]]; text = T; }
    else {
      const u = unit([b[0] - a[0], b[1] - a[1]]), n: Vec2 = [-u[1], u[0]];
      const o = at[0] * n[0] + at[1] * n[1];
      A = add(a, n, o); B = add(b, n, o);
      const t = (T[0] - A[0]) * u[0] + (T[1] - A[1]) * u[1];
      text = add(A, u, t);
    }
    // extension lines from the geometry to just past the dimension line
    for (const [p, q] of [[a, A], [b, B]] as [Vec2, Vec2][]) {
      const d = dist(p, q);
      if (d < px * 4) continue;
      const v = unit([q[0] - p[0], q[1] - p[1]]);
      segs.push([add(p, v, px * 3), add(q, v, px * 5)]);
    }
    // dimension line, stretched to reach text placed beyond the ends
    const u = unit([B[0] - A[0], B[1] - A[1]]), L = dist(A, B);
    const t = (text[0] - A[0]) * u[0] + (text[1] - A[1]) * u[1];
    segs.push([add(A, u, Math.min(0, t)), add(A, u, Math.max(L, t))]);
    arrows.push({ tip: A, dir: [-u[0], -u[1]] }, { tip: B, dir: u });
    return { text, segs, arrows };
  }

  private drawDimensions() {
    const px = this.viewer.pixelSize();
    const lines: number[] = [];
    const tris: number[] = [];
    for (const e of this.ents) {
      const g = this.dimGeometry(e);
      if (!g) continue;
      for (const [p, q] of g.segs) lines.push(p[0], p[1], 0.02, q[0], q[1], 0.02);
      for (const { tip, dir } of g.arrows) {
        const len = px * 9, w = px * 3;
        const bx = tip[0] - dir[0] * len, by = tip[1] - dir[1] * len;
        tris.push(tip[0], tip[1], 0.02, bx - dir[1] * w, by + dir[0] * w, 0.02, bx + dir[1] * w, by - dir[0] * w, 0.02);
      }
    }
    if (lines.length) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(lines, 3));
      const l = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: SKETCH_COLORS.dim, depthTest: false, transparent: true }));
      l.renderOrder = 6;
      this.group.add(l);
    }
    if (tris.length) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(tris, 3));
      const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: SKETCH_COLORS.dim, depthTest: false, side: THREE.DoubleSide, transparent: true }));
      m.renderOrder = 6;
      this.group.add(m as unknown as THREE.Line);
    }
  }

  /** Dragging a dimension's text places it; on slanted lines the position picks aligned, horizontal or vertical. */
  private startDimDrag(e: SketchEntity, down: PointerEvent) {
    if (down.button !== 0) return;
    down.stopPropagation();
    down.preventDefault();
    let moved = false;
    const onMove = (ev: PointerEvent) => {
      if (!moved && Math.hypot(ev.clientX - down.clientX, ev.clientY - down.clientY) < 3) return;
      moved = true;
      const raw = this.local(ev);
      if (!raw) return;
      if (e.t === 'circle') e.dAt = [raw[0] - e.c![0], raw[1] - e.c![1]];
      else {
        const [a, b] = e.p!;
        const mid: Vec2 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        e.dAt = [raw[0] - mid[0], raw[1] - mid[1]];
        const dx = Math.abs(b[0] - a[0]), dy = Math.abs(b[1] - a[1]), tiny = 1e-6;
        let mode: 'aligned' | 'h' | 'v' = 'aligned';
        if (dx > tiny && dy > tiny) {
          const inX = raw[0] > Math.min(a[0], b[0]) && raw[0] < Math.max(a[0], b[0]);
          const inY = raw[1] > Math.min(a[1], b[1]) && raw[1] < Math.max(a[1], b[1]);
          if (inX && !inY) mode = 'h';
          else if (inY && !inX) mode = 'v';
        }
        if (mode !== (e.dMode ?? 'aligned')) {
          // keep the geometry still: the dimension now measures what the line already is
          e.d = +(mode === 'h' ? dx : mode === 'v' ? dy : dist(a, b)).toFixed(6);
          e.dMode = mode === 'aligned' ? undefined : mode;
        }
      }
      this.render();
      this.cb.onChange(structuredClone(this.ents), structuredClone(this.cons), false);
    };
    const onUp = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (moved) this.changed(true);
      else this.openDimEditor(e, ev, e.t === 'circle' ? 'dd' : 'd');
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  private renderLabels() {
    this.layer.textContent = '';
    this.labels = [];
    for (const e of this.ents) {
      const g = this.dimGeometry(e);
      if (!g) continue;
      const b = document.createElement('button');
      b.className = 'sk-dim';
      b.textContent = (e.t === 'circle' ? '⌀' : '') + fmt(e.t === 'circle' ? e.dd! : e.d!);
      b.title = 'Drag to place, click to edit';
      b.addEventListener('pointerdown', (ev) => this.startDimDrag(e, ev));
      this.layer.appendChild(b);
      this.labels.push({ el: b, at: g.text, dx: 0, dy: 0 });
    }
    // constraint glyphs (coincident points show as shared nodes instead); can be hidden from the banner
    const stack = new Map<string, number>();
    for (const c of this.showConstraints ? this.cons : []) {
      if (c.t === 'coincident') continue;
      let at: Vec2 | null = null, dx = 0, dy = 0;
      if (c.t === 'h' || c.t === 'v') {
        const l = this.ents.find((e) => e.id === c.e);
        if (!l || l.t !== 'line') continue;
        at = [(l.p![0][0] + l.p![1][0]) / 2, (l.p![0][1] + l.p![1][1]) / 2];
        // constraint icons sit on the inner side of the line; dimensions default to the outer side
        const out = this.defaultDimAt(l);
        const [sx, sy] = this.viewer.toScreen(new THREE.Vector3(at[0], at[1], 0).applyMatrix4(this.plane));
        const [ox, oy] = this.viewer.toScreen(new THREE.Vector3(at[0] + out[0], at[1] + out[1], 0).applyMatrix4(this.plane));
        const k = Math.hypot(ox - sx, oy - sy) || 1;
        dx = (-(ox - sx) / k) * 14;
        dy = (-(oy - sy) / k) * 14;
      } else {
        at = point(this.ents, (c as { a: PtRef }).a);
        dx = 12; dy = 12;
      }
      if (!at) continue;
      const key = at[0].toFixed(3) + ',' + at[1].toFixed(3);
      const n = stack.get(key) ?? 0;
      stack.set(key, n + 1);
      const b = document.createElement('button');
      b.className = 'sk-con' + (this.selected.has(c.id) ? ' on' : '');
      b.innerHTML = ICONS[c.t];
      b.title = CON_TITLE[c.t] + ' (click, then Delete to remove)';
      b.addEventListener('pointerdown', (ev) => ev.stopPropagation());
      b.addEventListener('click', (ev) => {
        if (!ev.shiftKey) this.selected.clear();
        this.selected.add(c.id);
        this.render();
      });
      this.layer.appendChild(b);
      this.labels.push({ el: b, at, dx: dx + n * 15, dy });
    }
    this.positionLabels();
  }

  private positionLabels() {
    for (const l of this.labels) {
      const [x, y] = this.viewer.toScreen(new THREE.Vector3(l.at[0], l.at[1], 0).applyMatrix4(this.plane));
      l.el.style.transform = `translate(${x + l.dx}px, ${y + l.dy}px) translate(-50%, -50%)`;
    }
  }

  private openDimEditor(e: SketchEntity, ev: MouseEvent, which?: string) {
    this.dimEditor?.remove();
    const host = this.viewer.renderer.domElement.parentElement!;
    const r = host.getBoundingClientRect();
    const lineMeasure = () => {
      const [a, b] = e.p!;
      return e.dMode === 'h' ? Math.abs(b[0] - a[0]) : e.dMode === 'v' ? Math.abs(b[1] - a[1]) : dist(a, b);
    };
    const lineLabel = e.dMode === 'h' ? 'Horizontal' : e.dMode === 'v' ? 'Vertical' : 'Length';
    const fields: [keyof SketchEntity, string, number][] = e.t === 'line' ? [['d', lineLabel, e.d || lineMeasure()]]
      : e.t === 'circle' ? [['dd', 'Diameter', e.dd || e.r! * 2]]
      : [];
    if (!fields.length) return;
    const ed = document.createElement('div');
    ed.className = 'sk-dimedit';
    for (const [k, label, v] of fields) {
      const l = document.createElement('label');
      l.append(label);
      const inp = document.createElement('input');
      inp.dataset.k = k;
      inp.inputMode = 'decimal';
      inp.value = fmt(v);
      l.append(inp, ' mm');
      ed.append(l);
    }
    const row = document.createElement('div');
    row.className = 'row';
    const ok = document.createElement('button');
    ok.className = 'ok';
    ok.textContent = 'Apply';
    const rm = document.createElement('button');
    rm.className = 'ghost';
    rm.textContent = 'Remove';
    row.append(ok, rm);
    ed.append(row);
    ed.style.left = Math.min(ev.clientX - r.left + 10, host.clientWidth - 210) + 'px';
    ed.style.top = Math.min(ev.clientY - r.top + 10, host.clientHeight - 150) + 'px';
    ed.addEventListener('pointerdown', (k) => k.stopPropagation());
    host.append(ed);
    this.dimEditor = ed;
    const inputs = [...ed.querySelectorAll('input')];
    const first = (which && inputs.find((i) => i.dataset.k === which)) || inputs[0];
    first.focus();
    first.select();
    const close = () => { ed.remove(); this.dimEditor = null; };
    const apply = () => {
      for (const inp of inputs) {
        const v = evalNum(inp.value);
        if (v > 0) (e as unknown as Record<string, number>)[inp.dataset.k!] = v;
      }
      if (!e.dAt) e.dAt = this.defaultDimAt(e);
      solve(this.ents, this.cons);
      close();
      this.changed(true);
    };
    ok.addEventListener('click', apply);
    rm.addEventListener('click', () => {
      for (const [k] of fields) delete e[k];
      delete e.dAt;
      delete e.dMode;
      close();
      this.changed(true);
    });
    ed.addEventListener('keydown', (k) => {
      if (k.key === 'Enter') apply();
      if (k.key === 'Escape') close();
      k.stopPropagation();
    });
  }
}
