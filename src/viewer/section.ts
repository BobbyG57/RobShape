import * as THREE from 'three';

/**
 * A section view: one plane cuts every body, and the cut is filled ("capped") so parts read as solid.
 *
 * The plane is given Onshape-style: a point on it, a normal, and an offset along the normal. Everything on
 * the side the normal points to is cut away, so looking along -normal (the plane's own view) shows the cut.
 */
export interface SectionDef {
  /** a point on the plane at offset 0 (world mm) */
  origin: [number, number, number];
  /** unit normal; the side it points to is removed */
  normal: [number, number, number];
  /** mm along the normal */
  offset: number;
  /** what the plane was made from, for the panel ("Top", "Front", "Right" or "Face") */
  source: string;
}

/** World-space THREE.Plane for a section. Three keeps points with a non-negative distance, so it faces the kept side. */
export function sectionPlane(s: SectionDef): THREE.Plane {
  const n = new THREE.Vector3(...s.normal).normalize();
  const o = new THREE.Vector3(...s.origin);
  // keep where n.x - (n.o + offset) <= 0  =>  (-n).x + (n.o + offset) >= 0.
  // The cut sits a hair inside the kept side, so a face lying exactly on the plane (a picked face at offset 0)
  // is cut away cleanly and the cap takes its place, instead of the two fighting for the same pixels.
  return new THREE.Plane(n.clone().negate(), n.dot(o) + s.offset - SLACK);
}

/** mm the cut sits inside the plane, so faces lying on it do not flicker */
const SLACK = 0.02;

/** Cut faces: a darker part grey with blue hatching, so they never read as selected (select is blue). */
export const CAP_COLOR = 0x9aa9bd;
const HATCH_COLOR = '#2b6fdb';
/** screen pixels between hatch lines */
const HATCH_PX = 9;

function hatchTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 32;
  const g = c.getContext('2d')!;
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, 32, 32);
  g.strokeStyle = HATCH_COLOR;
  g.globalAlpha = 0.55;
  g.lineWidth = 3;
  g.beginPath();
  for (const o of [-32, 0, 32]) {
    g.moveTo(o, 32);
    g.lineTo(o + 32, 0);
  }
  g.stroke();
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

/**
 * Stencil-capped clipping. Every body mesh gets a hidden twin that flips the stencil bit at each pixel it
 * covers on the kept side of the plane (front and back faces alike, so face winding does not matter). Where the
 * plane passes through the inside of a solid an odd number of surfaces lie behind it, the bit is set, and the
 * cap quad on the plane is drawn there.
 */
export class SectionCaps {
  readonly plane = new THREE.Plane();
  active = false;
  private root = new THREE.Group();
  private twins: { src: THREE.Mesh; twin: THREE.Mesh }[] = [];
  private cap: THREE.Mesh;
  private twinMat: THREE.MeshBasicMaterial;

  constructor(
    scene: THREE.Scene,
    private bodiesRoot: THREE.Object3D,
    private bounds: () => THREE.Sphere | null,
  ) {
    this.twinMat = new THREE.MeshBasicMaterial({
      side: THREE.DoubleSide,
      colorWrite: false,
      depthWrite: false,
      depthTest: false,
      stencilWrite: true,
      stencilFunc: THREE.AlwaysStencilFunc,
      stencilFail: THREE.InvertStencilOp,
      stencilZFail: THREE.InvertStencilOp,
      stencilZPass: THREE.InvertStencilOp,
      clippingPlanes: [this.plane],
    });
    this.cap = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshStandardMaterial({
        color: CAP_COLOR,
        map: hatchTexture(),
        metalness: 0,
        roughness: 0.8,
        side: THREE.DoubleSide,
        stencilWrite: true,
        stencilRef: 0,
        stencilFunc: THREE.NotEqualStencilFunc,
        stencilFail: THREE.ReplaceStencilOp,
        stencilZFail: THREE.ReplaceStencilOp,
        stencilZPass: THREE.ReplaceStencilOp,
      }),
    );
    this.cap.renderOrder = 2;
    this.cap.matrixAutoUpdate = false;
    this.root.add(this.cap);
    this.root.visible = false;
    scene.add(this.root);
  }

  set(s: SectionDef | null) {
    this.active = !!s;
    if (s) this.plane.copy(sectionPlane(s));
    this.root.visible = this.active;
    this.refresh();
  }

  /** Re-apply clipping and twins after the bodies change. */
  refresh() {
    for (const { twin } of this.twins) this.root.remove(twin);
    this.twins = [];
    const planes = this.active ? [this.plane] : null;
    this.bodiesRoot.traverse((o) => {
      const m = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
      if (!m) return;
      for (const mat of Array.isArray(m) ? m : [m]) {
        if ((mat.clippingPlanes?.length ?? 0) === (planes?.length ?? 0)) continue;
        mat.clippingPlanes = planes;
        mat.needsUpdate = true;
      }
      if (this.active && (o as THREE.Mesh).isMesh) {
        const twin = new THREE.Mesh((o as THREE.Mesh).geometry, this.twinMat);
        twin.matrixAutoUpdate = false;
        twin.matrixWorldAutoUpdate = false;
        twin.renderOrder = 1;
        this.twins.push({ src: o as THREE.Mesh, twin });
        this.root.add(twin);
      }
    });
  }

  /** Called every frame before rendering: twins follow their meshes (assembly drags), the cap covers the bodies. */
  sync(pixelSize: number) {
    if (!this.active) return;
    this.bodiesRoot.updateMatrixWorld();
    for (const { src, twin } of this.twins) {
      twin.matrixWorld.copy(src.matrixWorld);
      twin.visible = shown(src);
    }
    const sphere = this.bounds() ?? new THREE.Sphere(new THREE.Vector3(), 100);
    const size = Math.max(sphere.radius, 1) * 4;
    const center = this.plane.projectPoint(sphere.center, new THREE.Vector3());
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), this.plane.normal);
    this.cap.matrix.compose(center, q, new THREE.Vector3(size, size, 1));
    this.cap.matrixWorld.copy(this.cap.matrix);
    // keep the hatching a steady size on screen at any zoom
    const map = (this.cap.material as THREE.MeshStandardMaterial).map!;
    const n = size / (HATCH_PX * 3.5 * Math.max(pixelSize, 1e-6));
    map.repeat.set(n, n);
  }

  /** True when a world point survives the cut. */
  keeps(p: THREE.Vector3) {
    return !this.active || this.plane.distanceToPoint(p) >= -1e-6;
  }
}

function shown(o: THREE.Object3D | null): boolean {
  for (; o; o = o.parent) if (!o.visible) return false;
  return true;
}
