// Sketch editing on a plane. Owns the viewport's left-button input while a sketch is open;
// the Part Studio passes changes on.
// Tools: select, line, midpoint line, rectangle, circle, slot, 3-point arc, tangent arc, spline, inscribed polygon,
// dimension, trim, sketch fillet, mirror, use (project model edges); offset and linear pattern act on the
// selection; constraint tools (coincident, concentric, parallel, fix, equal...) act on the selection or picks.
// Q toggles construction.
// Onshape-style inference: while drawing or dragging, the cursor snaps to points, midpoints, curves and
// horizontal/vertical alignments, and those snaps become constraints that the solver (solver.ts) keeps.
import * as THREE from 'three';
import { Line2 } from 'three/examples/jsm/lines/Line2.js';
import { LineGeometry } from 'three/examples/jsm/lines/LineGeometry.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { withKey } from '../commands/shortcuts';
import { niceStep } from './handles';
import type { DistanceDim, PtRef, SketchConstraint, SketchEntity, Vec2 } from '../model/document';
import type { Viewer } from '../viewer/Viewer';
import { COLORS as VIEW_COLORS } from '../viewer/Viewer';
import { ORIGIN, analyzeDof, dimItem, distanceSpan, measureDistance, findConflicts, withoutItem, type Conflicts, coincidentGroup, entityRefs, point, pruneConstraints, rectLines, refKey, sameRef, solve, upgradeSketch } from './solver';
import { arcInfo, inSweep, sampleEntity } from '../kernel/sketchGeom.js';
import * as ops from './sketchOps';
import { formatLength, getUnits, MM_PER, niceDefault, parseInput, parseLength, showLength, subscribeUnits } from '../model/units';

export type SketchTool =
  | 'select' | 'line' | 'midline' | 'rect' | 'circle' | 'arc' | 'tarc' | 'spline' | 'polygon' | 'slot'
  | 'dim' | 'trim' | 'fillet' | 'mirror' | 'use' | 'con';

export const SKETCH_COLORS = { sketch: 0x2b6fdb, construction: 0x7a8594, hover: 0x9dbdf3, select: 0xe0a100, node: 0x1b2a3d, plane: 0x2b6fdb, dim: 0x26364a, defined: 0x111a26, selectLine: 0xc77d00, conflict: 0xd93025 };

/** Sketch line weights in screen pixels (WebGL's own lines are always 1 px, so these are Line2 "fat" lines). */
export const SKETCH_WEIGHT = { line: 2.25, construction: 1.5, preview: 1.75, faint: 1.5 };

const uid = () => Math.random().toString(36).slice(2, 9);
const dist = (a: Vec2, b: Vec2) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const fmt = (v: number) => String(+(+v).toFixed(3));
/** A length (mm) on a sketch dimension: bare numbers in mm documents (as before), 1.25" or 3' 6" otherwise. */
const dimText = (mm: number) => (getUnits() === 'mm' ? fmt(mm) : showLength(mm));
/** A length (mm) in the live readout while drawing. */
const liveText = (mm: number) => showLength(mm, getUnits(), 2);

export function entityPoints(e: SketchEntity): Vec2[] {
  return sampleEntity(e);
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

/** A fat polyline (previews). */
function polyLine(pts: Vec2[], color: number, width: number) {
  const geo = new LineGeometry();
  geo.setPositions(pts.flatMap(([x, y]) => [x, y, 0.01]));
  const l = new Line2(geo, new LineMaterial({ color, linewidth: width, transparent: true, depthTest: false }));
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
  equal: '<svg viewBox="0 0 12 12"><path d="M2 4h8M2 8h8" stroke-width="1.6"/></svg>',
  tangent: '<svg viewBox="0 0 12 12"><circle cx="6" cy="7" r="3.4" stroke-width="1.3"/><path d="M1 3.6h10" stroke-width="1.4"/></svg>',
  parallel: '<svg viewBox="0 0 12 12"><path d="M2 9.5L6.5 2M5.5 10L10 2.5" stroke-width="1.6"/></svg>',
  perpendicular: '<svg viewBox="0 0 12 12"><path d="M1.5 10h9M6 10V1.5" stroke-width="1.6"/></svg>',
  concentric: '<svg viewBox="0 0 12 12"><circle cx="6" cy="6" r="4.8" stroke-width="1.2"/><circle cx="6" cy="6" r="2.2" stroke-width="1.2"/></svg>',
  fix: '<svg viewBox="0 0 12 12"><path d="M3.8 1.5h4.4l-.8 3.6 2 2.2H2.6l2-2.2z" class="f"/><path d="M6 7v4" stroke-width="1.3"/></svg>',
  symmetric: '<svg viewBox="0 0 12 12"><path d="M6 1v10" stroke-width="1" stroke-dasharray="1.5 1.2"/><path d="M1.5 4l2.5 2-2.5 2zM10.5 4L8 6l2.5 2z" class="f"/></svg>',
};
const CON_TITLE: Record<string, string> = {
  h: 'Horizontal', v: 'Vertical', coincident: 'Coincident', midpoint: 'Midpoint', onCurve: 'Coincident (on curve)',
  equal: 'Equal', tangent: 'Tangent', symmetric: 'Symmetric',
  parallel: 'Parallel', perpendicular: 'Perpendicular', concentric: 'Concentric', fix: 'Fix',
};
const ENTITY_NAME: Record<SketchEntity['t'], string> = { line: 'Line', circle: 'Circle', arc: 'Arc', spline: 'Spline', rect: 'Rectangle' };

/** One line of the constraint manager: a constraint or a dimension. */
export interface SketchItem {
  id: string;
  look: ops.ConstraintLook | 'length' | 'diameter' | 'radius';
  title: string;
  /** what it acts on, such as "Line 2, Circle 1 centre" */
  on: string;
  /** ids of the entities, and keys of the points, it acts on */
  refs: string[];
  /** dimensions: the size shown, and the formula behind it */
  value?: string;
  formula?: string;
  /** cannot hold together with the others */
  bad: boolean;
  selected: boolean;
}

interface Vertex { r: PtRef; p: Vec2 }
type Snap = { t: 'coincident'; r: PtRef } | { t: 'midpoint'; e: string } | { t: 'onCurve'; e: string };
interface Inference { p: Vec2; snap?: Snap; axis?: 'h' | 'v'; guides: [Vec2, Vec2][] }

type Drag =
  | { kind: 'pt'; r: PtRef; group: Set<string>; moved: boolean; inf?: Inference; additive?: boolean }
  | { kind: 'ent'; e: SketchEntity; at: Vec2; refs: PtRef[]; orig: Vec2[]; moved: boolean }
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
  if (e.t === 'arc') {
    const { r } = arcInfo(e);
    return inSweep(e, Math.atan2(p[1] - e.c![1], p[0] - e.c![0])) ? Math.abs(dist(p, e.c!) - r) : Math.min(dist(p, e.p![0]), dist(p, e.p![1]));
  }
  const pts = entityPoints(e);
  let d = Infinity;
  for (let i = 0; i < pts.length - 1; i++) d = Math.min(d, segDist(p, pts[i], pts[i + 1]));
  return d;
}
/** A length typed in a sketch box, in mm (a bare number is in the document unit). */
export const evalLength = (s: string) => parseLength(s);
/** Say under a sketch form's fields why one was not accepted, and go back to it. */
function showInputError(form: HTMLElement, inp: HTMLInputElement, text: string) {
  let el = form.querySelector<HTMLElement>('.sk-error');
  if (!el) {
    el = document.createElement('small');
    el.className = 'sk-error';
    el.setAttribute('role', 'alert');
    form.querySelector('.row')!.before(el);
  }
  el.textContent = text;
  inp.focus();
  inp.select();
}

/** What the dimension tool has picked: a point, or a line, circle or arc. */
type DimPick = { r: PtRef } | { e: string };
/** Make a form's field ready to type in. A form opened on pointer down would lose the focus again to the mouse press of the same click, so that press is held back. */
function focusField(inp?: HTMLInputElement) {
  inp?.focus();
  inp?.select();
  const hold = (e: Event) => e.preventDefault();
  const end = () => {
    window.removeEventListener('mousedown', hold, true);
    window.removeEventListener('pointerdown', end, true);
    window.removeEventListener('pointerup', end, true);
  };
  window.addEventListener('mousedown', hold, true);
  window.addEventListener('pointerdown', end, true);
  window.addEventListener('pointerup', end, true);
}

export interface SketcherCallbacks {
  /** Entities or constraints changed. `final` is false while dragging. */
  onChange(ents: SketchEntity[], cons: SketchConstraint[], final: boolean): void;
  onHint(text: string): void;
  onToolChange(tool: SketchTool, construction: boolean, conKind: string | null): void;
  /** Constraint status and selection, for the sketch banner. dof = 0 means fully defined. */
  /** the sketch's own undo and redo steps became available or ran out */
  onSteps?: (canUndo: boolean, canRedo: boolean) => void;
  onStatus?(s: SketchStatus): void;
}

export interface SketchStatus {
  dof: number;
  /** over defined: how many constraints and dimensions conflict (drawn red) */
  conflicts: number;
  /** the newest conflicting item whose deletion fixes the sketch, and its name for a button */
  fix?: { id: string; label: string };
  selected: number;
  /** sides of the inscribed polygon tool */
  sides: number;
}

export class Sketcher {
  ents: SketchEntity[];
  cons: SketchConstraint[];
  tool: SketchTool = 'line';
  construction = false;
  private group = new THREE.Group();
  private planeGroup = new THREE.Group();
  private preview: SketchEntity | null = null;
  private previewPoly: Vec2[] | null = null;
  private inference: Inference | null = null;
  private drawState: {
    from: Vec2; start: Vec2; startInf: Inference; chainRef?: PtRef; chainStart?: PtRef;
    /** 3-point arc and slot: the end point once placed */ end?: Vec2; endInf?: Inference;
    /** spline: points so far */ pts?: Vec2[]; infs?: Inference[];
    /** tangent arc: the curve end it leaves from, and its direction */ startRef?: PtRef; tangent?: Vec2; fromEnt?: string;
  } | null = null;
  private selPts = new Set<string>();
  sides = 6;
  private filletRadius = 0;
  private mirrorAxis: string | null = null;
  private conKind: ops.ConstraintKind | null = null;
  private hoverEdge: THREE.LineSegments | null = null;
  private drag: Drag | null = null;
  private dof: { dof: number; free: Set<string> } = { dof: 0, free: new Set() };
  private conflict: Conflicts = { items: [], entities: new Set(), fixes: [] };
  private showConstraints = true;
  private boxEl: HTMLDivElement;
  private hover: string | null = null;
  private hoverVertex: string | null = null;
  /** the constraint pointed at in the constraint manager */
  private hoverItem: SketchItem | null = null;
  private selected = new Set<string>();
  private layer: HTMLDivElement;
  private labels: { el: HTMLElement; at: Vec2; dx: number; dy: number }[] = [];
  private live: HTMLDivElement;
  private inferEl: HTMLDivElement;
  private dimEditor: HTMLDivElement | null = null;
  /** dimension tool: the first thing picked, waiting for a second one or a placement click (its own size) */
  private dimFirst: DimPick | null = null;
  /** dimension tool: a distance following the pointer until a click places it */
  private dimPlace: DistanceDim | null = null;
  /** undo steps of this sketch: the states before and after `now` */
  private past: string[] = [];
  private future: string[] = [];
  private now = '';
  private frame = () => this.positionLabels();
  private offUnits: () => void;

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
    this.offUnits = subscribeUnits(() => { this.dimEditor?.remove(); this.dimEditor = null; this.render(); });

    viewer.interaction = {
      down: (e) => this.down(e),
      move: (e) => this.move(e),
      hover: (e) => this.move(e),
      up: () => this.up(),
      click: () => true,
      dblclick: () => { if (this.tool === 'spline') { this.finishSpline(); this.hint(); } },
      leave: () => { this.setHover(null); this.inferEl.hidden = true; },
    };
    window.addEventListener('keydown', this.onKey);
    this.buildPlane();
    this.analyze();
    this.now = this.snapshot();
    this.setTool('line');
    if (up.changed) this.cb.onChange(structuredClone(this.ents), structuredClone(this.cons), true);
  }

  dispose() {
    this.offUnits();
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

  // ---------- undo ----------
  private snapshot() { return JSON.stringify([this.ents, this.cons]); }

  /** Make what changed one undo step. */
  private record() {
    const s = this.snapshot();
    if (s === this.now) return;
    this.past.push(this.now);
    if (this.past.length > 200) this.past.shift();
    this.future = [];
    this.now = s;
    this.cb.onSteps?.(true, false);
  }

  undo() { this.step(this.past, this.future); }
  redo() { this.step(this.future, this.past); }

  private step(from: string[], to: string[]) {
    // a half-drawn shape goes first, and stays gone
    this.drawState = null;
    this.drag = null;
    const s = from.pop();
    if (s !== undefined) {
      to.push(this.now);
      this.now = s;
      [this.ents, this.cons] = JSON.parse(s);
      this.selected.clear();
      this.selPts.clear();
    }
    this.dimEditor?.remove();
    this.dimEditor = null;
    this.setTool(this.tool === 'con' ? 'select' : this.tool);
    this.analyze();
    this.render();
    this.cb.onSteps?.(this.past.length > 0, this.future.length > 0);
    this.cb.onChange(structuredClone(this.ents), structuredClone(this.cons), true);
  }

  setPlane(m: THREE.Matrix4) {
    this.plane = m;
    this.group.matrix.copy(m);
    this.planeGroup.matrix.copy(m);
    this.buildPlane();
    this.render();
  }

  setTool(t: SketchTool) {
    if (this.tool === 'spline' && t !== 'spline') this.finishSpline();
    this.tool = t;
    if (t !== 'con') this.conKind = null;
    if (t !== 'mirror') this.mirrorAxis = null;
    this.dimFirst = null;
    this.dimPlace = null;
    this.paintEdge(null);
    this.drawState = null;
    this.preview = null; this.previewPoly = null;
    this.inference = null;
    this.live.hidden = true;
    this.inferEl.hidden = true;
    this.viewer.setCursor(t === 'select' ? '' : 'crosshair');
    this.cb.onToolChange(t, this.construction, this.conKind);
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
      this.cb.onToolChange(this.tool, this.construction, this.conKind);
    }
  }

  /**
   * A constraint tool (I, E, T, Shift+M, H, V). With a fitting selection it applies at once; otherwise it
   * becomes the active tool and each click adds to the selection until the constraint can be made.
   */
  constrain(kind: ops.ConstraintKind) {
    if (this.tryConstraint(kind)) return;
    this.setTool('con');
    this.conKind = kind;
    this.cb.onToolChange('con', this.construction, kind);
    this.hint();
  }

  private selectedPts(): PtRef[] {
    return [...this.selPts].map((k) => { const i = k.lastIndexOf(':'); return { e: k.slice(0, i), k: k.slice(i + 1) }; });
  }

  private tryConstraint(kind: ops.ConstraintKind) {
    const made = ops.constraintFor(kind, this.ents, [...this.selected].filter((id) => this.ents.some((e) => e.id === id)), this.selectedPts(), this.cons);
    if (!made) return false;
    if (kind === 'fix' && !made.length) {
      // everything picked is already fixed: Fix again lets it go
      const off = ops.fixesOn(this.cons, [...this.selected], this.selectedPts());
      this.cons = this.cons.filter((c) => !off.includes(c));
    }
    if (kind === 'h' || kind === 'v') {
      const ids = new Set(made.map((c) => (c as { e: string }).e));
      this.cons = this.cons.filter((c) => !((c.t === 'h' || c.t === 'v') && ids.has(c.e)));
    }
    this.cons.push(...made);
    solve(this.ents, this.cons);
    this.selected.clear();
    this.selPts.clear();
    this.changed(true);
    return true;
  }

  // ---------- selection actions: offset, linear pattern ----------
  private selectedEnts() {
    return this.ents.filter((e) => this.selected.has(e.id));
  }

  offsetSelected(anchor?: { clientX: number; clientY: number }) {
    const ids = this.selectedEnts().filter((e) => e.t === 'line' || e.t === 'arc' || e.t === 'circle').map((e) => e.id);
    if (!ids.length) { this.cb.onHint('Select the lines, arcs or circles to offset first, then press ' + withKey('Offset', 'tool.offset') + '.'); return; }
    this.openForm(anchor, 'Offset', [['d', 'Distance', niceDefault(5), true]], (v) => {
      const r = ops.offset(this.ents, ids, v.d);
      this.ents.push(...r.ents);
      this.cons.push(...r.cons);
      this.selected = new Set(r.ents.map((e) => e.id));
      this.changed(true);
    }, 'Positive goes outward on closed shapes; use a negative distance for inward.');
  }

  /** Slot: round the selected lines, which become its centreline; with none selected, the tool to draw one. */
  slot(anchor?: { clientX: number; clientY: number }) {
    const lines = this.tool === 'select' ? this.selectedEnts().filter((e) => e.t === 'line') : [];
    if (!lines.length) { this.setTool('slot'); return; }
    this.openForm(anchor, 'Slot', [['w', 'Width', niceDefault(6), true]], (v, exprs) => {
      if (!(v.w > 0)) { this.cb.onHint('A slot must be wider than zero.'); return; }
      for (const l of lines) {
        const r = ops.slot(l, v.w, l.construction && this.construction);
        l.construction = true;
        this.ents.push(...r.ents);
        this.cons.push(...r.cons, ops.slotWidth(r.sides, v.w, exprs.w));
      }
      this.selected.clear();
      solve(this.ents, this.cons);
      this.changed(true);
    }, 'The line becomes the centre of the slot.');
  }

  patternSelected(anchor?: { clientX: number; clientY: number }) {
    const ids = this.selectedEnts().map((e) => e.id);
    if (!ids.length) { this.cb.onHint('Select what to pattern first, then press Linear pattern.'); return; }
    this.openForm(anchor, 'Linear pattern', [['n', 'Count', 3], ['dx', 'Step X', niceDefault(20), true], ['dy', 'Step Y', 0, true]], (v) => {
      const n = Math.max(2, Math.round(v.n));
      const r = ops.pattern(this.ents, this.cons, ids, n, v.dx, v.dy);
      this.ents.push(...r.ents);
      this.cons.push(...r.cons);
      this.changed(true);
    }, 'Count includes the original. Copies keep equal sizes.');
  }

  private finishSpline() {
    const ds = this.drawState;
    if (!ds?.pts || ds.pts.length < 2) return;
    const sp: SketchEntity = { id: uid(), t: 'spline', pts: ds.pts.map((p) => [p[0], p[1]] as Vec2), ...(this.construction ? { construction: true } : {}) };
    this.ents.push(sp);
    ds.infs!.forEach((inf, i) => this.addSnap({ e: sp.id, k: 's' + i }, inf));
    this.drawState = null;
    this.preview = null; this.previewPoly = null;
    solve(this.ents, this.cons);
    this.changed(true);
  }

  setShowConstraints(on: boolean) {
    this.showConstraints = on;
    this.render();
  }

  private analyze() {
    this.dof = analyzeDof(structuredClone(this.ents), this.cons);
    this.conflict = findConflicts(this.ents, this.cons);
    // offer to delete what was just added or changed first, like undoing the last step
    const now = this.itemValues();
    const touched = [...now].filter(([k, v]) => this.lastValues.get(k) !== v).map(([k]) => k);
    if (touched.length) this.lastTouched = touched;
    this.lastValues = now;
    const recent = this.conflict.fixes.filter((id) => this.lastTouched.includes(id));
    this.conflict.fixes = [...recent, ...this.conflict.fixes.filter((id) => !recent.includes(id))];
    this.status();
  }

  private lastValues = new Map<string, string>();
  private lastTouched: string[] = [];
  /** every constraint and driving dimension with its value, to see which one an edit added or changed */
  private itemValues() {
    const m = new Map<string, string>();
    for (const c of this.cons) m.set(c.id, c.t === 'angle' || c.t === 'distance' ? String(c.v) : c.t);
    for (const e of this.ents) {
      const v = e.d ?? e.dd ?? e.dr;
      if (v) m.set(dimItem(e.id), String(v) + (e.dMode ?? ''));
    }
    return m;
  }

  /** Name of a constraint or dimension, for the "Delete ..." button. */
  private itemLabel(id: string) {
    if (id.startsWith('dim:')) {
      const e = this.ents.find((x) => x.id === id.slice(4));
      return e ? 'dimension ' + (e.t === 'circle' ? '⌀' + dimText(e.dd!) : e.t === 'arc' ? 'R' + dimText(e.dr!) : dimText(e.d!)) : 'dimension';
    }
    const c = this.cons.find((x) => x.id === id);
    return !c ? 'constraint' : c.t === 'angle' ? `angle ${fmt(c.v)}°` : c.t === 'distance' ? `dimension ${dimText(c.v)}` : CON_TITLE[ops.lookOf(c)] ?? c.t;
  }

  // ---------- constraint manager ----------
  /** Every constraint and dimension, dimensions last, newest first within each. */
  items(): SketchItem[] {
    const count: Record<string, number> = {};
    const names = new Map([['origin', 'Origin']]);
    for (const e of this.ents) names.set(e.id, `${ENTITY_NAME[e.t]} ${(count[e.t] = (count[e.t] ?? 0) + 1)}`);
    const name = (r: PtRef) => (names.get(r.e) ?? '') + (r.e === 'origin' ? '' : r.k === 'p0' ? ' start' : r.k === 'p1' ? ' end' : r.k === 'c' ? ' centre' : ` point ${+r.k.slice(1) + 1}`);
    const flags = (id: string) => ({ id, bad: this.conflict.items.includes(id), selected: this.selected.has(id) });
    const cons = this.cons.map((c): SketchItem => {
      const x = c as { a?: PtRef; b?: PtRef; e?: string; f?: string };
      const pts = [x.a, x.b].filter(Boolean) as PtRef[], ids = [x.e, x.f].filter(Boolean) as string[];
      const look = ops.lookOf(c);
      const on = look === 'concentric' ? pts.map((p) => names.get(p.e)) : [...pts.map(name), ...ids.map((i) => names.get(i))];
      const dim = c.t === 'angle' ? { value: fmt(c.v) + '°', formula: c.expr } : c.t === 'distance' ? { value: dimText(c.v), formula: c.expr } : {};
      return { ...flags(c.id), look, title: c.t === 'angle' ? 'Angle' : c.t === 'distance' ? 'Distance' : CON_TITLE[look], on: on.join(', '), refs: [...pts.map(refKey), ...pts.filter((p) => p.k === 'c').map((p) => p.e), ...ids], ...dim };
    });
    const sizes = this.ents.flatMap((e): SketchItem[] => {
      const [look, title, v] = e.t === 'line' ? (['length', 'Length', e.d] as const) : e.t === 'circle' ? (['diameter', 'Diameter', e.dd] as const) : (['radius', 'Radius', e.dr] as const);
      return v ? [{ ...flags(dimItem(e.id)), look, title, on: names.get(e.id)!, refs: [e.id], value: dimText(v), formula: Object.values(e.exprs ?? {})[0] }] : [];
    });
    const isSize = (i: SketchItem) => i.value !== undefined;
    return [...cons.filter((i) => !isSize(i)).reverse(), ...sizes.reverse(), ...cons.filter(isSize).reverse()];
  }

  /** Selected geometry, as the ids and point keys an item's refs use (points with all that share their place). */
  selectedRefs(): string[] {
    return [...this.selectedEnts().map((e) => e.id), ...this.selectedPts().flatMap((p) => coincidentGroup(this.cons, p).map(refKey))];
  }

  pointAt(item: SketchItem | null) {
    if (item?.id === this.hoverItem?.id) return;
    this.hoverItem = item;
    this.render();
  }

  /** Select a constraint or dimension, as clicking its icon in the view does. */
  selectItem(id: string, additive = false) {
    if (!additive) { this.selected.clear(); this.selPts.clear(); }
    if (additive && this.selected.has(id)) this.selected.delete(id);
    else this.selected.add(id);
    this.render();
    this.status();
  }

  /** Open the size box of a dimension. */
  editItem(id: string, ev: { clientX: number; clientY: number }) {
    const c = this.cons.find((x) => x.id === id);
    if (c?.t === 'angle') this.openAngleEditor(c, ev);
    else if (c?.t === 'distance') this.openDistanceEditor(c, ev);
    else {
      const e = this.ents.find((x) => dimItem(x.id) === id);
      if (e) this.openDimEditor(e, ev);
    }
  }

  /** Delete one constraint or driving dimension (from the over-defined banner). */
  removeItem(id: string) {
    const r = withoutItem(this.ents, this.cons, id);
    this.cons = r.cons;
    this.selected.delete(id);
    this.hoverItem = null;
    solve(this.ents, this.cons);
    this.changed(true);
  }

  private status() {
    const fix = this.conflict.fixes[0];
    this.cb.onStatus?.({ dof: this.dof.dof, conflicts: this.conflict.items.length, fix: fix ? { id: fix, label: this.itemLabel(fix) } : undefined, selected: this.ents.filter((e) => this.selected.has(e.id)).length + this.selPts.size, sides: this.sides });
  }

  /**
   * Right click (Onshape): ends a half-drawn shape, selects what is under the pointer unless it is already
   * selected (so a right click on a selection keeps it), and says what the context menu can offer.
   */
  contextPick(ev: { clientX: number; clientY: number }): { ents: number; pts: number; constraints: ops.ConstraintKind[]; fixed: boolean; lines: boolean } {
    if (this.tool === 'spline' && this.drawState) this.finishSpline();
    else if (this.drawState || this.dimFirst || this.dimPlace) {
      this.drawState = null;
      this.dimFirst = null;
      this.dimPlace = null;
      this.preview = null; this.previewPoly = null; this.inference = null;
      this.live.hidden = true; this.inferEl.hidden = true;
      this.hint();
    }
    const raw = this.local(ev);
    if (raw) {
      const v = this.pickVertex(raw);
      const e = v ? null : this.pickEntity(raw);
      if (v && !this.selPts.has(refKey(v.r))) {
        this.selected.clear();
        this.selPts.clear();
        this.selPts.add(refKey(v.r));
      } else if (e && !this.selected.has(e.id)) {
        this.selected.clear();
        this.selPts.clear();
        this.selected.add(e.id);
      }
    }
    this.render();
    this.status();
    const ids = [...this.selected].filter((id) => this.ents.some((e) => e.id === id));
    const kinds: ops.ConstraintKind[] = ['coincident', 'concentric', 'equal', 'parallel', 'perpendicular', 'h', 'v', 'midpoint', 'tangent', 'fix'];
    const pts = this.selectedPts();
    const fits = kinds.filter((k) => { const c = ops.constraintFor(k, this.ents, ids, pts, this.cons); return !!c && (c.length > 0 || k === 'fix'); });
    return {
      ents: ids.length,
      pts: pts.length,
      // two circles: Concentric says it better than Coincident
      constraints: fits.filter((k) => k !== 'coincident' || pts.length > 0 || !fits.includes('concentric')),
      /** Fix would let the selection go */
      fixed: ops.constraintFor('fix', this.ents, ids, pts, this.cons)?.length === 0,
      lines: this.selectedEnts().some((e) => e.t === 'line'),
    };
  }

  /** Construction flag of the first selected entity (for the menu's wording). */
  get selectionIsConstruction() {
    return !!this.selectedEnts()[0]?.construction;
  }

  clearSelection() {
    this.selected.clear();
    this.selPts.clear();
    this.render();
    this.status();
  }

  deleteSelected() {
    if (!this.selected.size) return;
    this.ents = this.ents.filter((e) => !this.selected.has(e.id));
    this.cons = pruneConstraints(this.ents, this.cons.filter((c) => !this.selected.has(c.id)));
    for (const id of this.selected) if (id.startsWith('dim:')) withoutItem(this.ents, this.cons, id);
    this.hoverItem = null;
    this.selected.clear();
    this.selPts.clear();
    this.changed(true);
  }

  // ---------- input ----------
  /** Esc, Del and polygon sides; the tools' own keys go through src/commands/shortcuts.ts. */
  private onKey = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement;
    if (t.closest('input, select, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'escape') {
      if (this.tool === 'spline' && this.drawState) { this.finishSpline(); this.hint(); }
      else if (this.dimFirst || this.dimPlace) { this.dimFirst = null; this.dimPlace = null; this.hint(); this.render(); }
      else if (this.drawState) { this.drawState = null; this.preview = null; this.previewPoly = null; this.inference = null; this.live.hidden = true; this.inferEl.hidden = true; this.hint(); this.render(); }
      else if (this.tool !== 'select') this.setTool('select');
      else { this.selected.clear(); this.selPts.clear(); this.render(); this.status(); }
    } else if ((k === '[' || k === ']') && this.tool === 'polygon') { this.sides = Math.max(3, Math.min(24, this.sides + (k === ']' ? 1 : -1))); this.hint(); this.status(); }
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
    for (const e of this.ents) for (const r of entityRefs(e)) out.push({ r, p: point(this.ents, r)! });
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
      if (curve.t === 'circle' || curve.t === 'arc') {
        const c = curve.c!, d = dist(raw, c) || 1, r = curve.t === 'arc' ? arcInfo(curve).r : curve.r!;
        p = [c[0] + ((raw[0] - c[0]) / d) * r, c[1] + ((raw[1] - c[1]) / d) * r];
      } else if (curve.t === 'line') p = segFoot(raw, curve.p![0], curve.p![1], true);
      else {
        const pts = sampleEntity(curve, 2);
        p = pts[0];
        let bd2 = Infinity;
        for (let i = 0; i < pts.length - 1; i++) { const f = segFoot(raw, pts[i], pts[i + 1], true), dd = dist(f, raw); if (dd < bd2) { bd2 = dd; p = f; } }
        return { p, guides: [] }; // splines snap but take no constraint
      }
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
  private pickVertex(p: Vec2, origin = false) {
    const tol = this.viewer.pixelSize() * 8;
    let best: Vertex | null = null, bd = tol;
    for (const v of this.vertices()) {
      if (v.r.e === 'origin') continue;
      const d = dist(p, v.p);
      if (d < bd) { bd = d; best = v; }
    }
    return best ?? (origin && dist(p, [0, 0]) < tol ? { r: ORIGIN, p: [0, 0] } : null);
  }

  /**
   * Move geometry under the pointer and solve with it held there. Where constraints don't allow that, it comes
   * as near as they let it; a sketch that solved before the drag never ends up broken by it.
   */
  private dragSolve(place: () => void, pinned: Set<string>) {
    const refs = this.ents.flatMap((e) => entityRefs(e).map((r) => point(this.ents, r)!));
    const was = refs.map((p) => [p[0], p[1]] as Vec2), radii = this.ents.map((e) => e.r);
    const restore = () => {
      refs.forEach((p, i) => { p[0] = was[i][0]; p[1] = was[i][1]; });
      this.ents.forEach((e, i) => { if (radii[i] !== undefined) e.r = radii[i]; });
    };
    place();
    if (solve(this.ents, this.cons, pinned) || this.conflict.items.length) return;
    restore();
    place();
    if (!solve(this.ents, this.cons)) restore();
  }

  /** Whether constraints and dimensions leave what is being dragged nowhere to go. */
  private isHeld(d: Drag) {
    if (d.kind === 'box' || this.conflict.items.length) return false;
    const ids = d.kind === 'pt' ? [...d.group].map((k) => k.split(':')[0]) : [d.e.id];
    return !ids.some((id) => this.dof.free.has(id));
  }

  private down(ev: PointerEvent): boolean {
    const raw = this.local(ev);
    if (!raw) return false;
    this.dimEditor?.remove();
    this.dimEditor = null;
    if (this.tool === 'select') {
      this.hint();
      const v = this.pickVertex(raw);
      if (v) {
        const group = coincidentGroup(this.cons, v.r);
        // drag the point; a click without moving selects it (for coincident, midpoint...)
        this.drag = { kind: 'pt', r: v.r, group: new Set(group.map(refKey)), moved: false, additive: ev.shiftKey } as Drag;
        return true;
      }
      const e = this.pickEntity(raw);
      if (!ev.shiftKey) { this.selected.clear(); this.selPts.clear(); }
      if (e) {
        if (this.selected.has(e.id) && ev.shiftKey) this.selected.delete(e.id);
        else this.selected.add(e.id);
        if (!e.fixed && e.t === 'circle') this.drag = { kind: 'rim', e, moved: false };
        else if (!e.fixed && e.t !== 'rect') {
          const refs = entityRefs(e);
          this.drag = { kind: 'ent', e, at: raw, refs, orig: refs.map((r) => [...point(this.ents, r)!] as Vec2), moved: false };
        }
      } else this.drag = { kind: 'box', from: raw, to: raw, client: [ev.clientX, ev.clientY], moved: false, additive: ev.shiftKey };
      this.render();
      this.status();
      return true;
    }
    if (this.tool === 'dim') {
      this.pickDimension(raw, ev);
      this.render();
      return false;
    }
    if (this.tool === 'con') {
      const v = this.pickVertex(raw, this.conKind !== 'fix');
      const e = v ? null : this.pickEntity(raw);
      if (v) { const k = refKey(v.r); if (this.selPts.has(k)) this.selPts.delete(k); else this.selPts.add(k); }
      else if (e) { if (this.selected.has(e.id)) this.selected.delete(e.id); else this.selected.add(e.id); }
      if (this.conKind && !this.tryConstraint(this.conKind)) { this.render(); this.status(); }
      return false;
    }
    if (this.tool === 'trim') {
      const e = this.pickEntity(raw);
      if (!e) return false;
      const r = ops.trim(this.ents, this.cons, e.id, raw);
      if (typeof r === 'string') { this.cb.onHint(r); return false; }
      this.ents = r.ents;
      this.cons = pruneConstraints(r.ents, r.cons);
      solve(this.ents, this.cons);
      this.hover = null;
      this.changed(true);
      return false;
    }
    if (this.tool === 'fillet') {
      const v = this.pickVertex(raw);
      if (!v) return false;
      const lines = this.ents.filter((e) => e.t === 'line' && !e.construction && e.p!.some((p) => dist(p, v.p) < 1e-6));
      const shortest = Math.min(...lines.map((l) => dist(l.p![0], l.p![1])));
      const u = MM_PER[getUnits()];
      const r0 = this.filletRadius || +(niceStep(Math.max(0.1 / u, (shortest * 0.15) / u)) * u).toFixed(6);
      const res = ops.fillet(this.ents, this.cons, v.r, r0);
      if (typeof res === 'string') { this.cb.onHint(res); return false; }
      this.ents = res.ents;
      this.cons = res.cons;
      solve(this.ents, this.cons);
      this.changed(true);
      const arc = this.ents.find((e) => e.id === res.arc.id)!;
      this.openDimEditor(arc, ev, 'dr', (r) => { this.filletRadius = r; });
      return false;
    }
    if (this.tool === 'mirror') {
      const e = this.pickEntity(raw);
      if (!e) return false;
      if (!this.mirrorAxis) {
        if (e.t !== 'line') { this.cb.onHint('Pick a line to mirror about.'); return false; }
        this.mirrorAxis = e.id;
        this.hint();
        this.render();
        return false;
      }
      const m = ops.mirror(this.ents, this.mirrorAxis, e.id);
      if (!m) return false;
      this.ents.push(m.ent);
      this.cons.push(...m.cons);
      solve(this.ents, this.cons);
      this.changed(true);
      return false;
    }
    if (this.tool === 'use') {
      this.useEdge(ev);
      return false;
    }
    const inf = this.infer(raw, this.drawState?.from);
    const s = inf.p;
    if (this.tool === 'spline') {
      if (!this.drawState) this.drawState = { from: s, start: s, startInf: inf, pts: [s], infs: [inf] };
      else if (dist(s, this.drawState.from) > 1e-6) {
        this.drawState.pts!.push(s);
        this.drawState.infs!.push(inf);
        this.drawState.from = s;
        if (inf.snap?.t === 'coincident' && this.drawState.pts!.length > 2) this.finishSpline(); // ends on a point
      }
      this.hint();
      this.render();
      return false;
    }
    if (!this.drawState) {
      if (this.tool === 'tarc') {
        // must start on the end of a line or arc, and leaves along it
        const r = inf.snap?.t === 'coincident' ? inf.snap.r : null;
        const ent = r && this.ents.find((e) => e.id === r.e);
        const t = ent && r && (r.k === 'p0' || r.k === 'p1') ? ops.tangentAt(ent, r.k) : null;
        if (!t || !r) { this.cb.onHint('Start a tangent arc on the end of a line or arc.'); return false; }
        this.drawState = { from: s, start: s, startInf: inf, startRef: r, tangent: t, fromEnt: ent!.id };
      } else this.drawState = { from: s, start: s, startInf: inf };
      this.hint();
      return false;
    }
    const a = this.drawState.from;
    if (dist(a, s) < 1e-6 && !(this.tool === 'slot' && this.drawState.end)) return false;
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
    } else if (this.tool === 'midline') {
      // first click is the middle; the line runs symmetrically to the cursor
      const l: SketchEntity = { id: uid(), t: 'line', p: [[2 * a[0] - s[0], 2 * a[1] - s[1]], [s[0], s[1]]], ...base };
      this.ents.push(l);
      const si = this.drawState.startInf.snap;
      if (si?.t === 'coincident') this.cons.push({ id: uid(), t: 'midpoint', a: si.r, e: l.id });
      this.addSnap({ e: l.id, k: 'p1' }, inf);
      if (inf.axis) this.cons.push({ id: uid(), t: inf.axis, e: l.id });
      this.drawState = null;
    } else if (this.tool === 'slot') {
      // centreline first, then the width
      if (!this.drawState.end) { this.drawState.end = s; this.drawState.endInf = inf; this.hint(); return false; }
      const w = this.slotWidthAt(raw);
      if (!(w > 0)) return false;
      const { end, endInf, startInf } = this.drawState;
      const r = ops.slot([a, end], w, this.construction);
      this.ents.push(...r.ents);
      this.cons.push(...r.cons);
      this.addSnap({ e: r.mid.id, k: 'p0' }, startInf);
      this.addSnap({ e: r.mid.id, k: 'p1' }, endInf);
      if (endInf?.axis) this.cons.push({ id: uid(), t: endInf.axis, e: r.mid.id });
      this.drawState = null;
    } else if (this.tool === 'polygon') {
      const r = ops.polygon(a, s, this.sides, this.construction);
      this.ents.push(...r.ents);
      this.cons.push(...r.cons);
      this.addSnap({ e: r.circle.id, k: 'c' }, this.drawState.startInf);
      this.drawState = null;
    } else if (this.tool === 'arc') {
      if (!this.drawState.end) { this.drawState.end = s; this.drawState.endInf = inf; this.hint(); return false; }
      const arc = ops.arcThrough(this.drawState.start, this.drawState.end, s);
      if (!arc) return false;
      if (this.construction) arc.construction = true;
      this.ents.push(arc);
      const startKey = dist(arc.p![0], this.drawState.start) < 1e-9 ? 'p0' : 'p1';
      this.addSnap({ e: arc.id, k: startKey }, this.drawState.startInf);
      this.addSnap({ e: arc.id, k: startKey === 'p0' ? 'p1' : 'p0' }, this.drawState.endInf);
      this.drawState = null;
    } else if (this.tool === 'tarc') {
      const ta = ops.tangentArc(a, this.drawState.tangent!, s);
      if (!ta) return false;
      if (this.construction) ta.arc.construction = true;
      this.ents.push(ta.arc);
      const startRef: PtRef = { e: ta.arc.id, k: ta.startKey }, endRef: PtRef = { e: ta.arc.id, k: ta.startKey === 'p0' ? 'p1' : 'p0' };
      this.cons.push({ id: uid(), t: 'coincident', a: startRef, b: this.drawState.startRef! }, { id: uid(), t: 'tangent', e: this.drawState.fromEnt!, f: ta.arc.id });
      this.addSnap(endRef, inf);
      // keep going: the next tangent arc leaves from this one's end
      const t = ops.tangentAt(ta.arc, endRef.k);
      this.drawState = t ? { from: s, start: s, startInf: inf, startRef: endRef, tangent: t, fromEnt: ta.arc.id } : null;
    } else if (this.tool === 'circle') {
      const c: SketchEntity = { id: uid(), t: 'circle', c: [a[0], a[1]], r: +dist(a, s).toFixed(6), ...base };
      this.ents.push(c);
      this.addSnap({ e: c.id, k: 'c' }, this.drawState.startInf);
      if (inf.snap?.t === 'coincident') this.cons.push({ id: uid(), t: 'onCurve', a: inf.snap.r, e: c.id });
      this.drawState = null;
    }
    solve(this.ents, this.cons);
    this.preview = null; this.previewPoly = null;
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
    if (d && this.isHeld(d)) {
      this.cb.onHint('That is fully defined, so it cannot be dragged. Change a dimension, or delete a constraint.');
      return;
    }
    if (d) {
      if (d.kind === 'pt') {
        const owners = new Set([...d.group].map((k) => k.split(':')[0]));
        const inf = this.infer(raw, undefined, d.group, owners);
        const p = point(this.ents, d.r)!;
        this.dragSolve(() => { p[0] = inf.p[0]; p[1] = inf.p[1]; }, new Set([refKey(d.r)]));
        d.inf = inf;
        this.inference = inf;
        this.showInfer(ev, inf);
      } else if (d.kind === 'ent') {
        const dx = raw[0] - d.at[0], dy = raw[1] - d.at[1];
        this.dragSolve(() => d.refs.forEach((r, i) => { const p = point(this.ents, r)!; p[0] = d.orig[i][0] + dx; p[1] = d.orig[i][1] + dy; }), new Set(d.refs.map(refKey)));
      } else {
        if (d.e.dd! > 0) return; // diameter is driven by its dimension
        this.dragSolve(() => { d.e.r = Math.max(1e-3, dist(raw, d.e.c!)); }, new Set([d.e.id + ':c', d.e.id + ':r']));
      }
      d.moved = true;
      this.changed(false);
      return;
    }
    if (this.tool === 'use') {
      this.paintEdge(this.pickModelEdge(ev));
      this.viewer.setCursor(this.hoverEdge ? 'pointer' : 'crosshair');
      return;
    }
    if (this.tool === 'select' || this.tool === 'dim' || this.tool === 'trim' || this.tool === 'fillet' || this.tool === 'mirror' || this.tool === 'con') {
      if (this.dimPlace) {
        this.aimDistance(this.dimPlace, raw);
        this.hover = null;
        this.hoverVertex = null;
        this.viewer.setCursor('crosshair');
        this.render();
        return;
      }
      if (this.tool === 'dim') {
        const p = this.pickDim(raw);
        // with something picked, an edge of the part works too
        this.paintEdge(!p && this.dimFirst ? this.pickModelEdge(ev) : null);
        this.viewer.setCursor(p || this.hoverEdge ? 'pointer' : 'crosshair');
        this.hoverVertex = p && 'r' in p ? refKey(p.r) : null;
        this.setHover(p && 'e' in p ? p.e : null, true);
        return;
      }
      const wantsVertex = this.tool === 'select' || this.tool === 'fillet' || this.tool === 'con';
      const v = wantsVertex ? this.pickVertex(raw, this.tool === 'con' && this.conKind !== 'fix') : null;
      const e = v || this.tool === 'fillet' ? null : this.pickEntity(raw);
      this.viewer.setCursor(v ? (this.tool === 'select' ? 'move' : 'pointer') : e ? 'pointer' : this.tool === 'select' ? '' : 'crosshair');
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
      if (this.tool === 'midline') this.preview = { id: 'preview', t: 'line', p: [[2 * a[0] - s[0], 2 * a[1] - s[1]], s], construction: c };
      if (this.tool === 'polygon') { this.preview = null; this.previewPoly = null; this.previewPoly = this.polyPreview(a, s); }
      if (this.tool === 'arc') this.preview = this.drawState.end ? ops.arcThrough(this.drawState.start, this.drawState.end, s) : { id: 'preview', t: 'line', p: [a, s], construction: c };
      if (this.tool === 'tarc') this.preview = ops.tangentArc(a, this.drawState.tangent!, s)?.arc ?? null;
      if (this.tool === 'spline') this.preview = this.drawState.pts!.length >= 1 ? { id: 'preview', t: 'spline', pts: [...this.drawState.pts!, s], construction: c } : null;
      if (this.tool === 'slot') {
        const end = this.drawState.end;
        this.preview = end ? null : { id: 'preview', t: 'line', p: [a, s], construction: true };
        this.previewPoly = end ? ops.slotOutline(a, end, this.slotWidthAt(raw)) : null;
        // nothing snaps while setting the width
        if (end) { this.inference = null; this.inferEl.hidden = true; }
      }
      this.showLive(ev);
    }
    this.render();
  }

  /** Width of the slot being drawn, with its edge at `raw`, kept to tidy steps. */
  private slotWidthAt(raw: Vec2) {
    const { from, end } = this.drawState!, step = niceStep(this.viewer.pixelSize() * 6);
    return +(Math.max(1, Math.round((segDist(raw, from, end!) * 2) / step)) * step).toFixed(6);
  }

  /** Corners of the polygon being placed, closed. */
  private polyPreview(c: Vec2, s: Vec2): Vec2[] {
    const r = dist(c, s), a0 = Math.atan2(s[1] - c[1], s[0] - c[0]), n = this.sides;
    return Array.from({ length: n + 1 }, (_, i) => [c[0] + r * Math.cos(a0 + (i * 2 * Math.PI) / n), c[1] + r * Math.sin(a0 + (i * 2 * Math.PI) / n)] as Vec2);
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
    if (!d.moved) {
      if (d.kind === 'pt') {
        // a click on a point selects it
        const k = refKey(d.r);
        if (!d.additive) { this.selected.clear(); this.selPts.clear(); }
        if (this.selPts.has(k)) this.selPts.delete(k); else this.selPts.add(k);
        this.render();
        this.status();
      }
      return;
    }
    if (d.kind === 'pt' && d.inf?.snap) {
      this.addSnap(d.r, d.inf);
      if (!solve(this.ents, this.cons, new Set([refKey(d.r)]))) solve(this.ents, this.cons);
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
    const width = this.tool === 'slot' && this.drawState?.end && this.previewPoly;
    if (!e && !width) return;
    this.live.hidden = false;
    if (e?.t === 'spline') { this.live.hidden = true; return; }
    this.live.textContent = !e ? `Width ${liveText(this.slotWidthAt(this.local(ev)!))}`
      : e.t === 'line' ? liveText(dist(e.p![0], e.p![1]))
      : e.t === 'rect' ? `${liveText(Math.abs(e.p![1][0] - e.p![0][0]))} × ${liveText(Math.abs(e.p![1][1] - e.p![0][1]))}`
      : e.t === 'arc' ? `R ${liveText(arcInfo(e).r)}`
      : `⌀ ${liveText(e.r! * 2)}`;
    const r = this.viewer.renderer.domElement.getBoundingClientRect();
    this.live.style.transform = `translate(${ev.clientX - r.left + 14}px, ${ev.clientY - r.top + 14}px)`;
  }

  private hint() {
    const ds = this.drawState;
    const con: Record<ops.ConstraintKind, string> = {
      coincident: 'Coincident: pick two points, or a point and a curve, or two circles.',
      midpoint: 'Midpoint: pick a point and a line.',
      equal: 'Equal: pick two or more lines, or two or more circles / arcs.',
      tangent: 'Tangent: pick a line and an arc or circle, or two arcs / circles.',
      parallel: 'Parallel: pick two lines.',
      perpendicular: 'Perpendicular: pick two lines.',
      concentric: 'Concentric: pick two circles or arcs, or one and a point for its centre.',
      fix: 'Fix: pick a line, curve or point to hold it where it is. Pick it again to let it go.',
      h: 'Horizontal: pick lines.',
      v: 'Vertical: pick lines.',
    };
    const h: Record<SketchTool, string> = {
      select: 'Drag points, lines or circles; drag a box to select. I coincident, E equal, T tangent, Shift+M midpoint, H / V. Q construction, Delete removes.',
      line: ds ? 'Click the next point. Snaps to points, midpoints and edges; H/V show when level. Click the first point to close, Esc to stop.' : 'Click the start point.',
      midline: ds ? 'Click an end; the line runs the same length the other way.' : 'Click the midpoint.',
      rect: ds ? 'Click the opposite corner.' : 'Click the first corner.',
      circle: ds ? 'Click to set the radius.' : 'Click the centre.',
      arc: !ds ? 'Click the start of the arc.' : !ds.end ? 'Click the end of the arc.' : 'Click a point the arc passes through.',
      tarc: ds ? 'Click the end of the arc; keep clicking to chain tangent arcs, Esc to stop.' : 'Click the end of a line or arc to start a tangent arc.',
      spline: ds ? 'Click more points. Double-click or Esc to finish; ending on a point finishes too.' : 'Click the first point of the spline.',
      polygon: (ds ? 'Click a corner.' : 'Click the centre.') + ` ${this.sides} sides ([ and ] change it).`,
      slot: !ds ? 'Click one end of the slot’s centreline.' : !ds.end ? 'Click the other end.' : 'Click to set the width.',
      dim: 'Click a line, circle or arc to size it, or two things (points, lines, circles, part edges) for the distance or angle between them.',
      trim: 'Click the piece of a line, arc or circle to cut away (back to where it crosses something).',
      fillet: 'Click a corner where two lines meet, then type the radius.',
      mirror: this.mirrorAxis ? 'Click what to mirror. Esc when done.' : 'Click the line to mirror about.',
      use: 'Click edges of a part to bring them into the sketch. They stay linked and follow when the part changes.',
      con: this.conKind ? con[this.conKind] : '',
    };
    this.cb.onHint(h[this.tool]);
  }

  private changed(final: boolean) {
    // a formula goes when its dimension does (deleted, or a trimmed or copied line)
    for (const e of this.ents) {
      if (!e.exprs) continue;
      const left = Object.entries(e.exprs).filter(([k]) => e[k as 'd'] != null);
      if (left.length) e.exprs = Object.fromEntries(left);
      else delete e.exprs;
    }
    if (final) this.analyze();
    this.render();
    if (final) this.record();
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
      const base = this.conflict.entities.has(e.id) ? SKETCH_COLORS.conflict : defined ? SKETCH_COLORS.defined : e.construction ? SKETCH_COLORS.construction : SKETCH_COLORS.sketch;
      const sel = this.selected.has(e.id) || (!!this.dimFirst && 'e' in this.dimFirst && this.dimFirst.e === e.id), hov = this.hover === e.id || !!this.hoverItem?.refs.includes(e.id);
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
    if (this.previewPoly) this.group.add(polyLine(this.previewPoly, SKETCH_COLORS.sketch, SKETCH_WEIGHT.preview));
    const axis = this.mirrorAxis && this.ents.find((e) => e.id === this.mirrorAxis);
    if (axis) this.group.add(entityLine(axis, SKETCH_COLORS.select, false, 6));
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
    if (this.hoverItem) for (const v of this.vertices()) if (this.hoverItem.refs.includes(refKey(v.r))) hot.push(v.p);
    if (this.drawState) hot.push(this.drawState.from);
    if (this.dimFirst && 'r' in this.dimFirst) { const p = point(this.ents, this.dimFirst.r); if (p) hot.push(p); }
    for (const k of this.selPts) { const i = k.lastIndexOf(':'); const p = point(this.ents, { e: k.slice(0, i), k: k.slice(i + 1) }); if (p) hot.push(p); }
    pts(hot, SKETCH_COLORS.select, 11);
    this.renderLabels();
  }

  /** Where a dimension's text goes by default: off the side of a line away from the sketch, or out from a circle at 45°. */
  private defaultDimAt(e: SketchEntity): Vec2 {
    const px = this.viewer.pixelSize();
    if (e.t === 'circle') { const k = (e.r! + px * 22) * Math.SQRT1_2; return [k, k]; }
    if (e.t === 'arc') {
      const m = sampleEntity(e)[Math.floor(sampleEntity(e).length / 2)], r = arcInfo(e).r;
      const k0 = Math.hypot(m[0] - e.c![0], m[1] - e.c![1]) || 1;
      const u: Vec2 = [(m[0] - e.c![0]) / k0, (m[1] - e.c![1]) / k0];
      return [u[0] * (r + px * 22), u[1] * (r + px * 22)];
    }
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
    if (e.t === 'arc' && e.dr) {
      const c = e.c!, at = e.dAt ?? this.defaultDimAt(e), r = arcInfo(e).r;
      const T = add(c, at, 1), u = unit(at), rim = add(c, u, r);
      segs.push([c, Math.hypot(at[0], at[1]) > r ? T : rim]);
      arrows.push({ tip: rim, dir: u });
      return { text: T, segs, arrows };
    }
    if (e.t !== 'line' || !e.d) return null;
    return this.spanGeometry(e.p![0], e.p![1], e.dMode, e.dAt ?? this.defaultDimAt(e));
  }

  /** A length dimension between two points: straight, or only its horizontal or vertical extent. */
  private spanGeometry(a: Vec2, b: Vec2, mode: 'aligned' | 'h' | 'v' | undefined, at: Vec2) {
    const px = this.viewer.pixelSize();
    const segs: [Vec2, Vec2][] = [];
    const arrows: { tip: Vec2; dir: Vec2 }[] = [];
    const add = (p: Vec2, v: Vec2, k: number): Vec2 => [p[0] + v[0] * k, p[1] + v[1] * k];
    const unit = (v: Vec2): Vec2 => { const l = Math.hypot(v[0], v[1]) || 1; return [v[0] / l, v[1] / l]; };
    const mid: Vec2 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const T = add(mid, at, 1);
    let A: Vec2, B: Vec2, text: Vec2;
    if (mode === 'h') { A = [a[0], T[1]]; B = [b[0], T[1]]; text = T; }
    else if (mode === 'v') { A = [T[0], a[1]]; B = [T[0], b[1]]; text = T; }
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
    const geoms = [...this.ents.map((e) => this.dimGeometry(e)), ...this.cons.map((c) => (c.t === 'angle' ? this.angleGeometry(c) : c.t === 'distance' ? this.distanceGeometry(c) : null)), this.dimPlace && this.distanceGeometry(this.dimPlace)];
    for (const g of geoms) {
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
      if (e.t === 'circle' || e.t === 'arc') e.dAt = [raw[0] - e.c![0], raw[1] - e.c![1]];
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
          delete e.exprs;
        }
      }
      this.render();
      this.cb.onChange(structuredClone(this.ents), structuredClone(this.cons), false);
    };
    const onUp = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (moved) this.changed(true);
      else this.openDimEditor(e, ev, e.t === 'circle' ? 'dd' : e.t === 'arc' ? 'dr' : 'd');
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
      b.className = 'sk-dim' + this.itemClass(dimItem(e.id));
      b.textContent = e.t === 'circle' ? '⌀' + dimText(e.dd!) : e.t === 'arc' ? 'R' + dimText(e.dr!) : dimText(e.d!);
      const formula = Object.values(e.exprs ?? {})[0];
      if (formula) b.classList.add('linked');
      b.title = (formula ? `= ${formula}\n` : '') + 'Drag to place, click to edit';
      b.addEventListener('pointerdown', (ev) => this.startDimDrag(e, ev));
      this.layer.appendChild(b);
      this.labels.push({ el: b, at: g.text, dx: 0, dy: 0 });
    }
    for (const c of this.cons) {
      if (c.t !== 'angle') continue;
      const g = this.angleGeometry(c);
      if (!g) continue;
      const b = document.createElement('button');
      b.className = 'sk-dim' + this.itemClass(c.id);
      b.textContent = fmt(c.v) + '°';
      if (c.expr) b.classList.add('linked');
      b.title = (c.expr ? `= ${c.expr}\n` : '') + 'Drag to place (the corner you drop it in is the angle measured), click to edit';
      b.addEventListener('pointerdown', (ev) => this.startAngleDrag(c, ev));
      this.layer.appendChild(b);
      this.labels.push({ el: b, at: g.text, dx: 0, dy: 0 });
    }
    for (const c of this.dimPlace ? [...this.cons, this.dimPlace] : this.cons) {
      if (c.t !== 'distance') continue;
      const g = this.distanceGeometry(c);
      if (!g) continue;
      const b = document.createElement('button');
      b.className = 'sk-dim' + this.itemClass(c.id);
      b.textContent = dimText(c.v);
      if (c.expr) b.classList.add('linked');
      if (c === this.dimPlace) b.style.pointerEvents = 'none';
      else {
        b.title = (c.expr ? `= ${c.expr}\n` : '') + 'Drag to place, click to edit';
        b.addEventListener('pointerdown', (ev) => this.startDistanceDrag(c, ev));
      }
      this.layer.appendChild(b);
      this.labels.push({ el: b, at: g.text, dx: 0, dy: 0 });
    }
    // constraint glyphs (coincident points show as shared nodes instead); can be hidden from the banner
    const stack = new Map<string, number>();
    const drawn = new Set<string>();
    for (const c of this.showConstraints ? this.cons : []) {
      const look = ops.lookOf(c);
      if (look === 'coincident' || look === 'angle' || look === 'distance') continue;
      let at: Vec2 | null = null, dx = 0, dy = 0;
      if (c.t === 'equal' || c.t === 'tangent' || c.t === 'parallel' || c.t === 'perpendicular' || (c.t === 'fix' && c.e)) {
        // one icon on each entity it acts on
        for (const id of c.t === 'fix' ? [c.e!] : [c.e, c.f]) {
          const ent = this.ents.find((e) => e.id === id);
          // one icon per entity and kind, even when a line is equal to several others
          if (!ent || drawn.has(c.t + ':' + id)) continue;
          drawn.add(c.t + ':' + id);
          const pts = sampleEntity(ent);
          const m = ent.t === 'line' ? ([(ent.p![0][0] + ent.p![1][0]) / 2, (ent.p![0][1] + ent.p![1][1]) / 2] as Vec2) : pts[Math.floor(pts.length * 0.3)];
          this.glyph(c, m, 12, -12, stack);
        }
        continue;
      }
      if (c.t === 'symmetric') {
        for (const r of [c.a, c.b]) { const p = point(this.ents, r); if (p) this.glyph(c, p, 12, 12, stack); }
        continue;
      }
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
      this.glyph(c, at, dx, dy, stack);
    }
    this.positionLabels();
  }

  /** Marks a dimension or constraint icon as selected (or pointed at in the constraint manager) and in conflict. */
  private itemClass(id: string) {
    return (this.selected.has(id) || this.hoverItem?.id === id ? ' on' : '') + (this.conflict.items.includes(id) ? ' bad' : '');
  }

  private glyph(c: SketchConstraint, at: Vec2, dx: number, dy: number, stack: Map<string, number>) {
    const key = at[0].toFixed(3) + ',' + at[1].toFixed(3);
    const n = stack.get(key) ?? 0;
    stack.set(key, n + 1);
    const b = document.createElement('button');
    b.className = 'sk-con' + this.itemClass(c.id);
    b.innerHTML = ICONS[ops.lookOf(c)];
    b.title = CON_TITLE[ops.lookOf(c)] + ' (click, then Delete to remove)';
    b.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    b.addEventListener('click', (ev) => {
      this.selectItem(c.id, ev.shiftKey);
    });
    this.layer.appendChild(b);
    this.labels.push({ el: b, at, dx: dx + n * 15, dy });
  }

  // ---------- small form (offset distance, pattern count) ----------
  /**
   * fields: [key, label, value, isLength, formula]; lengths show and parse in the document unit (values stay mm).
   * onOk also gets the formulas that use variables, for callers that keep them.
   */
  private openForm(anchor: { clientX: number; clientY: number } | undefined, title: string, fields: [string, string, number, boolean?, string?][], onOk: (v: Record<string, number>, exprs: Record<string, string>) => void, note?: string, onRemove?: () => void) {
    this.dimEditor?.remove();
    const host = this.viewer.renderer.domElement.parentElement!;
    const r = host.getBoundingClientRect();
    const ed = document.createElement('div');
    ed.className = 'sk-dimedit';
    const h = document.createElement('b');
    h.textContent = title;
    ed.append(h);
    for (const [k, label, v, isLength, formula] of fields) {
      const l = document.createElement('label');
      l.append(label);
      const inp = document.createElement('input');
      inp.dataset.k = k;
      if (isLength) inp.dataset.len = '1';
      inp.inputMode = isLength ? 'text' : 'decimal';
      inp.dataset.formula = '';
      inp.value = formula ?? (isLength ? formatLength(v) : fmt(v));
      l.append(inp);
      if (isLength && getUnits() !== 'ft') l.append(' ' + getUnits());
      ed.append(l);
    }
    if (note) {
      const n = document.createElement('small');
      n.textContent = note;
      n.style.color = 'var(--rs-gray-700)';
      ed.append(n);
    }
    const row = document.createElement('div');
    row.className = 'row';
    const ok = document.createElement('button');
    ok.className = 'ok';
    ok.textContent = 'Apply';
    const cancel = document.createElement('button');
    cancel.className = 'ghost';
    cancel.textContent = 'Cancel';
    row.append(ok, cancel);
    if (onRemove) {
      const rm = document.createElement('button');
      rm.className = 'ghost';
      rm.textContent = 'Remove';
      rm.addEventListener('click', () => { ed.remove(); this.dimEditor = null; onRemove(); });
      row.append(rm);
    }
    ed.append(row);
    const x = anchor ? anchor.clientX - r.left + 10 : host.clientWidth / 2 - 100;
    const y = anchor ? anchor.clientY - r.top + 10 : 60;
    ed.style.left = Math.max(4, Math.min(x, host.clientWidth - 226)) + 'px';
    ed.style.top = Math.max(4, Math.min(y, host.clientHeight - 180)) + 'px';
    ed.addEventListener('pointerdown', (k) => k.stopPropagation());
    host.append(ed);
    this.dimEditor = ed;
    const inputs = [...ed.querySelectorAll('input')];
    focusField(inputs[0]);
    const close = () => { ed.remove(); this.dimEditor = null; };
    const apply = () => {
      const v: Record<string, number> = {};
      const exprs: Record<string, string> = {};
      for (const inp of inputs) {
        const p = parseInput(inp.value, inp.dataset.len ? 'length' : 'number');
        if (p.error !== undefined) return showInputError(ed, inp, p.error);
        v[inp.dataset.k!] = p.value;
        if (p.expr) exprs[inp.dataset.k!] = p.expr;
      }
      close();
      onOk(v, exprs);
    };
    ok.addEventListener('click', apply);
    cancel.addEventListener('click', close);
    ed.addEventListener('keydown', (k) => {
      if (k.key === 'Enter') apply();
      if (k.key === 'Escape') close();
      k.stopPropagation();
    });
  }

  // ---------- use / project (U): model edges into the sketch ----------
  private pickModelEdge(ev: { clientX: number; clientY: number }): THREE.LineSegments | null {
    const objs: THREE.Object3D[] = [];
    for (const b of this.viewer.bodyList) b.object.traverse((c) => { if (c.userData.edgeIndex !== undefined) objs.push(c); });
    if (!objs.length) return null;
    const ray = this.viewer.ray(ev);
    const before = ray.params.Line.threshold;
    ray.params.Line.threshold = this.viewer.pixelSize() * 6;
    const hit = ray.intersectObjects(objs, false)[0];
    ray.params.Line.threshold = before;
    return (hit?.object as THREE.LineSegments) ?? null;
  }

  private paintEdge(l: THREE.LineSegments | null) {
    if (this.hoverEdge === l) return;
    if (this.hoverEdge) (this.hoverEdge.material as THREE.LineBasicMaterial).color.setHex(VIEW_COLORS.edge);
    this.hoverEdge = l;
    if (l) (l.material as THREE.LineBasicMaterial).color.setHex(VIEW_COLORS.hover);
  }

  /** A model edge as a sketch entity linked to it, or null when it is seen end-on. */
  private projectModelEdge(l: THREE.LineSegments): SketchEntity | null {
    l.updateWorldMatrix(true, false);
    const inv = this.plane.clone().invert();
    const pos = l.geometry.getAttribute('position');
    const v = new THREE.Vector3();
    // LineSegments stores pairs; keep a polyline by dropping repeated joints
    const pts: Vec2[] = [];
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(l.matrixWorld).applyMatrix4(inv);
      const p: Vec2 = [v.x, v.y];
      const last = pts[pts.length - 1];
      if (!last || dist(last, p) > 1e-6) pts.push(p);
    }
    const ent = ops.projectEdge(pts, l.userData.bodyId !== undefined ? { b: l.userData.bodyId as string, e: l.userData.edgeIndex as number } : undefined);
    return ent ?? null;
  }

  private useEdge(ev: { clientX: number; clientY: number }) {
    const l = this.pickModelEdge(ev);
    if (!l) { this.cb.onHint('Click a model edge to bring it into the sketch.'); return; }
    const ent = this.projectModelEdge(l);
    if (!ent) { this.cb.onHint('That edge is seen end-on from this plane, so there is nothing to project.'); return; }
    this.ents.push(ent);
    this.selected = new Set([ent.id]);
    this.changed(true);
  }

  // ---------- distance dimensions ----------
  /** Point (origin included), else line, circle or arc under the pointer, for the dimension tool. */
  private pickDim(raw: Vec2): DimPick | null {
    const v = this.pickVertex(raw);
    if (v) return { r: v.r };
    if (dist(raw, [0, 0]) < this.viewer.pixelSize() * 8) return { r: ORIGIN };
    const e = this.pickEntity(raw);
    return e && e.t !== 'rect' && e.t !== 'spline' ? { e: e.id } : null;
  }

  private pickDimension(raw: Vec2, ev: PointerEvent) {
    if (this.dimPlace) {
      // third click: where the dimension goes
      const c = this.dimPlace;
      this.aimDistance(c, raw);
      this.dimPlace = null;
      this.cons.push(c);
      this.changed(true);
      this.hint();
      this.openDistanceEditor(c, ev);
      return;
    }
    const first = this.dimFirst;
    let pick = this.pickDim(raw);
    if (!first) {
      this.dimFirst = pick;
      if (pick) this.cb.onHint('Click a second thing for the distance or angle between them' + ('e' in pick ? ', or empty space for its own size.' : '.'));
      return;
    }
    if (!pick) {
      // an edge of the part: bring it in as a linked construction line and measure to that
      const edge = this.pickModelEdge(ev);
      const id = edge && this.useForDimension(edge);
      if (id) pick = { e: id };
    }
    this.paintEdge(null);
    const ent = (p: DimPick) => ('e' in p ? this.ents.find((x) => x.id === p.e) : undefined);
    const e1 = ent(first);
    this.dimFirst = null;
    this.hint();
    if (!pick || JSON.stringify(pick) === JSON.stringify(first)) {
      if (e1) this.openDimEditor(e1, ev);
      else { this.dimFirst = first; this.cb.onHint('Click a second point, line or circle to measure to.'); }
      return;
    }
    const e2 = ent(pick);
    if (e1?.t === 'line' && e2?.t === 'line') {
      const u = ops.dirOf(e1), w = ops.dirOf(e2);
      if (Math.abs(u[0] * w[1] - u[1] * w[0]) > 1e-4) { this.addAngle(e1, e2, raw, ev); return; }
      this.startDistance({ e: e1.id, f: e2.id }, raw);
      return;
    }
    // circles and arcs measure from their centre
    const pt = (p: DimPick, e?: SketchEntity): PtRef | null => ('r' in p ? p.r : e && e.t !== 'line' ? { e: e.id, k: 'c' } : null);
    const p1 = pt(first, e1), p2 = pt(pick, e2);
    if (p1 && p2) {
      const own = p1.e === p2.e && this.ents.find((x) => x.id === p1.e);
      if (own && own.t === 'line') this.openDimEditor(own, ev);
      else this.startDistance({ a: p1, b: p2 }, raw);
    } else {
      const a = p1 ?? p2, line = e1?.t === 'line' ? e1 : e2;
      if (!a || !line) return;
      if (a.e === line.id) this.openDimEditor(line, ev);
      else this.startDistance({ a, e: line.id }, raw);
    }
  }

  private startDistance(on: Pick<DistanceDim, 'a' | 'b' | 'e' | 'f'>, raw: Vec2) {
    const m = measureDistance(this.ents, on);
    if (!m || m.v < 1e-6) { this.cb.onHint('Those two touch, so there is no distance to dimension.'); return; }
    this.dimPlace = { id: ops.uid(), t: 'distance', ...on, ...m };
    this.aimDistance(this.dimPlace, raw);
    this.cb.onHint(on.b ? 'Click where the dimension goes: above or below for the horizontal distance, beside for the vertical, near the middle for the straight one.' : 'Click where the dimension goes.');
  }

  /** Put a distance's text at `raw`. Between two points that also picks straight, horizontal or vertical, measured as it is now. */
  private aimDistance(c: DistanceDim, raw: Vec2) {
    const span = distanceSpan(this.ents, c);
    if (!span) return;
    const [a, b] = span;
    c.at = [raw[0] - (a[0] + b[0]) / 2, raw[1] - (a[1] + b[1]) / 2];
    if (!c.b) return;
    const dx = Math.abs(b[0] - a[0]), dy = Math.abs(b[1] - a[1]);
    let dir: 'h' | 'v' | undefined;
    if (dx > 1e-6 && dy > 1e-6) {
      const inX = raw[0] > Math.min(a[0], b[0]) && raw[0] < Math.max(a[0], b[0]);
      const inY = raw[1] > Math.min(a[1], b[1]) && raw[1] < Math.max(a[1], b[1]);
      if (inX && !inY) dir = 'h';
      else if (inY && !inX) dir = 'v';
    }
    if (dir === c.dir) return;
    if (dir) c.dir = dir;
    else delete c.dir;
    // now a different distance, taken as it already is, so its formula no longer applies
    delete c.expr;
    Object.assign(c, measureDistance(this.ents, c));
  }

  private distanceGeometry(c: DistanceDim) {
    const span = distanceSpan(this.ents, c);
    if (!span) return null;
    const [a, b] = span;
    const g = this.spanGeometry(a, b, c.dir, c.at ?? [0, 0]);
    // measured to a line past its end: carry the line on to where the dimension meets it
    const l = c.e && this.ents.find((x) => x.id === c.e);
    if (l && l.t === 'line') {
      const [p, q] = l.p!, L = dist(p, q) || 1;
      const t = ((b[0] - p[0]) * (q[0] - p[0]) + (b[1] - p[1]) * (q[1] - p[1])) / (L * L);
      if (t < 0) g.segs.push([p, b]);
      else if (t > 1) g.segs.push([q, b]);
    }
    return g;
  }

  /** A part edge as a linked construction line or circle in the sketch, made once. */
  private useForDimension(l: THREE.LineSegments): string | null {
    const b = l.userData.bodyId as string, e = l.userData.edgeIndex as number;
    const have = this.ents.find((x) => x.src?.b === b && x.src.e === e);
    if (have) return have.t === 'spline' ? null : have.id;
    const ent = this.projectModelEdge(l);
    if (!ent || ent.t === 'spline') return null;
    ent.construction = true;
    this.ents.push(ent);
    this.changed(true);
    return ent.id;
  }

  private startDistanceDrag(c: DistanceDim, down: PointerEvent) {
    if (down.button !== 0) return;
    down.stopPropagation();
    down.preventDefault();
    let moved = false;
    const onMove = (ev: PointerEvent) => {
      if (!moved && Math.hypot(ev.clientX - down.clientX, ev.clientY - down.clientY) < 3) return;
      moved = true;
      const raw = this.local(ev);
      if (!raw) return;
      this.aimDistance(c, raw);
      this.render();
      this.cb.onChange(structuredClone(this.ents), structuredClone(this.cons), false);
    };
    const onUp = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (moved) this.changed(true);
      else this.openDistanceEditor(c, ev);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  private openDistanceEditor(c: DistanceDim, ev: { clientX: number; clientY: number }) {
    this.openForm(ev, c.dir === 'h' ? 'Horizontal distance' : c.dir === 'v' ? 'Vertical distance' : 'Distance', [['v', 'Distance', c.v, true, c.expr]], (v, exprs) => {
      if (!(v.v > 0)) { this.cb.onHint('A distance must be more than zero.'); return; }
      c.v = v.v;
      if (exprs.v) c.expr = exprs.v;
      else delete c.expr;
      solve(this.ents, this.cons);
      this.changed(true);
    }, undefined, () => {
      this.cons = this.cons.filter((x) => x !== c);
      this.changed(true);
    });
  }

  // ---------- angle dimensions ----------
  /** Corner of lines e and f that contains point t: ray signs, turn direction and the angle there (degrees). */
  private angleCorner(e: SketchEntity, f: SketchEntity, t: Vec2) {
    const X = ops.lineCross(e, f);
    if (!X) return null;
    const ue = ops.dirOf(e), uf = ops.dirOf(f);
    let d: Vec2 = [t[0] - X[0], t[1] - X[1]];
    if (Math.hypot(d[0], d[1]) < 1e-9) d = [ue[0] + uf[0], ue[1] + uf[1]];
    const cr = (a: Vec2, b: Vec2) => a[0] * b[1] - a[1] * b[0];
    for (const se of [1, -1] as const) {
      for (const sf of [1, -1] as const) {
        const a: Vec2 = [ue[0] * se, ue[1] * se], b: Vec2 = [uf[0] * sf, uf[1] * sf];
        const s = cr(a, b) >= 0 ? 1 : -1;
        if (cr(a, d) * s >= -1e-12 && cr(d, b) * s >= -1e-12) {
          const v = (Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1]))) * 180) / Math.PI;
          return { X, se, sf, s: s as 1 | -1, v };
        }
      }
    }
    return null;
  }

  private addAngle(e: SketchEntity, f: SketchEntity, at: Vec2, ev: MouseEvent) {
    const k = this.angleCorner(e, f, at);
    if (!k || k.v < 1e-6 || k.v > 180 - 1e-6) return false;
    const c: SketchConstraint = { id: ops.uid(), t: 'angle', e: e.id, f: f.id, v: +k.v.toFixed(6), se: k.se, sf: k.sf, s: k.s, at: [at[0] - k.X[0], at[1] - k.X[1]] };
    this.cons.push(c);
    this.changed(true);
    this.openAngleEditor(c, ev);
    return true;
  }

  /** Arc, arrows and extension lines of an angle dimension, in sketch coordinates. */
  private angleGeometry(c: Extract<SketchConstraint, { t: 'angle' }>) {
    const e = this.ents.find((x) => x.id === c.e), f = this.ents.find((x) => x.id === c.f);
    if (e?.t !== 'line' || f?.t !== 'line') return null;
    const X = ops.lineCross(e, f);
    if (!X) return null;
    const px = this.viewer.pixelSize();
    const ue = ops.dirOf(e), uf = ops.dirOf(f);
    const a: Vec2 = [ue[0] * c.se, ue[1] * c.se], b: Vec2 = [uf[0] * c.sf, uf[1] * c.sf];
    const at = c.at ?? [(a[0] + b[0]) * px * 30, (a[1] + b[1]) * px * 30];
    const r = Math.max(px * 12, Math.hypot(at[0], at[1]));
    const text: Vec2 = [X[0] + at[0], X[1] + at[1]];
    const t0 = Math.atan2(a[1], a[0]);
    const sweep = Math.atan2(a[0] * b[1] - a[1] * b[0], a[0] * b[0] + a[1] * b[1]);
    const P = (t: number): Vec2 => [X[0] + r * Math.cos(t), X[1] + r * Math.sin(t)];
    const segs: [Vec2, Vec2][] = [];
    const n = Math.max(8, Math.ceil(Math.abs(sweep) * 24));
    for (let i = 0; i < n; i++) segs.push([P(t0 + (sweep * i) / n), P(t0 + (sweep * (i + 1)) / n)]);
    // text left outside the corner (the lines turned since it was placed): carry the arc on to it
    const sg0 = Math.sign(sweep) || 1;
    let rel = (Math.atan2(at[1], at[0]) - t0) * sg0;
    rel = ((rel % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
    const span = Math.abs(sweep);
    if (rel > span) {
      const [from, by] = rel - span < 2 * Math.PI - rel ? [t0 + sweep, (rel - span) * sg0] : [t0, -(2 * Math.PI - rel) * sg0];
      const m = Math.max(2, Math.ceil(Math.abs(by) * 24));
      for (let i = 0; i < m; i++) segs.push([P(from + (by * i) / m), P(from + (by * (i + 1)) / m)]);
    }
    // extension lines where the arc lands past the end of a line
    for (const [l, u] of [[e, a], [f, b]] as [SketchEntity, Vec2][]) {
      const ts = l.p!.map((p) => (p[0] - X[0]) * u[0] + (p[1] - X[1]) * u[1]);
      const far = Math.max(...ts), near = Math.min(...ts);
      const from = r > far ? far : r < near ? near : null;
      if (from === null || Math.abs(r - from) < px * 4) continue;
      const dir = r > from ? 1 : -1;
      segs.push([[X[0] + u[0] * (from + dir * px * 3), X[1] + u[1] * (from + dir * px * 3)], [X[0] + u[0] * (r + dir * px * 5), X[1] + u[1] * (r + dir * px * 5)]]);
    }
    const sg = Math.sign(sweep) || 1;
    const tan = (t: number, k: number): Vec2 => [-Math.sin(t) * k, Math.cos(t) * k];
    const arrows = [{ tip: P(t0), dir: tan(t0, -sg) }, { tip: P(t0 + sweep), dir: tan(t0 + sweep, sg) }];
    return { text, segs, arrows };
  }

  private startAngleDrag(c: Extract<SketchConstraint, { t: 'angle' }>, down: PointerEvent) {
    if (down.button !== 0) return;
    down.stopPropagation();
    down.preventDefault();
    let moved = false;
    const onMove = (ev: PointerEvent) => {
      if (!moved && Math.hypot(ev.clientX - down.clientX, ev.clientY - down.clientY) < 3) return;
      moved = true;
      const raw = this.local(ev);
      const e = this.ents.find((x) => x.id === c.e), f = this.ents.find((x) => x.id === c.f);
      if (!raw || !e || !f) return;
      const k = this.angleCorner(e, f, raw);
      if (!k) return;
      c.at = [raw[0] - k.X[0], raw[1] - k.X[1]];
      if (k.se !== c.se || k.sf !== c.sf) {
        // another corner: the dimension now measures that corner as it already is, so nothing moves
        c.se = k.se; c.sf = k.sf; c.s = k.s; c.v = +k.v.toFixed(6);
        delete c.expr;
      }
      this.render();
      this.cb.onChange(structuredClone(this.ents), structuredClone(this.cons), false);
    };
    const onUp = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (moved) this.changed(true);
      else this.openAngleEditor(c, ev);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  private openAngleEditor(c: Extract<SketchConstraint, { t: 'angle' }>, ev: { clientX: number; clientY: number }) {
    this.openForm(ev, 'Angle', [['v', 'Angle (°)', c.v, false, c.expr]], (v, exprs) => {
      if (!(v.v > 0 && v.v < 180)) { this.cb.onHint('An angle dimension must be between 0 and 180 degrees.'); return; }
      c.v = v.v;
      if (exprs.v) c.expr = exprs.v;
      else delete c.expr;
      solve(this.ents, this.cons);
      this.changed(true);
    }, undefined, () => {
      this.cons = this.cons.filter((x) => x !== c);
      this.changed(true);
    });
  }

  private positionLabels() {
    for (const l of this.labels) {
      const [x, y] = this.viewer.toScreen(new THREE.Vector3(l.at[0], l.at[1], 0).applyMatrix4(this.plane));
      l.el.style.transform = `translate(${x + l.dx}px, ${y + l.dy}px) translate(-50%, -50%)`;
    }
  }

  private openDimEditor(e: SketchEntity, ev: { clientX: number; clientY: number }, which?: string, onApply?: (v: number) => void) {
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
      : e.t === 'arc' ? [['dr', 'Radius', e.dr || arcInfo(e).r]]
      : [];
    if (!fields.length) return;
    const ed = document.createElement('div');
    ed.className = 'sk-dimedit';
    for (const [k, label, v] of fields) {
      const l = document.createElement('label');
      l.append(label);
      const inp = document.createElement('input');
      inp.dataset.k = k;
      inp.inputMode = 'text';
      inp.dataset.formula = '';
      inp.value = e.exprs?.[k] ?? formatLength(v);
      l.append(inp);
      if (getUnits() !== 'ft') l.append(' ' + getUnits());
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
    ed.style.left = Math.min(ev.clientX - r.left + 10, host.clientWidth - 226) + 'px';
    ed.style.top = Math.min(ev.clientY - r.top + 10, host.clientHeight - 150) + 'px';
    ed.addEventListener('pointerdown', (k) => k.stopPropagation());
    host.append(ed);
    this.dimEditor = ed;
    const inputs = [...ed.querySelectorAll('input')];
    const first = (which && inputs.find((i) => i.dataset.k === which)) || inputs[0];
    focusField(first);
    const close = () => { ed.remove(); this.dimEditor = null; };
    const apply = () => {
      for (const inp of inputs) {
        const p = parseInput(inp.value, 'length');
        if (p.error !== undefined) return showInputError(ed, inp, p.error);
        if (!(p.value > 0)) return showInputError(ed, inp, 'Must be more than zero');
        const k = inp.dataset.k!;
        (e as unknown as Record<string, number>)[k] = p.value;
        const { [k]: _old, ...others } = e.exprs ?? {};
        e.exprs = p.expr ? { ...others, [k]: p.expr } : others;
        onApply?.(p.value);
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
