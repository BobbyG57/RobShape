import * as THREE from 'three';
import { PLANES } from '../kernel/planes.js';
import type { Feature, PlaneId, SketchFeature } from '../model/document';

export const PLANE_LABEL: Record<PlaneId, string> = { XY: 'Top', XZ: 'Front', YZ: 'Right' };
export const PLANE_VIEW: Record<PlaneId, 'top' | 'front' | 'right'> = { XY: 'top', XZ: 'front', YZ: 'right' };

/** Sketch-plane basis: x, y in the plane, z = normal; origin offset along the normal. */
export function planeMatrix(plane: PlaneId, offset = 0) {
  const p = PLANES[plane];
  const v = (a: number[]) => new THREE.Vector3(...a);
  return new THREE.Matrix4().makeBasis(v(p.x), v(p.y), v(p.n)).setPosition(v(p.n).multiplyScalar(offset || 0));
}

/** Plane and offset a sketch sits on, following a Plane feature reference. */
export function sketchPlaneOf(sk: SketchFeature, features: Feature[]): { plane: PlaneId; offset: number } {
  if (sk.planeRef) {
    const pf = features.find((f) => f.id === sk.planeRef);
    if (pf && pf.type === 'plane') return { plane: pf.base, offset: Number(pf.offset) || 0 };
  }
  return { plane: sk.plane, offset: Number(sk.offset) || 0 };
}
