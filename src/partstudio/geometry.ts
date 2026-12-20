import { showLength } from '../model/units';
import * as THREE from 'three';
import { PLANES } from '../kernel/planes.js';
import type { Frame, MeshPart, RebuildResult } from '../kernel/types';
import type { FaceRef, Feature, PlaneId, SketchFeature } from '../model/document';

export const PLANE_LABEL: Record<PlaneId, string> = { XY: 'Top', XZ: 'Front', YZ: 'Right' };

const v3 = (a: readonly number[]) => new THREE.Vector3(a[0], a[1], a[2]);

/** Frame of a default plane, offset along its normal. */
export function planeFrame(plane: PlaneId, offset = 0): Frame {
  const p = PLANES[plane];
  const o = p.n.map((v) => v * (Number(offset) || 0)) as Frame['o'];
  return { o, x: [...p.x] as Frame['x'], y: [...p.y] as Frame['y'], n: [...p.n] as Frame['n'] };
}

/** Sketch-plane basis as a matrix: x, y in the plane, z = normal, positioned at the frame origin. */
export function frameMatrix(f: Frame) {
  return new THREE.Matrix4().makeBasis(v3(f.x), v3(f.y), v3(f.n)).setPosition(v3(f.o));
}

/** Old name kept for Plane features. */
export function planeMatrix(plane: PlaneId, offset = 0) {
  return frameMatrix(planeFrame(plane, offset));
}

/**
 * Frame of a planar face, from the face's mate connector (centre + outward normal).
 * Same rule as kernel.js faceFrame: origin = world origin projected onto the face, x horizontal.
 */
export function faceFrameOf(part: MeshPart | undefined, face: number): Frame | null {
  const c = part?.connectors.find((k) => k.face === face);
  if (!c) return null;
  const n = v3(c.z).normalize();
  const x = Math.abs(n.z) > 0.999 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 0, 1).cross(n).normalize();
  const y = n.clone().cross(x);
  const o = n.clone().multiplyScalar(v3(c.origin).dot(n));
  return { o: o.toArray(), x: x.toArray(), y: y.toArray(), n: n.toArray() };
}

/** True when a face of a part is flat (only flat faces can hold a sketch). */
export const isPlanarFace = (part: MeshPart | undefined, face: number) => !!part?.connectors.some((k) => k.face === face);

/**
 * Where a sketch sits. Faces are resolved by the kernel (status frame); while that is not back yet,
 * the face's connector on the current meshes stands in.
 */
export function sketchFrameOf(
  sk: SketchFeature,
  features: Feature[],
  result?: RebuildResult | null,
  parts?: MeshPart[],
): Frame | null {
  if (sk.face) {
    const fromKernel = result?.status[sk.id]?.frame;
    if (fromKernel) return fromKernel;
    return faceFrameOf(parts?.find((p) => p.id === sk.face!.b), sk.face.f);
  }
  if (sk.planeRef) {
    const pf = features.find((f) => f.id === sk.planeRef);
    if (pf && pf.type === 'plane') return planeFrame(pf.base, pf.offset);
  }
  return planeFrame(sk.plane, sk.offset);
}

export const frameKey = (f: Frame | null) => (f ? [...f.o, ...f.x, ...f.n].map((v) => v.toFixed(5)).join(',') : '');

/** Camera direction (target to camera) that looks straight at a sketch plane. */
export function frameViewDir(f: Frame) {
  const d = v3(f.n).normalize();
  if (Math.abs(d.z) > 0.999) d.y -= 1e-4; // keep off the pole, like the Top/Bottom views
  return d.normalize();
}

/** What the sketch plane is called in the UI. */
export function sketchPlaneLabel(sk: SketchFeature, features: Feature[], partName: (id: string) => string, face?: FaceRef) {
  const f = face ?? sk.face;
  if (f) return `Face of ${partName(f.b)}`;
  if (sk.planeRef) return features.find((x) => x.id === sk.planeRef)?.name ?? 'Missing plane';
  return `${PLANE_LABEL[sk.plane]} plane${sk.offset ? ` (offset ${showLength(sk.offset)})` : ''}`;
}
