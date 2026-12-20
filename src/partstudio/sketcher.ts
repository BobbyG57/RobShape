// Sketch editing on a plane. Owns the viewport's left-button input while a sketch is open;
// the Part Studio passes changes on.
// Tools: select (drag points, lines, circle rims), line, rectangle, circle, dimension; Q toggles construction.
// Onshape-style inference: while drawing or dragging, the cursor snaps to points, midpoints, curves and
// horizontal/vertical alignments, and those snaps become constraints that the solver (solver.ts) keeps.
import * as THREE from 'three';
import type { PtRef, SketchConstraint, SketchEntity, Vec2 } from '../model/document';
import type { Viewer } from '../viewer/Viewer';
import { ORIGIN, coincidentGroup, point, pruneConstraints, rectLines, refKey, sameRef, solve, upgradeSketch } from './solver';

export type SketchTool = 'select' | 'line' | 'rect' | 'circle' | 'dim';

export const SKETCH_COLORS = { sketch: 0x2b6fdb, construction: 0x7a8594, hover: 0x9dbdf3, select: 0xe0a100, node: 0x1b2a3d, plane: 0x2b6fdb };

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

/** A THREE.Line for an entity, in sketch-plane coordinates. */
export function entityLine(e: SketchEntity, color: number, faint = false) {
  const g = new THREE.BufferGeometry().setFromPoints(entityPoints(e).map(([x, y]) => new THREE.Vector3(x, y, 0.01)));
  const m = e.construction
    ? new THREE.LineDashedMaterial({ color, dashSize: 2, gapSize: 1.5, transparent: true, opacity: faint ? 0.5 : 1, depthTest: faint })
    : new THREE.LineBasicMaterial({ color, transparent: faint, opacity: faint ? 0.6 : 1, depthTest: faint });
  const l = new THREE.Line(g, m);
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
  | { kind: 'rim'; e: SketchEntity; moved: boolean };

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
      else { this.selected.clear(); this.render(); }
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
      }
      this.render();
      return !!e;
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
      const color = this.selected.has(e.id) ? SKETCH_COLORS.select : this.hover === e.id ? SKETCH_COLORS.hover : e.construction ? SKETCH_COLORS.construction : SKETCH_COLORS.sketch;
      this.group.add(entityLine(e, color));
    }
    if (this.preview) this.group.add(entityLine(this.preview, SKETCH_COLORS.hover));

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

  private renderLabels() {
    this.layer.textContent = '';
    this.labels = [];
    for (const e of this.ents) {
      const items: { k: 'd' | 'dd'; text: string; at: Vec2; dx?: number; dy?: number }[] = [];
      if (e.t === 'line' && e.d) items.push({ k: 'd', text: fmt(e.d), at: [(e.p![0][0] + e.p![1][0]) / 2, (e.p![0][1] + e.p![1][1]) / 2], ...this.normalOffset(e, -16) });
      if (e.t === 'circle' && e.dd) items.push({ k: 'dd', text: '⌀' + fmt(e.dd), at: [e.c![0] + e.r! * 0.71, e.c![1] + e.r! * 0.71], dx: 16, dy: -10 });
      for (const it of items) {
        const b = document.createElement('button');
        b.className = 'sk-dim';
        b.textContent = it.text;
        b.title = 'Edit dimension';
        b.addEventListener('click', (ev) => this.openDimEditor(e, ev, it.k));
        this.layer.appendChild(b);
        this.labels.push({ el: b, at: it.at, dx: it.dx || 0, dy: it.dy || 0 });
      }
    }
    // constraint glyphs (coincident points show as shared nodes instead)
    const stack = new Map<string, number>();
    for (const c of this.cons) {
      if (c.t === 'coincident') continue;
      let at: Vec2 | null = null, dx = 0, dy = 0;
      if (c.t === 'h' || c.t === 'v') {
        const l = this.ents.find((e) => e.id === c.e);
        if (!l || l.t !== 'line') continue;
        at = [(l.p![0][0] + l.p![1][0]) / 2, (l.p![0][1] + l.p![1][1]) / 2];
        ({ dx, dy } = this.normalOffset(l, 14));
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

  /** Screen offset perpendicular to a line, `px` pixels to one side. */
  private normalOffset(l: SketchEntity, px: number) {
    const [a, b] = l.p!;
    const sa = this.viewer.toScreen(new THREE.Vector3(a[0], a[1], 0).applyMatrix4(this.plane));
    const sb = this.viewer.toScreen(new THREE.Vector3(b[0], b[1], 0).applyMatrix4(this.plane));
    const dx = sb[0] - sa[0], dy = sb[1] - sa[1], L = Math.hypot(dx, dy) || 1;
    let nx = -dy / L, ny = dx / L;
    if (ny < 0 || (Math.abs(ny) < 1e-6 && nx < 0)) { nx = -nx; ny = -ny; } // below / right of the line
    return { dx: nx * px, dy: ny * px };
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
    const fields: [keyof SketchEntity, string, number][] = e.t === 'line' ? [['d', 'Length', e.d || dist(e.p![0], e.p![1])]]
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
      solve(this.ents, this.cons);
      close();
      this.changed(true);
    };
    ok.addEventListener('click', apply);
    rm.addEventListener('click', () => {
      for (const [k] of fields) delete e[k];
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
