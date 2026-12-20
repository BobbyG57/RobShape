import * as THREE from 'three';
import type { MeshPart } from '../kernel/types';
import { COLORS } from './Viewer';

/** Geometry is shared between every object made from the same mesh (e.g. many assembly instances). */
const faceGeo = new WeakMap<MeshPart, THREE.BufferGeometry>();
const edgeGeo = new WeakMap<MeshPart, THREE.BufferGeometry>();
const edgeGeoEach = new WeakMap<MeshPart, THREE.BufferGeometry[]>();

function facesOf(m: MeshPart) {
  let g = faceGeo.get(m);
  if (!g) {
    g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(m.vertices, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(m.normals, 3));
    g.setIndex(new THREE.BufferAttribute(m.triangles, 1));
    g.computeBoundingSphere();
    faceGeo.set(m, g);
  }
  return g;
}

function mergedEdges(m: MeshPart) {
  let g = edgeGeo.get(m);
  if (!g) {
    const n = m.edges.reduce((s, e) => s + e.length, 0);
    const all = new Float32Array(n);
    let o = 0;
    for (const e of m.edges) { all.set(e, o); o += e.length; }
    g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(all, 3));
    edgeGeo.set(m, g);
  }
  return g;
}

function eachEdge(m: MeshPart) {
  let list = edgeGeoEach.get(m);
  if (!list) {
    list = m.edges.map((e) => new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(e, 3)));
    edgeGeoEach.set(m, list);
  }
  return list;
}

export interface PartObjectOptions {
  /** One LineSegments per B-rep edge, tagged with userData.edgeIndex (for edge picking). */
  pickableEdges?: boolean;
  color?: number;
}

/** A THREE.Group for one part: a mesh (userData.part = the MeshPart) plus its edges. */
export function buildPartObject(m: MeshPart, opts: PartObjectOptions = {}): THREE.Group {
  const g = new THREE.Group();
  const fileColor = m.color ? new THREE.Color().setRGB(m.color[0], m.color[1], m.color[2], THREE.SRGBColorSpace).getHex() : undefined;
  opts = { ...opts, color: opts.color ?? fileColor };
  const mat = new THREE.MeshStandardMaterial({
    color: opts.color ?? COLORS.part,
    metalness: 0.05,
    roughness: 0.6,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(facesOf(m), mat);
  mesh.userData.part = m;
  if (opts.color != null) mesh.userData.baseColor = opts.color;
  g.add(mesh);
  const edgeMat = new THREE.LineBasicMaterial({ color: COLORS.edge });
  if (opts.pickableEdges) {
    eachEdge(m).forEach((eg, i) => {
      const l = new THREE.LineSegments(eg, edgeMat.clone());
      l.userData.edgeIndex = i;
      g.add(l);
    });
  } else {
    g.add(new THREE.LineSegments(mergedEdges(m), edgeMat));
  }
  return g;
}

/** B-rep face index for a triangle of a part mesh. */
export function faceOfTriangle(m: MeshPart, triangle: number): number {
  const idx = triangle * 3;
  for (const fg of m.faceGroups) if (idx >= fg.start && idx < fg.start + fg.count) return fg.faceId;
  return -1;
}

/** Geometry of one B-rep face (for highlighting a picked face). */
export function faceGeometry(m: MeshPart, faceId: number): THREE.BufferGeometry | null {
  const fg = m.faceGroups.find((f) => f.faceId === faceId);
  if (!fg) return null;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(m.vertices, 3));
  g.setIndex(new THREE.BufferAttribute(m.triangles.slice(fg.start, fg.start + fg.count), 1));
  return g;
}
