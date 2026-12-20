// Sketch editing on a plane, ported from the v0.1 part studio prototype.
// Owns the viewport's left-button input while a sketch is open; the Part Studio passes changes on.
// Tools: select (drag points), line, rectangle, circle, dimension; Q toggles construction.
// Dimensions are driving values (no constraint solver yet).
import * as THREE from 'three';
import type { SketchEntity, Vec2 } from '../model/document';
import type { Viewer } from '../viewer/Viewer';

export type SketchTool = 'select' | 'line' | 'rect' | 'circle' | 'dim';

export const SKETCH_COLORS = { sketch: 0x2b6fdb, construction: 0x7a8594, hover: 0x9dbdf3, select: 0xe0a100 };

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

interface Vertex { p: Vec2; e?: SketchEntity; k?: 'p0' | 'p1' | 'r' | 'c'; ix?: number; iy?: number; origin?: boolean }

function segDist(p: Vec2, a: Vec2, b: Vec2) {
  const dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L)) : 0;
  return dist(p, [a[0] + t * dx, a[1] + t * dy]);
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

/** Apply driving dimensions to geometry (lengths keep the start point, rectangles keep the first corner). */
export function applyDims(ents: SketchEntity[]) {
  for (const e of ents) {
    if (e.t === 'line' && e.d! > 0) {
      const [a, b] = e.p!, L = dist(a, b) || 1;
      const q: Vec2 = [+(a[0] + ((b[0] - a[0]) / L) * e.d!).toFixed(6), +(a[1] + ((b[1] - a[1]) / L) * e.d!).toFixed(6)];
      moveLineEnd(ents, b, q);
    }
    if (e.t === 'rect') {
      if (e.dw! > 0) e.p![1][0] = e.p![0][0] + Math.sign(e.p![1][0] - e.p![0][0] || 1) * e.dw!;
      if (e.dh! > 0) e.p![1][1] = e.p![0][1] + Math.sign(e.p![1][1] - e.p![0][1] || 1) * e.dh!;
    }
    if (e.t === 'circle' && e.dd! > 0) e.r = e.dd! / 2;
  }
}
// move every line endpoint coincident with `old`, so chained lines stay joined
function moveLineEnd(ents: SketchEntity[], old: Vec2, q: Vec2) {
  const o: Vec2 = [old[0], old[1]];
  for (const e of ents) if (e.t === 'line') for (let i = 0; i < 2; i++) if (dist(e.p![i], o) < 1e-6) e.p![i] = [q[0], q[1]];
}

export interface SketcherCallbacks {
  /** Entities changed. `final` is false while dragging. */
  onChange(ents: SketchEntity[], final: boolean): void;
  onHint(text: string): void;
  onToolChange(tool: SketchTool, construction: boolean): void;
}

export class Sketcher {
  ents: SketchEntity[];
  tool: SketchTool = 'line';
  construction = false;
  private group = new THREE.Group();
  private preview: SketchEntity | null = null;
  private drawState: { from: Vec2; start: Vec2 } | null = null;
  private drag: { v: Vertex; moved: boolean } | null = null;
  private hover: string | null = null;
  private selected = new Set<string>();
  private layer: HTMLDivElement;
  private labels: { el: HTMLElement; at: Vec2; dx: number; dy: number }[] = [];
  private live: HTMLDivElement;
  private dimEditor: HTMLDivElement | null = null;
  private grid: THREE.GridHelper;
  private frame = () => this.positionLabels();

  constructor(private viewer: Viewer, ents: SketchEntity[], private plane: THREE.Matrix4, private cb: SketcherCallbacks) {
    this.ents = structuredClone(ents);
    this.group.matrixAutoUpdate = false;
    this.group.matrix.copy(plane);
    viewer.overlay.add(this.group);

    this.grid = new THREE.GridHelper(400, 80, 0x9fb3cc, 0xd6dee8);
    (this.grid.material as THREE.Material).transparent = true;
    (this.grid.material as THREE.Material).opacity = 0.6;
    this.grid.matrixAutoUpdate = false;
    this.grid.matrix.copy(plane).multiply(new THREE.Matrix4().makeRotationX(Math.PI / 2));
    this.grid.renderOrder = -1;
    viewer.overlay.add(this.grid);

    const host = viewer.renderer.domElement.parentElement!;
    this.layer = document.createElement('div');
    this.layer.className = 'sk-layer';
    host.appendChild(this.layer);
    this.live = document.createElement('div');
    this.live.className = 'sk-live';
    this.live.hidden = true;
    host.appendChild(this.live);
    viewer.frameListeners.add(this.frame);

    viewer.interaction = {
      down: (e) => this.down(e),
      move: (e) => this.move(e),
      hover: (e) => this.move(e),
      up: () => this.up(),
      click: () => true,
      leave: () => this.setHover(null),
    };
    window.addEventListener('keydown', this.onKey);
    this.setTool('line');
  }

  dispose() {
    window.removeEventListener('keydown', this.onKey);
    this.viewer.interaction = null;
    this.viewer.frameListeners.delete(this.frame);
    this.viewer.overlay.remove(this.group, this.grid);
    this.disposeGroup();
    this.grid.geometry.dispose();
    this.layer.remove();
    this.live.remove();
    this.viewer.setCursor('');
  }

  setPlane(m: THREE.Matrix4) {
    this.plane = m;
    this.group.matrix.copy(m);
    this.grid.matrix.copy(m).multiply(new THREE.Matrix4().makeRotationX(Math.PI / 2));
    this.render();
  }

  setTool(t: SketchTool) {
    this.tool = t;
    this.drawState = null;
    this.preview = null;
    this.live.hidden = true;
    this.viewer.setCursor(t === 'select' ? '' : 'crosshair');
    this.cb.onToolChange(t, this.construction);
    this.hint();
    this.render();
  }

  /** Q: toggles selected entities between regular and construction, or the mode for new entities. */
  toggleConstruction() {
    if (this.selected.size) {
      const on = !this.ents.find((e) => this.selected.has(e.id))?.construction;
      for (const e of this.ents) if (this.selected.has(e.id)) e.construction = on || undefined;
      this.changed(true);
    } else {
      this.construction = !this.construction;
      this.cb.onToolChange(this.tool, this.construction);
    }
  }

  deleteSelected() {
    if (!this.selected.size) return;
    this.ents = this.ents.filter((e) => !this.selected.has(e.id));
    this.selected.clear();
    this.changed(true);
  }

  // ---------- input ----------
  private onKey = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement;
    if (t.closest('input, select, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'escape') {
      if (this.drawState) { this.drawState = null; this.preview = null; this.live.hidden = true; this.hint(); this.render(); }
      else this.setTool('select');
    } else if (k === 'l') this.setTool('line');
    else if (k === 'g' || k === 'r') this.setTool('rect');
    else if (k === 'c') this.setTool('circle');
    else if (k === 'd') this.setTool('dim');
    else if (k === 's' && !e.shiftKey) this.setTool('select');
    else if (k === 'q') this.toggleConstruction();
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
    const out: Vertex[] = [{ p: [0, 0], origin: true }];
    for (const e of this.ents) {
      if (e.t === 'line') e.p!.forEach((p, i) => out.push({ p, e, k: i ? 'p1' : 'p0' }));
      if (e.t === 'rect') {
        const [[a, b], [c, d]] = e.p!;
        ([[a, b, 0, 0], [c, b, 1, 0], [c, d, 1, 1], [a, d, 0, 1]] as const).forEach(([x, y, ix, iy]) => out.push({ p: [x, y], e, k: 'r', ix, iy }));
      }
      if (e.t === 'circle') out.push({ p: e.c!, e, k: 'c' });
    }
    return out;
  }

  private snap(p: Vec2, from?: Vec2): { p: Vec2; snapped: boolean } {
    const tol = this.viewer.pixelSize() * 9;
    let best: Vec2 | null = null, bd = tol;
    const d0 = this.drag?.v;
    for (const v of this.vertices()) {
      if (d0 && v.e === d0.e && v.k === d0.k && v.ix === d0.ix && v.iy === d0.iy) continue;
      const d = dist(p, v.p);
      if (d < bd) { bd = d; best = v.p; }
    }
    if (best) return { p: [best[0], best[1]], snapped: true };
    const step = niceStep(this.viewer.pixelSize() * 12);
    let q: Vec2 = [Math.round(p[0] / step) * step, Math.round(p[1] / step) * step];
    if (from) { // horizontal / vertical inference
      if (Math.abs(q[1] - from[1]) < tol * 1.2) q = [q[0], from[1]];
      else if (Math.abs(q[0] - from[0]) < tol * 1.2) q = [from[0], q[1]];
    }
    return { p: [+q[0].toFixed(4), +q[1].toFixed(4)], snapped: false };
  }

  private pickEntity(p: Vec2) {
    const tol = this.viewer.pixelSize() * 8;
    let best: SketchEntity | null = null, bd = tol;
    for (const e of this.ents) { const d = entityDist(e, p); if (d < bd) { bd = d; best = e; } }
    return best;
  }
  private pickVertex(p: Vec2) {
    const tol = this.viewer.pixelSize() * 8;
    return this.vertices().find((v) => !v.origin && dist(p, v.p) < tol) || null;
  }

  private moveVertex(v: Vertex, q: Vec2) {
    const e = v.e!;
    if (v.k === 'c') e.c = q;
    else if (v.k === 'r') { e.p![v.ix!][0] = q[0]; e.p![v.iy!][1] = q[1]; }
    else moveLineEnd(this.ents, v.p, q);
    v.p = q;
  }

  private down(ev: PointerEvent): boolean {
    const raw = this.local(ev);
    if (!raw) return false;
    if (this.tool === 'select') {
      const v = this.pickVertex(raw);
      if (v) {
        // keep a copy of the vertex position; entities are edited in place while dragging
        this.drag = { v: { ...v, p: [v.p[0], v.p[1]] }, moved: false };
        return true;
      }
      const e = this.pickEntity(raw);
      if (!ev.shiftKey) this.selected.clear();
      if (e) (this.selected.has(e.id) && ev.shiftKey ? this.selected.delete(e.id) : this.selected.add(e.id));
      this.render();
      return false;
    }
    if (this.tool === 'dim') {
      const e = this.pickEntity(raw);
      if (e) this.openDimEditor(e, ev);
      return false;
    }
    const s = this.snap(raw, this.drawState?.from).p;
    if (!this.drawState) { this.drawState = { from: s, start: s }; this.hint(); return false; }
    const a = this.drawState.from;
    if (dist(a, s) < 1e-6) return false;
    const base = this.construction ? { construction: true } : {};
    if (this.tool === 'line') {
      this.ents.push({ id: uid(), t: 'line', p: [a, s], ...base });
      if (dist(s, this.drawState.start) < 1e-6) this.drawState = null; // closed the loop
      else this.drawState.from = s;
    } else if (this.tool === 'rect') {
      if (Math.abs(a[0] - s[0]) < 1e-6 || Math.abs(a[1] - s[1]) < 1e-6) return false;
      this.ents.push({ id: uid(), t: 'rect', p: [a, s], ...base });
      this.drawState = null;
    } else if (this.tool === 'circle') {
      this.ents.push({ id: uid(), t: 'circle', c: a, r: +dist(a, s).toFixed(4), ...base });
      this.drawState = null;
    }
    this.preview = null;
    this.live.hidden = true;
    this.hint();
    this.changed(true);
    return false;
  }

  private move(ev: PointerEvent) {
    const raw = this.local(ev);
    if (!raw) return;
    if (this.drag) {
      this.moveVertex(this.drag.v, this.snap(raw).p);
      this.drag.moved = true;
      applyDims(this.ents);
      this.changed(false);
      return;
    }
    if (this.tool === 'select' || this.tool === 'dim') {
      const v = this.tool === 'select' ? this.pickVertex(raw) : null;
      const e = v ? null : this.pickEntity(raw);
      this.viewer.setCursor(v ? 'move' : e ? 'pointer' : this.tool === 'dim' ? 'crosshair' : '');
      this.setHover(e ? e.id : null);
      return;
    }
    if (!this.drawState) return;
    const s = this.snap(raw, this.drawState.from);
    const a = this.drawState.from;
    const c = this.construction || undefined;
    if (this.tool === 'line') this.preview = { id: 'preview', t: 'line', p: [a, s.p], construction: c };
    if (this.tool === 'rect') this.preview = { id: 'preview', t: 'rect', p: [a, s.p], construction: c };
    if (this.tool === 'circle') this.preview = { id: 'preview', t: 'circle', c: a, r: dist(a, s.p), construction: c };
    this.showLive(ev);
    this.render();
  }

  private up() {
    if (this.drag) {
      const moved = this.drag.moved;
      this.drag = null;
      if (moved) this.changed(true);
    }
  }

  private setHover(id: string | null) {
    if (id === this.hover) return;
    this.hover = id;
    this.render();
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
      select: 'Click to select, drag points to move. Q toggles construction, Delete removes.',
      line: this.drawState ? 'Click the next point. Click the first point to close, Esc to stop.' : 'Click the start point.',
      rect: this.drawState ? 'Click the opposite corner.' : 'Click the first corner.',
      circle: this.drawState ? 'Click to set the radius.' : 'Click the centre.',
      dim: 'Click a line, rectangle or circle to set its size.',
    };
    this.cb.onHint(h[this.tool]);
  }

  private changed(final: boolean) {
    this.render();
    this.cb.onChange(structuredClone(this.ents), final);
  }

  // ---------- drawing ----------
  private disposeGroup() {
    for (const c of [...this.group.children]) {
      const l = c as THREE.Line;
      l.geometry.dispose();
      (l.material as THREE.Material).dispose();
      this.group.remove(c);
    }
  }

  render() {
    this.disposeGroup();
    for (const e of this.ents) {
      const color = this.selected.has(e.id) ? SKETCH_COLORS.select : this.hover === e.id ? SKETCH_COLORS.hover : e.construction ? SKETCH_COLORS.construction : SKETCH_COLORS.sketch;
      this.group.add(entityLine(e, color));
    }
    if (this.preview) this.group.add(entityLine(this.preview, SKETCH_COLORS.hover));
    // origin point
    const dot = new THREE.Points(
      new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0.02)]),
      new THREE.PointsMaterial({ color: SKETCH_COLORS.sketch, size: 6, sizeAttenuation: false, depthTest: false }),
    );
    this.group.add(dot as unknown as THREE.Line);
    this.renderLabels();
  }

  private renderLabels() {
    this.layer.textContent = '';
    this.labels = [];
    for (const e of this.ents) {
      const items: { k: 'd' | 'dw' | 'dh' | 'dd'; text: string; at: Vec2; dx?: number; dy?: number }[] = [];
      if (e.t === 'line' && e.d) items.push({ k: 'd', text: fmt(e.d), at: [(e.p![0][0] + e.p![1][0]) / 2, (e.p![0][1] + e.p![1][1]) / 2] });
      if (e.t === 'rect') {
        const [[a, b], [c, d]] = e.p!;
        if (e.dw) items.push({ k: 'dw', text: fmt(e.dw), at: [(a + c) / 2, Math.max(b, d)], dy: -14 });
        if (e.dh) items.push({ k: 'dh', text: fmt(e.dh), at: [Math.max(a, c), (b + d) / 2], dx: 22 });
      }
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
    const fields: [keyof SketchEntity, string, number][] = e.t === 'line' ? [['d', 'Length', e.d || dist(e.p![0], e.p![1])]]
      : e.t === 'circle' ? [['dd', 'Diameter', e.dd || e.r! * 2]]
      : [['dw', 'Width', e.dw || Math.abs(e.p![1][0] - e.p![0][0])], ['dh', 'Height', e.dh || Math.abs(e.p![1][1] - e.p![0][1])]];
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
      applyDims(this.ents);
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
