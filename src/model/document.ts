/**
 * Document model. A document holds tabs (Part Studios and Assemblies) and the STEP files
 * imported into it. Everything here is plain JSON so it can be saved, undone and exported.
 * Feature JSON is what the kernel replays (src/kernel/kernel.js).
 */

import { lastUnits, MM_PER, type LengthUnit } from './units';

export type PlaneId = 'XY' | 'XZ' | 'YZ';
export type Vec2 = [number, number];

export interface SketchEntity {
  id: string;
  t: 'line' | 'rect' | 'circle' | 'arc' | 'spline';
  /** line: [start, end]; arc: [start, end] counter-clockwise around c; rect (legacy): two opposite corners */
  p?: [Vec2, Vec2];
  /** circle / arc centre; circle radius (an arc's radius is |start - c|) */
  c?: Vec2;
  r?: number;
  /** spline: points it passes through */
  pts?: Vec2[];
  /** arc radius dimension */
  dr?: number;
  /** projected from model edges (Use, U): fixed in place */
  fixed?: boolean;
  /** the model edge a projected entity came from; the kernel re-projects it when the model changes */
  src?: { b: string; e: number };
  /** driving dimensions: line length, rect width/height, circle diameter */
  d?: number;
  dw?: number;
  dh?: number;
  dd?: number;
  /** where a dimension's text sits, relative to the line midpoint or circle centre (sketch mm) */
  dAt?: Vec2;
  /** line dimension: true length, or only its horizontal / vertical extent */
  dMode?: 'aligned' | 'h' | 'v';
  /** construction geometry (Q) never makes profiles */
  construction?: boolean;
  /** formulas behind the driving dimensions d, dd and dr (see Variable) */
  exprs?: Exprs;
}

/**
 * Formulas behind numbers, by field name: {"depth": "#width / 2"}. The number itself always holds the
 * current result, so anything that reads the document can ignore these. Only formulas that use a
 * variable are kept; model/variables.ts works them out again when a variable changes.
 */
export type Exprs = Record<string, string>;

/** A named value for the whole document, used in inputs as #name. */
export interface Variable {
  id: string;
  /** letters, digits and _; unique whatever the case */
  name: string;
  /** length: value is in mm. number: a plain number, such as a count, a ratio or degrees */
  kind: 'length' | 'number';
  value: number;
  /** formula, when it uses other variables; value is its result */
  expr?: string;
}

/**
 * A sketch point: a line or arc end (p0/p1), a circle or arc centre (c), or a spline point (s0, s1, ...).
 * The sketch origin is {e: 'origin', k: 'c'}.
 */
export interface PtRef { e: string; k: string }

/**
 * Sketch constraints. Most come from inference while drawing (Onshape-style soft snapping);
 * the sketcher's solver keeps them true while points are dragged or dimensions change.
 */
export type SketchConstraint =
  | { id: string; t: 'h' | 'v'; e: string }
  | { id: string; t: 'coincident'; a: PtRef; b: PtRef }
  | { id: string; t: 'midpoint'; a: PtRef; e: string }
  | { id: string; t: 'onCurve'; a: PtRef; e: string }
  /** equal length (lines) or radius (circles, arcs) */
  | { id: string; t: 'equal'; e: string; f: string }
  /** tangent: line to circle/arc, or circle/arc to circle/arc (inner = one inside the other) */
  | { id: string; t: 'tangent'; e: string; f: string; inner?: boolean }
  /** lines at a right angle, or in the same direction */
  | { id: string; t: 'perpendicular' | 'parallel'; e: string; f: string }
  /**
   * Held still: a whole entity (e) or one point (a). at: where its points were when it was fixed, in the order
   * of entityRefs (solver.ts); r: a circle's radius.
   */
  | { id: string; t: 'fix'; e?: string; a?: PtRef; at: Vec2[]; r?: number }
  | DistanceDim
  /** a and b mirror each other about line e */
  | { id: string; t: 'symmetric'; a: PtRef; b: PtRef; e: string }
  /**
   * Angle dimension between lines e and f, in degrees (0-180). The measured rays are se * dir(e) and
   * sf * dir(f) (dir = p0 to p1), turning from e's ray to f's in direction s (+1 counter-clockwise).
   * at: text position relative to where the lines cross.
   */
  | { id: string; t: 'angle'; e: string; f: string; v: number; se: 1 | -1; sf: 1 | -1; s: 1 | -1; at?: Vec2; expr?: string };

/**
 * Distance dimension between two things: points a and b (straight, or only across / up with dir), point a and
 * line e, or parallel lines e and f. v in mm. s keeps the side: the sign of b - a, or which side of line e.
 * at: text position relative to the middle of the span.
 */
export interface DistanceDim { id: string; t: 'distance'; a?: PtRef; b?: PtRef; e?: string; f?: string; dir?: 'h' | 'v'; v: number; s: 1 | -1; at?: Vec2; expr?: string }

interface FeatureBase {
  id: string;
  name: string;
  suppressed?: boolean;
  /** formulas behind this feature's numbers (depth, radius, angle...) */
  exprs?: Exprs;
}
export interface SketchFeature extends FeatureBase {
  type: 'sketch';
  plane: PlaneId;
  offset: number;
  /** id of a Plane feature this sketch sits on (overrides plane/offset) */
  planeRef?: string;
  /** planar face of a part this sketch sits on (overrides planeRef and plane/offset) */
  face?: FaceRef;
  ents: SketchEntity[];
  /** constraints between entities (absent on sketches made before constraints existed) */
  cons?: SketchConstraint[];
  /** show the sketch after it has been consumed by a feature */
  show?: boolean;
}
export type BodyOp = 'new' | 'add' | 'remove' | 'intersect';
/**
 * Parts that an Add, Remove or Intersect changes (part ids). Without it, Remove cuts every part, and Add and
 * Intersect change the newest one, which is how features from before this existed keep building.
 */
export interface Scoped { scope?: string[] }
export interface ExtrudeFeature extends FeatureBase, Scoped {
  type: 'extrude';
  sketch: string;
  depth: number;
  flip?: boolean;
  symmetric?: boolean;
  op: BodyOp;
}
export interface RevolveFeature extends FeatureBase, Scoped {
  type: 'revolve';
  sketch: string;
  /** 'x' | 'y' (sketch axes) or the id of a sketch line */
  axis: string;
  angle: number;
  op: BodyOp;
}
/**
 * What a picked face or edge looked like, so it can be found again after earlier features change
 * (kernel/refs.js): kind, centre or midpoint in mm (p) and relative to the part's box (m), direction or
 * axis (d), plane normal or, for edges, the normals of the faces meeting there (n), radius, length, area.
 */
export interface RefSig { k: string; p: number[]; m: number[]; d?: number[]; n?: number[] | number[][]; r?: number; l?: number; a?: number }
export interface EdgeRef { b: string; e: number; s?: RefSig }
export interface FaceRef { b: string; f: number; s?: RefSig }
export interface FilletFeature extends FeatureBase {
  type: 'fillet' | 'chamfer';
  radius: number;
  edges: EdgeRef[];
}
export interface ShellFeature extends FeatureBase {
  type: 'shell';
  thickness: number;
  /** where the wall goes: inside the part (it keeps its outside size) or added outside */
  side?: 'in' | 'out';
  /** shells from before `side`: these built the wrong way round and still do, so read shellOutward() instead */
  outward?: boolean;
  faces: FaceRef[];
}
/** Does this shell really add its wall outside? (The kernel has the same rule.) */
export const shellOutward = (f: Pick<ShellFeature, 'side' | 'outward'>) => (f.side ? f.side === 'out' : !f.outward);
/**
 * Move face (direct edit), for parts without history such as imports. offset: each face moves along
 * its own normal (positive = out of the material: a flat face moves out, a hole shrinks, a boss grows).
 * translate: faces move by `distance` along X, Y, Z or the first face's normal.
 */
export interface MoveFaceFeature extends FeatureBase {
  type: 'moveFace';
  mode: 'offset' | 'translate';
  distance: number;
  dir?: 'normal' | 'x' | 'y' | 'z';
  flip?: boolean;
  faces: FaceRef[];
}
export interface BooleanFeature extends FeatureBase {
  type: 'boolean';
  op: 'union' | 'subtract' | 'intersect';
  targets: string[];
  tools: string[];
  keepTools?: boolean;
}
export interface PlaneFeature extends FeatureBase {
  type: 'plane';
  base: PlaneId;
  offset: number;
}
/** Sweeps a sketch's regions along a path: another sketch's curves (one chain) or a helix. */
export interface SweepFeature extends FeatureBase, Scoped {
  type: 'sweep';
  /** profile sketch */
  sketch: string;
  /** path: id of a sketch or a helix feature */
  path: string;
  op: BodyOp;
}
/** Plane-like reference: a default plane, a Plane feature or a flat face of a part. */
export interface PlaneRef {
  plane?: PlaneId;
  planeRef?: string;
  face?: FaceRef;
}
/** Cuts parts with a plane; each separate solid becomes its own part. */
export interface SplitFeature extends FeatureBase {
  type: 'split';
  targets: string[];
  tool: PlaneRef;
  /** front = the side the plane's normal points to */
  keep: 'both' | 'front' | 'back';
}
/**
 * Tapers faces. The fixed end is the bottom or top of the picked faces along the pull direction
 * (found from the faces), or a picked flat face. Positive angles lean faces inward away from the fixed end.
 */
export interface DraftFeature extends FeatureBase {
  type: 'draft';
  faces: FaceRef[];
  angle: number;
  fixedAt: 'bottom' | 'top';
  neutral?: FaceRef;
  outward?: boolean;
}
/** Helix around a sketch circle, a circular edge or a cylindrical face. A curve, usable as a sweep path. */
export interface HelixFeature extends FeatureBase {
  type: 'helix';
  ref: { circle?: { sketch: string; ent: string }; edge?: EdgeRef; face?: FaceRef };
  mode: 'pitch' | 'turns';
  height: number;
  pitch: number;
  turns: number;
  /** on a cylindrical face: use the face's length as the height */
  fitHeight?: boolean;
  flip?: boolean;
  leftHand?: boolean;
  /** degrees, from world X (vertical axes) or the horizontal direction */
  startAngle?: number;
}
/**
 * Imported geometry (a STEP file) as plain parts that later features can build on.
 * Each placed copy of each solid becomes a part with id `<feature id>:<solid id>` (`#2`, `#3`... for copies).
 * The STEP bytes live in IndexedDB under `file` (store "steps").
 */
export interface ImportFeature extends FeatureBase {
  type: 'import';
  file: string;
  fileName: string;
  /** only these solids (ids from the file); all when absent */
  parts?: string[];
}
export type Feature =
  | SketchFeature
  | ImportFeature
  | SweepFeature
  | SplitFeature
  | DraftFeature
  | HelixFeature
  | ExtrudeFeature
  | RevolveFeature
  | FilletFeature
  | ShellFeature
  | MoveFaceFeature
  | BooleanFeature
  | PlaneFeature;
export type FeatureType = Feature['type'];

/** Is this sketch consumed by a feature (extruded, revolved or swept, or used as a sweep path)? */
export const sketchUsed = (features: Feature[], id: string) =>
  features.some((o) => ((o.type === 'extrude' || o.type === 'revolve' || o.type === 'sweep') && o.sketch === id) || (o.type === 'sweep' && o.path === id));

export interface PartStudio {
  kind: 'partStudio';
  id: string;
  name: string;
  features: Feature[];
  /** Features at index >= rollback are rolled back (not built). null = at the end. */
  rollback: number | null;
  /** Parts hidden in the view (body ids). */
  hiddenParts?: string[];
}

/** Where an assembly instance's geometry comes from. */
export type PartSource =
  | { kind: 'studio'; tab: string; part: string }
  | { kind: 'import'; file: string; part: string };

export const sourceKey = (s: PartSource) => (s.kind === 'studio' ? `studio:${s.tab}:${s.part}` : `import:${s.file}:${s.part}`);

export interface Instance {
  id: string;
  name: string;
  source: PartSource;
  fixed: boolean;
  /** Column-major 4x4 transform, same as THREE.Matrix4.elements. */
  T: number[];
  /** Hidden in the view (still solved and mated). */
  hidden?: boolean;
}

export type MateType = 'fastened' | 'revolute' | 'slider' | 'planar';
/**
 * What a picked mate connector looked like, so it can be found again after its part is edited
 * (assembly/mateRefs.ts): kind (`c` face centre or cylinder axis, `e` circle centre, `m` edge midpoint,
 * `p` corner, `x` circle centre without a face), position in mm (p) and relative to the part's box (m),
 * Z direction, circle radius, the signature of its face, and the nearest other connectors of the same
 * kind (o), so a deleted hole is never mistaken for its neighbour.
 */
export interface ConnSig { k: 'c' | 'e' | 'm' | 'p' | 'x'; p: number[]; m: number[]; z: number[]; r?: number; f?: RefSig; o?: number[][] }
/**
 * inst + connector id: an implicit connector of the part, or `mc:<id>` for an explicit Mate connector.
 * s: signature of an implicit connector on a Part Studio part (added by the app, absent in older files).
 */
export interface MateRef { inst: string; conn: string; s?: ConnSig }

/**
 * An explicit mate connector (Onshape's Mate connector feature), owned by one instance:
 * an implicit connector of its part, moved by `offset` (mm, in the base frame) and turned by `angle`
 * (deg, about its own Z), with optional Flip / 90° reorient. Mates refer to it as `mc:<id>`.
 */
export interface MateConnector {
  id: string;
  name: string;
  inst: string;
  base: string;
  /** signature of `base`, as on MateRef */
  s?: ConnSig;
  offset: [number, number, number];
  angle: number;
  /** formulas behind the offset (x, y, z) and angle */
  exprs?: Exprs;
  flip: boolean;
  rot90: number;
  suppressed?: boolean;
  /** A fixed frame in part coordinates (mm) used instead of `base`, e.g. a mate connector imported from Onshape. */
  frame?: { origin: [number, number, number]; z: [number, number, number]; x: [number, number, number] };
  /** the part's own connector that `frame` sits on; when the part is edited, the frame moves with it */
  anchor?: { conn: string; s: ConnSig };
}
export interface Mate {
  id: string;
  name: string;
  type: MateType;
  a: MateRef;
  b: MateRef;
  flip: boolean;
  rot90: number;
  /** revolute: angle (deg); slider: distance (mm); planar: rotation about the normal (deg) */
  value: number;
  min?: number;
  max?: number;
  /** planar: in-plane offsets (mm) */
  u?: number;
  v?: number;
  /** Onshape-style mate offset, applied in the first connector's frame: x, y, z (mm) and angle (deg) */
  offset?: { x: number; y: number; z: number; angle: number };
  /** formulas behind value, min, max, u, v and the offset's x, y, z, angle */
  exprs?: Exprs;
  suppressed?: boolean;
}

/** A rigid group: members keep the placement they had relative to members[0] when grouped. */
export interface Group {
  id: string;
  name: string;
  members: string[];
  /** member id -> column-major transform relative to members[0] */
  rel: Record<string, number[]>;
  suppressed?: boolean;
}

export interface Assembly {
  kind: 'assembly';
  id: string;
  name: string;
  instances: Instance[];
  mates: Mate[];
  groups: Group[];
  /** explicit Mate connectors */
  connectors: MateConnector[];
}

export type Tab = PartStudio | Assembly;

/** A STEP file imported into the document. Its meshes live in IndexedDB (see store.ts). */
export interface ImportedFile {
  id: string;
  name: string;
  fileName: string;
  parts: { id: string; name: string }[];
  /** where the file placed each copy of its parts (column-major, mm); files imported before this was kept have none */
  occurrences?: { part: string; T: number[]; path: string[] }[];
}

export interface RsDocument {
  version: 1;
  name: string;
  /** length unit the user types and reads in; geometry is always stored in mm. Missing = mm. */
  units?: LengthUnit;
  tabs: Tab[];
  imports: ImportedFile[];
  variables?: Variable[];
}

let counter = 0;
export const uid = (p: string) => `${p}_${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 5)}`;

export function nextName(base: string, existing: string[]) {
  let n = 1;
  while (existing.includes(`${base} ${n}`)) n++;
  return `${base} ${n}`;
}

export const endIndex = (ps: PartStudio) => (ps.rollback == null ? ps.features.length : ps.rollback);

export function emptyPartStudio(name: string): PartStudio {
  return { kind: 'partStudio', id: uid('ps'), name, features: [], rollback: null };
}

export function emptyAssembly(name: string): Assembly {
  return { kind: 'assembly', id: uid('asm'), name, instances: [], mates: [], groups: [], connectors: [] };
}

/** Starter document: a sample bracket Part Studio and an empty assembly. */
export function starterDocument(): RsDocument {
  const ps: PartStudio = {
    kind: 'partStudio',
    id: uid('ps'),
    name: 'Part Studio 1',
    rollback: null,
    features: [
      { id: 'sk1', type: 'sketch', name: 'Sketch 1', plane: 'XY', offset: 0, ents: [
        { id: 'r1', t: 'rect', p: [[-40, -25], [40, 25]], dw: 80, dh: 50 },
        { id: 'c1', t: 'circle', c: [-25, -10], r: 5, dd: 10 },
        { id: 'c2', t: 'circle', c: [25, -10], r: 5, dd: 10 },
      ] },
      { id: 'ex1', type: 'extrude', name: 'Extrude 1', sketch: 'sk1', depth: 10, op: 'new' },
      { id: 'sk2', type: 'sketch', name: 'Sketch 2', plane: 'XY', offset: 10, ents: [{ id: 'r2', t: 'rect', p: [[-40, 15], [40, 25]], dw: 80, dh: 10 }] },
      { id: 'ex2', type: 'extrude', name: 'Extrude 2', sketch: 'sk2', depth: 40, op: 'add' },
      { id: 'sk3', type: 'sketch', name: 'Sketch 3', plane: 'XZ', offset: 0, ents: [{ id: 'c3', t: 'circle', c: [0, 32], r: 9, dd: 18 }] },
      { id: 'ex3', type: 'extrude', name: 'Extrude 3', sketch: 'sk3', depth: 100, symmetric: true, op: 'remove' },
    ],
  };
  return { version: 1, name: 'Untitled document', units: lastUnits(), tabs: [ps, emptyAssembly('Assembly 1')], imports: [] };
}

/** Repair a document loaded from storage or a file, so older or hand-edited JSON still opens. */
export function normalizeDocument(raw: unknown): RsDocument {
  const d = raw as Partial<RsDocument> | null;
  if (!d || !Array.isArray(d.tabs) || !d.tabs.length) throw new Error('Not a RobShape document');
  const tabs = d.tabs.map((t): Tab => {
    if (t.kind === 'assembly') return { ...emptyAssembly(t.name), ...t, groups: t.groups ?? [], connectors: t.connectors ?? [] };
    return { ...emptyPartStudio(t.name), ...t, rollback: (t as PartStudio).rollback ?? null };
  });
  const units = d.units && d.units in MM_PER ? d.units : 'mm';
  return { version: 1, name: d.name || 'Untitled document', units, tabs, imports: d.imports ?? [], ...(d.variables?.length ? { variables: d.variables } : {}) };
}
