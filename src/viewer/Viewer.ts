import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { ViewCube } from './ViewCube';
import { SectionCaps, type SectionDef } from './section';
import { DOCUMENT_UNITS, type LengthFormat } from './lengthFormat';

/** Named standard views. World is Z-up: Top = XY, Front = XZ, Right = YZ. */
export type ViewName = 'front' | 'back' | 'top' | 'bottom' | 'left' | 'right' | 'iso';
export type DisplayMode = 'shadedEdges' | 'shaded' | 'wireframe';
export type PlaneName = 'Top' | 'Front' | 'Right';

/** Direction from the target to the camera for each view. Top and bottom are nudged off the pole. */
export const VIEW_DIRS: Record<ViewName, THREE.Vector3> = {
  front: new THREE.Vector3(0, -1, 0),
  back: new THREE.Vector3(0, 1, 0),
  right: new THREE.Vector3(1, 0, 0),
  left: new THREE.Vector3(-1, 0, 0),
  top: new THREE.Vector3(0, -1e-4, 1).normalize(),
  bottom: new THREE.Vector3(0, -1e-4, -1).normalize(),
  iso: new THREE.Vector3(1, -1, 1).normalize(),
};

export const COLORS = {
  part: 0xb4c3d6,
  edge: 0x1f2733,
  hover: 0x9dbdf3,
  select: 0x4f86e4,
  plane: 0x2b6fdb,
};

/** A selectable thing in the viewport: a part in a Part Studio, or an instance in an assembly. */
export interface Body {
  id: string;
  object: THREE.Object3D;
}

/** A ray hit on a body mesh. */
export interface BodyHit {
  bodyId: string;
  point: THREE.Vector3;
  /** world-space face normal */
  normal: THREE.Vector3 | null;
  /** triangle index in the mesh */
  faceIndex: number;
  object: THREE.Mesh;
}

/**
 * Editors (sketcher, edge picking, mate connector picking, dragging) plug into the viewport here.
 * Handlers get left-button events. Return true from down() to own the drag (orbit stays off until up),
 * and true from click() to skip the default body selection.
 */
export interface Interaction {
  down?(e: PointerEvent): boolean | void;
  move?(e: PointerEvent): void;
  up?(e: PointerEvent): void;
  hover?(e: PointerEvent): void;
  click?(e: PointerEvent): boolean | void;
  dblclick?(e: PointerEvent): void;
  leave?(): void;
}

const CAMERA_DISTANCE = 2000;
const FRUSTUM_HALF_HEIGHT = 100; // mm visible above center at zoom 1

export class Viewer {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.OrthographicCamera;
  readonly controls: OrbitControls;
  /** Editor overlays (sketches, triads, previews). Not touched by setBodies. */
  readonly overlay = new THREE.Group();
  interaction: Interaction | null = null;
  /**
   * A viewport tool (Measure, Section face pick) that takes the mouse ahead of the editor's interaction while
   * it is on. Editors keep their own `interaction`; it comes back when the tool is set to null.
   */
  tool: Interaction | null = null;
  /** How lengths are shown in viewport tools: the document unit unless overridden. */
  lengths: LengthFormat = DOCUMENT_UNITS;
  /** Fires when the section plane changes (set, moved or cleared). */
  readonly sectionListeners = new Set<(s: SectionDef | null) => void>();
  private sectionDef: SectionDef | null = null;
  private caps: SectionCaps;
  /** Called every frame after rendering (for HTML labels that follow 3D points). */
  readonly frameListeners = new Set<() => void>();
  private tints = new Map<string, number>();
  private faded = false;
  /** Whole-part hover highlight. Off while picking faces, so only the face lights up. */
  bodyHover = true;
  private dragOwned = false;
  private cube: ViewCube;
  private container: HTMLElement;
  private bodiesRoot = new THREE.Group();
  private planesRoot = new THREE.Group();
  private bodies: Body[] = [];
  private planes = new Map<PlaneName, THREE.Group>();
  private hoveredId: string | null = null;
  private selected = new Set<string>();
  private highlightedPlane: PlaneName | null = null;
  private displayMode: DisplayMode = 'shadedEdges';
  private raycaster = new THREE.Raycaster();
  private pointer = new THREE.Vector2();
  private downAt: { x: number; y: number; button: number } | null = null;
  private anim: ((now: number) => boolean) | null = null;
  private frame = 0;
  private resizeObs: ResizeObserver;

  /** Called when the user clicks a body (id) or empty space (null). additive = shift/ctrl held. */
  onPick: (id: string | null, additive: boolean) => void = () => {};
  onHover: (id: string | null) => void = () => {};
  /** Right click without dragging the view (Onshape opens its context menu there). */
  onContextMenu: ((e: PointerEvent) => void) | null = null;

  constructor(container: HTMLElement, cubeContainer: HTMLElement) {
    this.container = container;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, stencil: true });
    this.renderer.localClippingEnabled = true;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setClearColor(0x000000, 0);
    container.appendChild(this.renderer.domElement);
    this.renderer.domElement.className = 'viewport-canvas';

    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, CAMERA_DISTANCE * 4);
    this.camera.up.set(0, 0, 1);
    this.camera.position.copy(VIEW_DIRS.iso).multiplyScalar(CAMERA_DISTANCE);
    this.camera.lookAt(0, 0, 0);

    // Onshape-style mouse: right drag rotates, middle drag pans, wheel zooms at the cursor.
    // Left button is left free for selection.
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.mouseButtons = {
      LEFT: -1 as unknown as THREE.MOUSE,
      MIDDLE: THREE.MOUSE.PAN,
      RIGHT: THREE.MOUSE.ROTATE,
    };
    this.controls.zoomToCursor = true;
    this.controls.minZoom = 0.02;
    this.controls.maxZoom = 400;
    this.controls.rotateSpeed = 0.9;
    this.controls.zoomSpeed = 1.2;
    this.controls.screenSpacePanning = true;
    this.controls.keys = { LEFT: '', UP: '', RIGHT: '', BOTTOM: '' };

    // Lights: soft ambient sky plus a key light that follows the camera.
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0xa4afbf, 2.4));
    const key = new THREE.DirectionalLight(0xffffff, 1.4);
    key.position.set(0.4, 0.6, 1);
    this.camera.add(key);
    this.scene.add(this.camera);

    this.overlay.renderOrder = 10;
    this.scene.add(this.bodiesRoot, this.planesRoot, this.overlay);
    this.buildPlanes();
    this.buildOrigin();
    this.caps = new SectionCaps(this.scene, this.bodiesRoot, () => this.contentSphere());

    this.cube = new ViewCube(cubeContainer, (dir) => this.animateTo(dir, false));

    const el = this.renderer.domElement;
    el.addEventListener('pointerdown', this.handleDown);
    el.addEventListener('pointerup', this.handleUp);
    el.addEventListener('pointermove', this.handleMove);
    el.addEventListener('pointerleave', () => {
      this.setHover(null);
      this.handler?.leave?.();
    });
    el.addEventListener('dblclick', (e) => this.handler?.dblclick?.(e as PointerEvent));
    el.addEventListener('contextmenu', (e) => e.preventDefault());

    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(container);
    this.resize();
    this.frame = requestAnimationFrame(this.tick);
  }

  dispose() {
    cancelAnimationFrame(this.frame);
    this.resizeObs.disconnect();
    this.controls.dispose();
    this.cube.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  // ---------- content ----------

  setBodies(bodies: Body[]) {
    this.bodiesRoot.clear();
    this.bodies = bodies;
    for (const b of bodies) {
      b.object.traverse((o) => (o.userData.bodyId = b.id));
      this.bodiesRoot.add(b.object);
    }
    this.hoveredId = null;
    this.applyDisplayMode();
    this.refreshColors();
    if (this.faded) this.applyFade();
    this.caps.refresh();
  }

  // ---------- section view ----------

  get section(): SectionDef | null {
    return this.sectionDef;
  }

  /** Cut every body with a plane (null turns the section view off). */
  setSection(s: SectionDef | null) {
    this.sectionDef = s;
    this.caps.set(s);
    for (const l of this.sectionListeners) l(s);
  }

  /** True when a world point is on the kept side of the section plane (always true with no section). */
  keepsPoint(p: THREE.Vector3) {
    return this.caps.keeps(p);
  }

  /** Bounding sphere of the visible bodies (or the datum planes when there are none). */
  contentBounds(): THREE.Sphere | null {
    return this.contentSphere();
  }

  /** Fade parts back (while sketching) so the sketch reads on top. */
  setBodiesFaded(faded: boolean) {
    this.faded = faded;
    this.applyFade();
  }

  private applyFade() {
    this.bodiesRoot.traverse((o) => {
      const m = (o as THREE.Mesh).material as THREE.Material | undefined;
      if (!m) return;
      const isMesh = (o as THREE.Mesh).isMesh;
      m.transparent = this.faded;
      m.opacity = this.faded ? (isMesh ? 0.35 : 0.3) : 1;
      m.depthWrite = !this.faded || !isMesh;
      m.needsUpdate = true;
    });
  }

  setPlanesVisible(visible: boolean) {
    this.planesRoot.visible = visible;
  }

  setPlaneVisible(name: PlaneName, visible: boolean) {
    const g = this.planes.get(name);
    if (g) g.visible = visible;
  }

  highlightPlane(name: PlaneName | null) {
    this.highlightedPlane = name;
    for (const [n, g] of this.planes) {
      const fill = g.children[0] as THREE.Mesh;
      const border = g.children[1] as THREE.LineSegments;
      const on = n === name;
      (fill.material as THREE.MeshBasicMaterial).opacity = on ? 0.22 : 0.07;
      (border.material as THREE.LineBasicMaterial).opacity = on ? 1 : 0.55;
    }
  }

  /** Per-body colour overrides (e.g. the two sides of a mate being edited). */
  setTints(tints: Map<string, number>) {
    this.tints = tints;
    this.refreshColors();
  }

  get bodyList(): readonly Body[] {
    return this.bodies;
  }

  /** Set the shared raycaster from a pointer event and return it. */
  ray(e: { clientX: number; clientY: number }): THREE.Raycaster {
    const r = this.renderer.domElement.getBoundingClientRect();
    this.pointer.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    return this.raycaster;
  }

  /** Nearest body mesh under the pointer. */
  hitBody(e: { clientX: number; clientY: number }): BodyHit | null {
    this.ray(e);
    const meshes: THREE.Object3D[] = [];
    this.bodiesRoot.traverseVisible((o) => {
      if ((o as THREE.Mesh).isMesh) meshes.push(o);
    });
    // with a section on, the cut-away side cannot be hovered or picked
    const hit = this.raycaster.intersectObjects(meshes, false).find((h) => this.caps.keeps(h.point));
    if (!hit) return null;
    const normal = hit.face ? hit.face.normal.clone().transformDirection(hit.object.matrixWorld) : null;
    return { bodyId: hit.object.userData.bodyId, point: hit.point.clone(), normal, faceIndex: hit.faceIndex ?? -1, object: hit.object as THREE.Mesh };
  }

  /** Default datum plane under the pointer, if it is in front of any body. */
  hitPlane(e: { clientX: number; clientY: number }): PlaneName | null {
    if (!this.planesRoot.visible) return null;
    this.ray(e);
    const fills: THREE.Object3D[] = [];
    for (const g of this.planes.values()) if (g.visible) fills.push(g.children[0]);
    const hit = this.raycaster.intersectObjects(fills, false)[0];
    if (!hit) return null;
    const body = this.hitBody(e);
    if (body && body.point.distanceTo(this.raycaster.ray.origin) < hit.distance) return null;
    return hit.object.parent!.name as PlaneName;
  }

  /** World units (mm) per screen pixel. */
  pixelSize() {
    const h = this.container.clientHeight || 1;
    return (this.camera.top - this.camera.bottom) / this.camera.zoom / h;
  }

  /** Screen position (px, relative to the viewport) of a world point. */
  toScreen(p: THREE.Vector3): [number, number] {
    const v = p.clone().project(this.camera);
    return [((v.x + 1) / 2) * this.container.clientWidth, ((1 - v.y) / 2) * this.container.clientHeight];
  }

  setCursor(c: string) {
    this.renderer.domElement.style.cursor = c;
  }

  setSelection(ids: string[]) {
    this.selected = new Set(ids);
    this.refreshColors();
  }

  setDisplayMode(mode: DisplayMode) {
    this.displayMode = mode;
    this.applyDisplayMode();
  }

  // ---------- views ----------

  setView(name: ViewName) {
    this.animateTo(VIEW_DIRS[name], true);
  }

  /** Zoom to fit everything visible, keeping the current direction. */
  fit() {
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    this.animateTo(dir, true);
  }

  /** Zoom to fit the given bodies, keeping the current direction (Onshape "Zoom to selection"). */
  fitTo(ids: string[]) {
    const box = new THREE.Box3();
    this.bodiesRoot.updateMatrixWorld(true);
    for (const b of this.bodies) if (ids.includes(b.id)) box.expandByObject(b.object);
    if (box.isEmpty()) return this.fit();
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    this.animateTo(dir, box.getBoundingSphere(new THREE.Sphere()));
  }

  /** Look straight at a plane or face with this outward normal, keeping the zoom (Onshape "View normal to"). */
  viewNormalTo(normal: THREE.Vector3) {
    const n = normal.clone().normalize();
    // straight up or down would put the Z-up camera on its pole: nudge it like the Top / Bottom views
    if (Math.abs(n.z) > 0.9999) n.set(0, -1e-4, Math.sign(n.z)).normalize();
    this.animateTo(n, false);
  }

  /**
   * Smoothly rotate to look along `dir` (target -> camera). true re-centers and zooms to fit everything,
   * a sphere fits that instead.
   */
  animateTo(dir: THREE.Vector3, fitToContent: boolean | THREE.Sphere) {
    const from = this.camera.position.clone().sub(this.controls.target).normalize();
    const to = dir.clone().normalize();
    const rot = new THREE.Quaternion().setFromUnitVectors(from, to);
    const id = new THREE.Quaternion();
    const step = new THREE.Quaternion();
    const t0 = this.controls.target.clone();
    const z0 = this.camera.zoom;
    let t1 = t0.clone();
    let z1 = z0;
    if (fitToContent) {
      const sphere = fitToContent === true ? this.contentSphere() : fitToContent;
      if (sphere) {
        t1 = sphere.center.clone();
        const halfW = FRUSTUM_HALF_HEIGHT * this.aspect();
        z1 = Math.min(this.controls.maxZoom, Math.min(FRUSTUM_HALF_HEIGHT, halfW) / (Math.max(sphere.radius, 0.05) * 1.25));
      }
    }
    const start = performance.now();
    const duration = 380;
    this.controls.enabled = false;
    this.anim = (now) => {
      const k = Math.min(1, (now - start) / duration);
      const e = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
      step.slerpQuaternions(id, rot, e);
      const d = from.clone().applyQuaternion(step);
      const target = t0.clone().lerp(t1, e);
      this.controls.target.copy(target);
      this.camera.position.copy(target).addScaledVector(d, CAMERA_DISTANCE);
      this.camera.zoom = z0 + (z1 - z0) * e;
      this.camera.lookAt(target);
      this.camera.updateProjectionMatrix();
      if (k >= 1) {
        this.controls.enabled = true;
        this.controls.update();
        return false;
      }
      return true;
    };
  }

  private contentSphere(): THREE.Sphere | null {
    const box = new THREE.Box3();
    this.bodiesRoot.updateMatrixWorld(true);
    if (this.bodies.length) box.setFromObject(this.bodiesRoot);
    if (box.isEmpty()) {
      if (!this.planesRoot.visible) return new THREE.Sphere(new THREE.Vector3(), 60);
      box.setFromObject(this.planesRoot);
    }
    if (box.isEmpty()) return null;
    return box.getBoundingSphere(new THREE.Sphere());
  }

  /** A small JPEG of the current view, for document thumbnails on the home page (centre crop). */
  snapshot(w = 320, h = 200): string | null {
    const src = this.renderer.domElement;
    if (!src.width || !src.height) return null;
    this.renderer.render(this.scene, this.camera); // the drawing buffer is only valid right after a render
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const g = c.getContext('2d');
    if (!g) return null;
    const bg = g.createLinearGradient(0, 0, 0, h);
    bg.addColorStop(0, '#ffffff');
    bg.addColorStop(1, '#dfe6ef');
    g.fillStyle = bg;
    g.fillRect(0, 0, w, h);
    const s = Math.max(w / src.width, h / src.height);
    const cw = w / s, ch = h / s;
    g.drawImage(src, (src.width - cw) / 2, (src.height - ch) / 2, cw, ch, 0, 0, w, h);
    return c.toDataURL('image/jpeg', 0.82);
  }

  // ---------- internals ----------

  private aspect() {
    const { clientWidth: w, clientHeight: h } = this.container;
    return h > 0 ? w / h : 1;
  }

  private resize() {
    const { clientWidth: w, clientHeight: h } = this.container;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    const a = w / h;
    this.camera.left = -FRUSTUM_HALF_HEIGHT * a;
    this.camera.right = FRUSTUM_HALF_HEIGHT * a;
    this.camera.top = FRUSTUM_HALF_HEIGHT;
    this.camera.bottom = -FRUSTUM_HALF_HEIGHT;
    this.camera.updateProjectionMatrix();
  }

  private tick = (now: number) => {
    this.frame = requestAnimationFrame(this.tick);
    if (this.anim && !this.anim(now)) this.anim = null;
    if (!this.anim) this.controls.update();
    this.caps.sync(this.pixelSize());
    this.renderer.render(this.scene, this.camera);
    this.cube.sync(this.camera);
    for (const l of this.frameListeners) l();
  };

  private pick(e: PointerEvent): string | null {
    return this.hitBody(e)?.bodyId ?? null;
  }

  /** Who gets the mouse: a viewport tool first, then the editor. */
  private get handler(): Interaction | null {
    return this.tool ?? this.interaction;
  }

  private handleDown = (e: PointerEvent) => {
    this.downAt = { x: e.clientX, y: e.clientY, button: e.button };
    if (e.button === 0 && this.handler?.down?.(e)) {
      this.dragOwned = true;
      this.controls.enabled = false;
      this.renderer.domElement.setPointerCapture(e.pointerId);
    }
  };

  private handleUp = (e: PointerEvent) => {
    const d = this.downAt;
    this.downAt = null;
    if (e.button === 0) this.handler?.up?.(e);
    if (this.dragOwned) {
      this.dragOwned = false;
      this.controls.enabled = true;
    }
    if (d && d.button === 2 && e.button === 2 && Math.hypot(e.clientX - d.x, e.clientY - d.y) <= 4) {
      this.onContextMenu?.(e);
      return;
    }
    if (!d || d.button !== 0 || e.button !== 0) return;
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4) return;
    if (this.handler?.click?.(e)) return;
    this.onPick(this.pick(e), e.shiftKey || e.ctrlKey || e.metaKey);
  };

  private handleMove = (e: PointerEvent) => {
    if (this.dragOwned) {
      this.handler?.move?.(e);
      return;
    }
    if (e.buttons !== 0) return; // no preselection while dragging the view
    this.handler?.hover?.(e);
    this.setHover(this.bodyHover && !this.tool ? this.pick(e) : null);
  };

  private setHover(id: string | null) {
    if (id === this.hoveredId) return;
    this.hoveredId = id;
    if (!this.handler) this.renderer.domElement.style.cursor = id ? 'pointer' : '';
    this.refreshColors();
    this.onHover(id);
  }

  private refreshColors() {
    for (const b of this.bodies) {
      const color = this.selected.has(b.id)
        ? COLORS.select
        : b.id === this.hoveredId
          ? COLORS.hover
          : (this.tints.get(b.id) ?? null);
      b.object.traverse((o) => {
        const m = (o as THREE.Mesh).material as THREE.MeshStandardMaterial | undefined;
        if (!m || !(o as THREE.Mesh).isMesh) return;
        const base = (o.userData.baseColor as number | undefined) ?? COLORS.part;
        m.color.setHex(color ?? base);
      });
    }
  }

  private applyDisplayMode() {
    this.bodiesRoot.traverse((o) => {
      if ((o as THREE.Mesh).isMesh) {
        const m = (o as THREE.Mesh).material as THREE.MeshStandardMaterial;
        m.wireframe = false;
        o.visible = this.displayMode !== 'wireframe';
      }
      if ((o as THREE.LineSegments).isLineSegments) {
        o.visible = this.displayMode !== 'shaded';
      }
    });
  }

  private buildPlanes() {
    const size = 100;
    const make = (name: PlaneName, rot: THREE.Euler) => {
      const g = new THREE.Group();
      g.name = name;
      const fill = new THREE.Mesh(
        new THREE.PlaneGeometry(size, size),
        new THREE.MeshBasicMaterial({
          color: COLORS.plane,
          transparent: true,
          opacity: 0.07,
          side: THREE.DoubleSide,
          depthWrite: false,
        }),
      );
      const border = new THREE.LineSegments(
        new THREE.EdgesGeometry(new THREE.PlaneGeometry(size, size)),
        new THREE.LineBasicMaterial({ color: COLORS.plane, transparent: true, opacity: 0.55 }),
      );
      g.add(fill, border);
      g.rotation.copy(rot);
      g.renderOrder = 1;
      this.planes.set(name, g);
      this.planesRoot.add(g);
    };
    make('Top', new THREE.Euler(0, 0, 0));
    make('Front', new THREE.Euler(Math.PI / 2, 0, 0));
    make('Right', new THREE.Euler(0, Math.PI / 2, 0));
    this.highlightPlane(this.highlightedPlane);
  }

  private buildOrigin() {
    const dot = new THREE.Mesh(
      new THREE.SphereGeometry(1.2, 16, 12),
      new THREE.MeshBasicMaterial({ color: COLORS.select }),
    );
    this.scene.add(dot);
  }
}
