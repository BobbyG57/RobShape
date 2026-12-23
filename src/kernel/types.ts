import type { Feature, SketchEntity } from '../model/document';

/** A mate connector candidate: a local frame in part coordinates (mm, Z up). */
export interface Connector {
  id: string;
  name: string;
  origin: [number, number, number];
  z: [number, number, number];
  x: [number, number, number];
  /** Face index the connector sits on (planar faces). */
  face?: number;
  /** Edge index the connector sits on (circular edges). */
  edge?: number;
  /** Radius of that circular edge, or of the cylinder (mm). */
  r?: number;
  /** Kept only so mates saved by older versions still resolve; not offered when picking. */
  legacy?: boolean;
}

/** One meshed part, as the kernel returns it. */
export interface MeshPart {
  id: string;
  name: string;
  vertices: Float32Array;
  normals: Float32Array;
  triangles: Uint32Array;
  /** Triangle ranges per B-rep face: start/count are indices into `triangles`. */
  faceGroups: { start: number; count: number; faceId: number }[];
  /** Line-segment positions per B-rep edge. */
  edges: Float32Array[];
  /** OpenCascade surface type per face ('PLANE', 'CYLINDRE', ...) and curve type per edge ('LINE', 'CIRCLE', ...) */
  faceKinds?: string[];
  edgeKinds?: string[];
  /** per edge: its two faces meet tangentially (cannot be filleted itself) */
  edgeSmooth?: boolean[];
  connectors: Connector[];
  /**
   * The part's box, on Part Studio parts only: mates use it to find their connectors again after the part is
   * edited (assembly/mateRefs.ts). Absent on imported files, which never change.
   */
  box?: { lo: number[]; size: number[]; diag: number };
  /** Colour from an imported file (r, g, b in 0..1, sRGB). */
  color?: [number, number, number];
}

/** One placed copy of an imported solid: column-major 4x4 transform (mm) and the assemblies above it. */
export interface StepOccurrence {
  part: string;
  T: number[];
  path: string[];
}

/** A STEP file as the kernel reads it: each distinct solid once, in its own coordinates, plus where its copies sit. */
export interface StepImport {
  parts: MeshPart[];
  occurrences: StepOccurrence[];
  /** the file has an assembly tree */
  assembly: boolean;
  rootName: string;
}

/** A sketch plane in world space: origin, in-plane x and y axes, normal. */
export interface Frame {
  o: [number, number, number];
  x: [number, number, number];
  y: [number, number, number];
  n: [number, number, number];
}

export interface FeatureStatus {
  ok: boolean;
  /** sketches: the plane the sketch was built on */
  frame?: Frame;
  suppressed?: boolean;
  error?: string;
  /** built, but something needs attention (e.g. a converted edge lost its model edge) */
  warning?: string;
  /** sketches: current geometry of converted (U) entities, re-projected from the model; null = edge gone */
  projected?: Record<string, Pick<SketchEntity, 't' | 'p' | 'c' | 'r' | 'pts'> | null>;
  /** the feature with its face/edge references re-found on the current model (new indices, signatures); see kernel/refs.js */
  fixed?: Feature;
  /** how many picked faces or edges could not be found any more ("Missing item") */
  missing?: number;
  /** a failed fillet / chamfer / shell: what caused it (shown in red) and sizes that work; see kernel.js roundFailure */
  cause?: FailureCause;
}

export interface FailureCause {
  /** the size that failed (radius, chamfer distance or wall), mm */
  size: number;
  /** largest size found to work for all picks, mm (0 = none) */
  max?: number;
  /** edges that fail: max = largest size that works on that edge alone (0 = none) */
  edges?: { b: string; e: number; max: number }[];
  /** faces behind a failed shell; r = radius of a rounded face */
  faces?: { b: string; f: number; r?: number }[];
  /** fillet: each edge works alone, not together */
  combined?: boolean;
  /** shell: the other direction works */
  flip?: boolean;
}

/** A curve feature (helix), meshed as a line list. */
export interface MeshCurve {
  id: string;
  name: string;
  lines: Float32Array;
}

export interface RebuildResult {
  status: Record<string, FeatureStatus>;
  bodies: MeshPart[];
  curves: MeshCurve[];
  error?: string;
  ms: number;
}

export type KernelState =
  | { phase: 'loading'; got: number; total: number; compiling?: boolean }
  | { phase: 'ready'; ms: number }
  | { phase: 'failed'; error: string };
