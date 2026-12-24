import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import * as THREE from 'three';
import { kernel } from '../kernel/client';
import { storeStepBytes } from '../model/store';
import type { FailureCause, MeshPart } from '../kernel/types';
import {
  endIndex,
  nextName,
  shellOutward,
  sketchUsed,
  uid,
  type BodyOp,
  type EdgeRef,
  type FaceRef,
  type Feature,
  type FeatureType,
  type PartStudio,
  type PlaneId,
  type SketchFeature,
} from '../model/document';
import type { PlaneName, Viewer } from '../viewer/Viewer';
import { COLORS } from '../viewer/Viewer';
import { buildPartObject, faceGeometry, faceOfTriangle } from '../viewer/meshObject';
import { getUnits, inUnits, niceDefault, showLength, useUnits, useVarScope } from '../model/units';
import { refreshFeature } from '../model/variables';
import { DialogFrame, LengthField, NumberField, Segmented, Toolbar, type ToolDef } from '../ui/Toolbar';
import { ContextMenu, useContextMenu, type MenuItem } from '../ui/ContextMenu';
import { icons, type IconName } from '../components/icons';
import { Sketcher, entityLine, SKETCH_COLORS, type SketchStatus, type SketchTool } from './sketcher';
import { FeatureList } from './FeatureList';
import { applyProjections, applyRefFixes } from './linked';
import { ConstraintManager } from './ConstraintManager';
import { DragHandle } from './DragHandle';
import { handleFor } from './handles';
import { useBuild, type Build } from './useBuild';
import { dropOpenSketch, keepOpenSketch, openSketchOf } from './openSketch';
import { setUndoScope, type UndoScope } from '../model/history';
import { FEATURE_TITLE, meta } from '../commands/commands';
import { keyFor } from '../commands/shortcuts';
import { useSearchActions, type SearchAction } from '../commands/search';
import { PLANE_LABEL, faceFrameOf, frameKey, frameMatrix, frameViewDir, isPlanarFace, planeFrame, planeMatrix, sketchFrameOf, sketchPlaneLabel } from './geometry';

/** Feature names as the command list has them (src/commands/commands.ts). */
export const FEATURE_LABEL: Record<FeatureType, string> = FEATURE_TITLE;

/** Features that add a new part or change parts already there (their `scope`). */
type ScopedFeature = Extract<Feature, { type: 'extrude' | 'revolve' | 'sweep' }>;
const SCOPED = new Set<FeatureType | null>(['extrude', 'revolve', 'sweep']);
const isScoped = (f: Feature): f is ScopedFeature => SCOPED.has(f.type);
/** The parts a feature changes to begin with: the one its sketch sits on, else the newest part (Add, Intersect) or every visible part (Remove). */
function scopeFor(d: ScopedFeature, features: Feature[], bodies: { id: string }[], hidden: string[] = []): string[] | undefined {
  if (d.op === 'new') return undefined;
  const others = bodies.map((b) => b.id).filter((id) => id !== d.id);
  const sk = features.find((f) => f.id === d.sketch);
  if (sk?.type === 'sketch' && sk.face && others.includes(sk.face.b)) return [sk.face.b];
  if (d.op !== 'remove') return others.length ? [others[others.length - 1]] : undefined;
  return others.some((id) => hidden.includes(id)) ? others.filter((id) => !hidden.includes(id)) : undefined;
}
/** Click a part: Remove cuts any number of parts, Add and Intersect change one. */
const toggleScope = (d: ScopedFeature, id: string) =>
  d.op !== 'remove' ? [id] : d.scope?.includes(id) ? d.scope.filter((x) => x !== id) : [...(d.scope ?? []), id];

/** Features whose references are picked on the model as it was before them. */
const PICKS_GEOMETRY = new Set<FeatureType>(['fillet', 'chamfer', 'shell', 'moveFace', 'boolean', 'draft', 'split']);
const MOVABLE = ['PLANE', 'CYLINDRE'];
const DRAFT_FIXED_COLOR = 0xe0a100;
/** edges and faces that make a feature fail */
const FAIL_COLOR = 0xd93025;
const PLANE_OF_NAME: Record<PlaneName, PlaneId> = { Top: 'XY', Front: 'XZ', Right: 'YZ' };

interface Editing {
  draft: Feature;
  isNew: boolean;
  index: number;
  /** sketch: waiting for the user to pick a plane or face before drawing */
  pickPlane?: boolean;
}

/** A sketch target picked in the view: a default plane, a Plane feature, or a planar face of a part. */
interface PlaneSel {
  plane?: PlaneId;
  planeRef?: string;
  face?: FaceRef;
}
/** What a context menu hands to a new feature: the face, edge, plane or parts that were right-clicked. */
interface StartSeed {
  plane?: PlaneSel;
  faces?: FaceRef[];
  edges?: EdgeRef[];
  helix?: { edge?: EdgeRef; face?: FaceRef };
  parts?: string[];
  /** the sketch to extrude or revolve, instead of the last one */
  sketch?: string;
}
/** One-click fixes for a failed fillet, chamfer or shell, from what the kernel found (status.cause). */
function quickFixes(draft: Feature, cause: FailureCause | undefined, upd: (patch: Partial<Feature>) => void) {
  if (!cause) return undefined;
  const fixes: { label: string; onClick: () => void }[] = [];
  const size = (mm: number) => showLength(mm, getUnits());
  if (draft.type === 'fillet' || draft.type === 'chamfer') {
    const word = draft.type === 'fillet' ? 'radius' : 'size';
    const bad = cause.edges ?? [];
    const fits = cause.combined ? [] : bad.filter((x) => x.max > 0);
    const max = cause.max || (fits.length === bad.length && fits.length ? Math.min(...fits.map((x) => x.max)) : 0);
    if (max) fixes.push({ label: `Use ${word} ${size(max)}`, onClick: () => upd({ radius: max }) });
    if (!cause.combined && bad.length && bad.length < draft.edges.length) {
      const drop = new Set(bad.map((x) => x.b + ':' + x.e));
      fixes.push({ label: `Leave out the red edge${bad.length > 1 ? 's' : ''}`, onClick: () => upd({ edges: draft.edges.filter((r) => !drop.has(r.b + ':' + r.e)) }) });
    }
  } else if (draft.type === 'shell') {
    if (cause.max) fixes.push({ label: `Use wall ${size(cause.max)}`, onClick: () => upd({ thickness: cause.max }) });
    const out = shellOutward(draft);
    if (cause.flip) fixes.push({ label: `Shell ${out ? 'inward' : 'outward'}`, onClick: () => upd({ side: out ? 'in' : 'out' }) });
  }
  return fixes;
}

const selKey = (s: PlaneSel | null) => (s ? `${s.plane ?? ''}|${s.planeRef ?? ''}|${s.face ? s.face.b + ':' + s.face.f : ''}` : '');

interface Props {
  ps: PartStudio;
  viewer: Viewer;
  toolbarEl: HTMLElement | null;
  panelEl: HTMLElement | null;
  commit: (fn: (ps: PartStudio) => PartStudio) => void;
  /** change the studio without an undo step (derived updates, such as converted edges following the model) */
  sync: (fn: (ps: PartStudio) => PartStudio) => void;
  onHint: (text: string) => void;
  onToast?: (text: string) => void;
}

export function PartStudioEditor({ ps, viewer, toolbarEl, panelEl, commit, sync, onHint, onToast }: Props) {
  useUnits(); // re-render labels (sketch plane offset, helix circles) when the document unit changes
  const stepInput = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [selParts, setSelParts] = useState<string[]>([]);
  const [selPlane, setSelPlane] = useState<PlaneSel | null>(null);
  const [hoverPick, setHoverPick] = useState<PlaneSel | null>(null);
  const [fade, setFade] = useState(false);
  const [showCons, setShowCons] = useState(true);
  const [skStatus, setSkStatus] = useState<SketchStatus | null>(null);
  const [sketchUi, setSketchUi] = useState<{ tool: SketchTool; construction: boolean; conKind?: string | null }>({ tool: 'line', construction: false });
  const [boolField, setBoolField] = useState<'targets' | 'tools'>('targets');
  const [splitField, setSplitField] = useState<'targets' | 'tool'>('targets');
  const [draftField, setDraftField] = useState<'faces' | 'neutral'>('faces');
  const pickFieldRef = useRef({ splitField, draftField });
  pickFieldRef.current = { splitField, draftField };
  const [planeVisible, setPlaneVisible] = useState<Record<PlaneName, boolean>>({ Top: true, Front: true, Right: true });
  const sketcher = useRef<Sketcher | null>(null);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const psRef = useRef(ps);
  psRef.current = ps;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const end = endIndex(ps);

  // ---------- what to build ----------
  /** the size of the edited feature is being dragged in the view */
  const [dragging, setDragging] = useState(false);
  const build = useMemo((): Build => {
    if (!editing) return { features: ps.features, upTo: end };
    const live = dragging;
    const features = [...ps.features];
    let upTo: number;
    if (editing.isNew) {
      features.splice(editing.index, 0, editing.draft);
      upTo = end + 1;
    } else {
      features[editing.index] = editing.draft;
      upTo = Math.max(end, editing.index + 1);
    }
    if (PICKS_GEOMETRY.has(editing.draft.type)) upTo = editing.index;
    // a helix changes no part, so it is shown while editing; later features stay out so picks match
    if (editing.draft.type === 'helix') upTo = editing.index + 1;
    return { features, upTo, at: editing.index, live };
  }, [ps.features, end, editing, dragging]);

  // result preview for features picked on the model before them (draft, split, fillet...): drawn as edges
  const previewBuild = useMemo(() => {
    if (!editing || !PICKS_GEOMETRY.has(editing.draft.type)) return null;
    return { ...build, upTo: editing.index + 1 };
  }, [editing, build]);
  const { result: preview } = useBuild(ps.id + ':preview', previewBuild, 120);
  const { result, building } = useBuild(ps.id + ':edit', build, 40);

  /** Download a STEP of the given parts (default: the selected parts, or all when none are selected). */
  const exportStep = useCallback(async (ids?: string[]) => {
    const pick = ids ?? selParts;
    const names = (result?.bodies ?? []).filter((b) => pick.includes(b.id)).map((b) => b.name);
    setExporting(true);
    try {
      const bytes = await kernel.exportStep(ps.features, endIndex(ps), pick);
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'model/step' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `${(names.length === 1 ? names[0] : ps.name).replace(/[^\w\- ]+/g, '_') || 'parts'}.step`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (err) {
      onToast?.('STEP export failed: ' + (err instanceof Error ? err.message : String(err)));
    } finally {
      setExporting(false);
    }
  }, [ps, selParts, result, onToast]);

  // converted (U) edges follow model changes: write re-projected geometry back into their sketches
  useEffect(() => {
    if (!result || editing) return;
    const fixedRefs = applyRefFixes(ps.features, result.status);
    const next = applyProjections(fixedRefs ?? ps.features, result.status) ?? fixedRefs;
    if (next) sync((p) => (p.features === ps.features ? { ...p, features: next } : p));
  }, [result, editing, ps.features, sync]);

  // ---------- bodies in the viewport ----------
  const objects = useMemo(
    () => (result?.bodies ?? []).map((b) => ({ id: b.id, part: b, object: buildPartObject(b, { pickableEdges: true }) })),
    [result],
  );
  // parts hidden from the Parts list
  const hiddenKey = (ps.hiddenParts ?? []).join('|');
  useEffect(() => {
    const hidden = new Set(ps.hiddenParts ?? []);
    for (const o of objects) o.object.visible = !hidden.has(o.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewer, objects, hiddenKey]);
  const setPartsHidden = useCallback(
    (ids: string[] | 'all', hidden: boolean) => {
      commit((p) => {
        const cur = new Set(p.hiddenParts ?? []);
        if (ids === 'all') cur.clear();
        else for (const id of ids) hidden ? cur.add(id) : cur.delete(id);
        return { ...p, hiddenParts: cur.size ? [...cur] : undefined };
      });
      if (hidden && ids !== 'all') setSelParts((sel) => sel.filter((id) => !ids.includes(id)));
    },
    [commit],
  );
  const firstFit = useRef(false);
  useEffect(() => {
    viewer.setBodies(objects);
    if (!firstFit.current && result) {
      firstFit.current = true;
      if (editingRef.current?.draft.type !== 'sketch') viewer.setView('iso'); // a sketch picked up again keeps its own view
    }
  }, [viewer, objects, result]);
  useEffect(() => () => viewer.setBodies([]), [viewer]);

  const pickingPlane = editing?.draft.type === 'sketch' && !!editing.pickPlane;
  const isSketching = editing?.draft.type === 'sketch' && !editing.pickPlane;
  useEffect(() => {
    viewer.setBodiesFaded(isSketching && fade);
    return () => viewer.setBodiesFaded(false);
  }, [viewer, isSketching, fade, objects]);
  useEffect(() => {
    if (!pickingPlane) setHoverPick(null);
    viewer.bodyHover = !pickingPlane;
    return () => { viewer.bodyHover = true; };
  }, [viewer, pickingPlane]);
  useEffect(() => {
    viewer.setPlanesVisible(!isSketching);
    (Object.keys(planeVisible) as PlaneName[]).forEach((p) => viewer.setPlaneVisible(p, planeVisible[p]));
    return () => viewer.setPlanesVisible(true);
  }, [viewer, isSketching, planeVisible]);

  const splitTool = editing?.draft.type === 'split' ? editing.draft.tool : null;
  const splitPlane = splitTool?.plane && !splitTool.planeRef && !splitTool.face ? splitTool.plane : null;
  useEffect(() => {
    const isDefault = (s: PlaneSel | null) => !!s?.plane && !s.planeRef && !s.face;
    const p = isDefault(hoverPick) ? hoverPick!.plane! : isDefault(selPlane) ? selPlane!.plane! : splitPlane;
    viewer.highlightPlane(p ? (PLANE_LABEL[p] as PlaneName) : null);
    return () => viewer.highlightPlane(null);
  }, [viewer, selPlane, hoverPick, splitPlane]);

  // faces: preselected (idle), hovered while picking a sketch plane, and the face being sketched on
  const activeFace = editing?.draft.type === 'sketch' ? editing.draft.face : undefined;
  const faceKey = [selKey(editing ? null : selPlane), selKey(hoverPick), activeFace ? activeFace.b + ':' + activeFace.f : '', isSketching].join('/');
  useEffect(() => {
    const list: [FaceRef | undefined, number, number][] = [
      [isSketching ? activeFace : undefined, COLORS.plane, 0.18],
      [editing ? undefined : selPlane?.face, COLORS.select, 0.5],
      [hoverPick?.face, COLORS.hover, 0.6],
    ];
    const g = new THREE.Group();
    const mats: THREE.Material[] = [];
    for (const [ref, color, opacity] of list) {
      if (!ref) continue;
      const part = objects.find((o) => o.id === ref.b)?.part;
      const geo = part && faceGeometry(part, ref.f);
      if (!geo) continue;
      const mat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity, side: THREE.DoubleSide, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
      mats.push(mat);
      const m = new THREE.Mesh(geo, mat);
      m.renderOrder = 3;
      g.add(m);
    }
    viewer.overlay.add(g);
    return () => {
      viewer.overlay.remove(g);
      g.traverse((c) => (c as THREE.Mesh).geometry?.dispose());
      mats.forEach((m) => m.dispose());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewer, objects, faceKey]);

  // selection colours: parts list selection, boolean targets/tools
  useEffect(() => {
    const d = editing?.draft;
    if (d?.type === 'boolean') {
      viewer.setSelection([]);
      viewer.setTints(new Map([...d.targets.map((id) => [id, COLORS.select] as const), ...d.tools.map((id) => [id, 0xe0a100] as const)]));
    } else if (d?.type === 'split') {
      viewer.setSelection([]);
      viewer.setTints(new Map(d.targets.map((id) => [id, COLORS.select] as const)));
    } else if (d && isScoped(d) && d.op !== 'new') {
      viewer.setSelection([]);
      viewer.setTints(new Map((d.scope ?? []).map((id) => [id, COLORS.select] as const)));
    } else {
      viewer.setTints(new Map());
      viewer.setSelection(editing ? [] : selParts);
    }
  }, [viewer, editing, selParts, objects]);

  // picked edges (fillet / chamfer) in the selection colour
  const pickedEdges =
    editing && (editing.draft.type === 'fillet' || editing.draft.type === 'chamfer')
      ? editing.draft.edges
      : editing?.draft.type === 'helix' && editing.draft.ref.edge
        ? [editing.draft.ref.edge]
        : null;
  // what made the feature being edited fail (kernel roundFailure / shellFailure), drawn in red
  const failCause = editing && PICKS_GEOMETRY.has(editing.draft.type) ? preview?.status[editing.draft.id]?.cause : undefined;
  const causeKey = JSON.stringify(failCause ?? null);
  useEffect(() => {
    const set = new Set((pickedEdges ?? []).map((r) => r.b + ':' + r.e));
    const bad = new Set((failCause?.edges ?? []).map((r) => r.b + ':' + r.e));
    for (const o of objects)
      o.object.traverse((c) => {
        if (c.userData.edgeIndex === undefined) return;
        const key = o.id + ':' + c.userData.edgeIndex;
        ((c as THREE.LineSegments).material as THREE.LineBasicMaterial).color.setHex(bad.has(key) ? FAIL_COLOR : set.has(key) ? COLORS.select : COLORS.edge);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [objects, pickedEdges, causeKey]);
  // faces behind a failed shell, in red over the model
  useEffect(() => {
    if (!failCause?.faces?.length) return;
    const g = new THREE.Group();
    const mat = new THREE.MeshBasicMaterial({ color: FAIL_COLOR, transparent: true, opacity: 0.6, side: THREE.DoubleSide, depthTest: false });
    for (const r of failCause.faces) {
      const part = objects.find((o) => o.id === r.b)?.part;
      const geo = part && faceGeometry(part, r.f);
      if (geo) g.add(new THREE.Mesh(geo, mat));
    }
    g.renderOrder = 4;
    viewer.overlay.add(g);
    return () => {
      viewer.overlay.remove(g);
      g.traverse((c) => (c as THREE.Mesh).geometry?.dispose());
      mat.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewer, objects, causeKey]);

  // picked faces as an overlay: shell and draft faces, helix and split faces in the selection colour,
  // the draft's fixed face in amber
  const d0 = editing?.draft;
  const pickedFaces: FaceRef[] | null =
    d0?.type === 'shell' || d0?.type === 'draft' || d0?.type === 'moveFace'
      ? d0.faces
      : d0?.type === 'helix' && d0.ref.face
        ? [d0.ref.face]
        : d0?.type === 'split' && d0.tool.face
          ? [d0.tool.face]
          : null;
  const fixedFace = d0?.type === 'draft' ? d0.neutral : undefined;
  const pickedKey = JSON.stringify([pickedFaces, fixedFace]);
  useEffect(() => {
    if (!pickedFaces?.length && !fixedFace) return;
    const g = new THREE.Group();
    const mat = new THREE.MeshBasicMaterial({ color: COLORS.select, transparent: true, opacity: 0.55, side: THREE.DoubleSide, depthTest: false });
    const fixedMat = new THREE.MeshBasicMaterial({ color: DRAFT_FIXED_COLOR, transparent: true, opacity: 0.6, side: THREE.DoubleSide, depthTest: false });
    for (const [r, m] of [...(pickedFaces ?? []).map((r) => [r, mat] as const), ...(fixedFace ? [[fixedFace, fixedMat] as const] : [])]) {
      const part = objects.find((o) => o.id === r.b)?.part;
      const geo = part && faceGeometry(part, r.f);
      if (geo) g.add(new THREE.Mesh(geo, m));
    }
    viewer.overlay.add(g);
    return () => {
      viewer.overlay.remove(g);
      g.traverse((c) => (c as THREE.Mesh).geometry?.dispose());
      mat.dispose();
      fixedMat.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewer, objects, pickedKey]);

  // the result of a draft / split / fillet... while it is being edited: the edges it makes, in blue over
  // the model (edges the parts already have are left out, so a busy imported part is not all blue)
  useEffect(() => {
    if (!preview?.bodies.length) return;
    const key = (e: Float32Array) => {
      const k = Math.floor(e.length / 6) * 3; // a point in the middle of the line list
      return `${Math.round(e[k] * 100)},${Math.round(e[k + 1] * 100)},${Math.round(e[k + 2] * 100)},${e.length}`;
    };
    const have = new Set<string>();
    for (const o of objects) if (o.object.visible) for (const e of o.part.edges) have.add(key(e));
    const g = new THREE.Group();
    const mat = new THREE.LineBasicMaterial({ color: COLORS.plane, transparent: true, opacity: 0.9, depthTest: false });
    const hid = new Set(ps.hiddenParts ?? []);
    for (const b of preview.bodies)
      for (const e of hid.has(b.id) ? [] : b.edges) {
        if (e.length < 6 || have.has(key(e))) continue;
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(e, 3));
        const l = new THREE.LineSegments(geo, mat);
        l.renderOrder = 4;
        g.add(l);
      }
    viewer.overlay.add(g);
    return () => {
      viewer.overlay.remove(g);
      g.traverse((c) => (c as THREE.LineSegments).geometry?.dispose());
      mat.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewer, preview, objects, hiddenKey]);

  // helixes and other curves
  const editingCurve = editing?.draft.type === 'helix' ? editing.draft.id : null;
  useEffect(() => {
    const curves = result?.curves ?? [];
    if (!curves.length) return;
    const g = new THREE.Group();
    const mats: THREE.Material[] = [];
    for (const c of curves) {
      const mat = new THREE.LineBasicMaterial({ color: c.id === editingCurve ? COLORS.select : SKETCH_COLORS.node });
      mats.push(mat);
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(c.lines, 3));
      g.add(new THREE.LineSegments(geo, mat));
    }
    viewer.overlay.add(g);
    return () => {
      viewer.overlay.remove(g);
      g.traverse((c) => (c as THREE.LineSegments).geometry?.dispose());
      mats.forEach((m) => m.dispose());
    };
  }, [viewer, result, editingCurve]);

  // ---------- sketches and datum planes drawn in the viewport ----------
  useEffect(() => {
    const g = new THREE.Group();
    const feats = build.features;
    const visibleEnd = editing ? Math.max(build.upTo, editing.index + 1) : build.upTo;
    feats.forEach((f, i) => {
      if (i >= visibleEnd || f.suppressed) return;
      if (f.type === 'plane') {
        const m = planeMatrix(f.base, f.offset);
        const sel =
          selPlane?.planeRef === f.id ||
          (editing?.draft.type === 'plane' && editing.draft.id === f.id) ||
          (editing?.draft.type === 'split' && editing.draft.tool.planeRef === f.id);
        const pg = new THREE.Group();
        pg.matrixAutoUpdate = false;
        pg.matrix.copy(m);
        const fill = new THREE.Mesh(
          new THREE.PlaneGeometry(80, 80),
          new THREE.MeshBasicMaterial({ color: COLORS.plane, transparent: true, opacity: sel ? 0.2 : 0.07, side: THREE.DoubleSide, depthWrite: false }),
        );
        fill.userData.planeFeature = f.id;
        const border = new THREE.LineSegments(
          new THREE.EdgesGeometry(fill.geometry),
          new THREE.LineBasicMaterial({ color: sel ? COLORS.select : COLORS.plane, transparent: true, opacity: 0.7 }),
        );
        pg.add(fill, border);
        g.add(pg);
      }
      if (f.type === 'sketch' && !(editing && editing.draft.id === f.id)) {
        const used = sketchUsed(feats, f.id);
        if (used && !f.show) return;
        const fr = sketchFrameOf(f, feats, result, result?.bodies);
        if (!fr) return;
        const sg = new THREE.Group();
        sg.matrixAutoUpdate = false;
        sg.matrix.copy(frameMatrix(fr));
        for (const e of f.ents) sg.add(entityLine(e, e.construction ? SKETCH_COLORS.construction : SKETCH_COLORS.sketch, true));
        g.add(sg);
      }
    });
    viewer.overlay.add(g);
    return () => {
      viewer.overlay.remove(g);
      g.traverse((c) => {
        const m = c as THREE.Mesh;
        m.geometry?.dispose();
        (m.material as THREE.Material | undefined)?.dispose?.();
      });
    };
  }, [viewer, build, editing, selPlane, result]);

  // ---------- starting, accepting, cancelling ----------
  const hasBody = (result?.bodies.length ?? 0) > 0;
  const start = useCallback(
    (type: FeatureType, seed?: StartSeed) => {
      if (editingRef.current) return;
      const target = seed?.plane ?? selPlane;
      const parts = seed?.parts ?? selParts;
      const index = end;
      const before = ps.features.slice(0, index);
      const sketches = before.filter((f): f is SketchFeature => f.type === 'sketch' && !f.suppressed);
      const lastSketch = sketches[sketches.length - 1]?.id ?? '';
      const op: BodyOp = hasBody ? 'add' : 'new';
      const base = { id: uid('f'), name: nextName(FEATURE_LABEL[type], ps.features.map((f) => f.name)) };
      let draft: Feature;
      let pickPlane = false;
      switch (type) {
        case 'sketch':
          // like Onshape: a sketch starts by picking its plane or face, unless one is already selected
          pickPlane = !target;
          draft = { ...base, type, plane: target?.plane ?? 'XY', offset: 0, planeRef: target?.planeRef, face: target?.face, ents: [], cons: [] };
          break;
        case 'extrude':
          draft = { ...base, type, sketch: seed?.sketch ?? lastSketch, depth: niceDefault(20), op, flip: false, symmetric: false };
          break;
        case 'revolve':
          draft = { ...base, type, sketch: seed?.sketch ?? lastSketch, axis: 'y', angle: 360, op };
          break;
        case 'fillet':
          draft = { ...base, type, radius: niceDefault(2), edges: seed?.edges ?? [] };
          break;
        case 'chamfer':
          draft = { ...base, type, radius: niceDefault(1), edges: seed?.edges ?? [] };
          break;
        case 'shell':
          draft = { ...base, type, thickness: niceDefault(2), side: 'in', faces: seed?.faces ?? [] };
          break;
        case 'moveFace':
          draft = { ...base, type, mode: 'offset', distance: niceDefault(1), dir: 'normal', faces: seed?.faces ?? [] };
          break;
        case 'boolean':
          draft = { ...base, type, op: 'union', targets: parts.slice(0, 1), tools: parts.slice(1) };
          setBoolField(parts.length ? 'tools' : 'targets');
          break;
        case 'plane':
          draft = { ...base, type, base: target?.plane && !target.planeRef ? target.plane : 'XY', offset: niceDefault(20) };
          break;
        case 'sweep': {
          // profile = the sketch before last, path = the last sketch or helix (draw the path last, like Onshape users do)
          const paths = before.filter((f) => !f.suppressed && (f.type === 'sketch' || f.type === 'helix'));
          const path = paths[paths.length - 1]?.id ?? '';
          const profile = [...sketches].reverse().find((s) => s.id !== path)?.id ?? '';
          draft = { ...base, type, sketch: profile, path, op };
          break;
        }
        case 'split': {
          // selected parts (or the only part) are cut; a preselected plane, or a face of another part, cuts them
          const targets = parts.length ? [...parts] : result?.bodies.length === 1 ? [result.bodies[0].id] : [];
          const tool = target && !(target.face && targets.includes(target.face.b)) ? { ...target } : {};
          draft = { ...base, type, keep: 'both', targets, tool };
          setSplitField(targets.length ? 'tool' : 'targets');
          break;
        }
        case 'draft':
          draft = { ...base, type, faces: seed?.faces ?? [], angle: 3, fixedAt: 'bottom' };
          setDraftField('faces');
          break;
        case 'helix': {
          const circle = [...sketches].reverse().flatMap((s) => s.ents.filter((e) => e.t === 'circle').map((e) => ({ sketch: s.id, ent: e.id })))[0];
          draft = { ...base, type, ref: seed?.helix ?? (circle ? { circle } : {}), mode: 'pitch', height: niceDefault(20), pitch: niceDefault(5), turns: 4, fitHeight: true, startAngle: 0 };
          break;
        }
        default:
          return;
      }
      if (isScoped(draft)) draft = { ...draft, scope: scopeFor(draft, ps.features, result?.bodies ?? [], ps.hiddenParts) };
      setSelParts([]);
      setSelPlane(null);
      setEditing({ draft, isNew: true, index, pickPlane });
    },
    [end, ps.features, ps.hiddenParts, hasBody, selPlane, selParts, result],
  );

  const edit = (id: string) => {
    if (editingRef.current) return;
    const index = ps.features.findIndex((f) => f.id === id);
    if (index < 0) return;
    const draft = structuredClone(ps.features[index]);
    if (draft.type === 'shell' && !draft.side) {
      // from before Shell was fixed: the dialog says where the wall really is, and OK keeps it there
      draft.side = shellOutward(draft) ? 'out' : 'in';
      delete draft.outward;
    }
    setEditing({ draft, isNew: false, index });
  };

  // a variable changed while a feature is open: its preview follows (an open sketch catches up when it is finished)
  const varScope = useVarScope();
  useEffect(() => {
    setEditing((e) => {
      if (!e || e.draft.type === 'sketch') return e;
      const draft = refreshFeature(e.draft, varScope);
      return draft === e.draft ? e : { ...e, draft };
    });
  }, [varScope]);

  const setDraft = (fn: (d: Feature) => Feature) => setEditing((e) => (e ? { ...e, draft: fn(e.draft) } : e));

  const accept = useCallback(() => {
    const ed = editingRef.current;
    if (!ed) return;
    dropOpenSketch(psRef.current.id);
    commit((p) => {
      const features = [...p.features];
      let rollback = p.rollback;
      if (ed.isNew) {
        features.splice(ed.index, 0, ed.draft);
        if (rollback != null) rollback++;
      } else features[ed.index] = ed.draft;
      return { ...p, features, rollback };
    });
    setEditing(null);
  }, [commit]);
  const cancel = useCallback(() => {
    dropOpenSketch(psRef.current.id);
    setEditing(null);
  }, []);

  // an unfinished sketch is kept as it is drawn, and picked up again after a reload or a look at another tab
  useEffect(() => {
    if (editing?.draft.type === 'sketch') keepOpenSketch(psRef.current, editing);
  }, [editing]);
  useEffect(() => {
    const s = openSketchOf(psRef.current);
    if (!s) return;
    setEditing((cur) => cur ?? s);
    onToastRef.current?.(`${s.draft.name} was not finished, so it is open again. Finish it, or cancel to drop the changes.`);
  }, [ps.id]);

  // undo and redo while a feature is open: a sketch has its own steps, other features have none
  const [sketchSteps, setSketchSteps] = useState({ canUndo: false, canRedo: false });
  const isOpen = !!editing;
  useEffect(() => {
    if (!isOpen) return;
    const s: UndoScope = {
      undo: () => sketcher.current?.undo(),
      redo: () => sketcher.current?.redo(),
      ...sketchSteps,
    };
    setUndoScope(s);
    return () => setUndoScope(null);
  }, [isOpen, sketchSteps]);

  /** Import STEP files as Import features at the rollback bar: their solids become parts to build on. */
  const importFiles = async (files: FileList | File[]) => {
    for (const file of Array.from(files)) {
      if (!/\.(step|stp)$/i.test(file.name)) {
        onToast?.(`${file.name} is not a STEP file (.step or .stp)`);
        continue;
      }
      setImporting(file.name);
      try {
        const bytes = await file.arrayBuffer();
        const fileId = uid('stp');
        const res = await kernel.importStep(bytes, file.name, fileId);
        await storeStepBytes(fileId, bytes);
        const name = file.name.replace(/\.(step|stp)$/i, '');
        commit((p) => {
          const at = endIndex(p);
          const features = [...p.features];
          features.splice(at, 0, { id: uid('f'), type: 'import', name, file: fileId, fileName: file.name });
          return { ...p, features, rollback: p.rollback == null ? null : p.rollback + 1 };
        });
        onToast?.(`Imported ${file.name}: ${res.occurrences.length} part${res.occurrences.length === 1 ? '' : 's'}`);
      } catch (err) {
        onToast?.(`Could not import ${file.name}: ${err instanceof Error ? err.message : err}`);
      } finally {
        setImporting(null);
      }
    }
  };

  // ---------- sketch mode ----------
  const sketchId = isSketching ? editing!.draft.id : null;
  const skFrame = isSketching ? sketchFrameOf(editing!.draft as SketchFeature, build.features, result, result?.bodies) : null;
  const skFrameKey = frameKey(skFrame);
  const skFrameRef = useRef(skFrame);
  skFrameRef.current = skFrame;
  const hasFrame = !!skFrame;
  useEffect(() => {
    if (!sketchId || !hasFrame) return;
    const sk = editingRef.current!.draft as SketchFeature;
    const s = new Sketcher(viewer, sk.ents, sk.cons, frameMatrix(skFrameRef.current!), {
      onChange: (ents, cons) => setDraft((d) => ({ ...(d as SketchFeature), ents, cons })),
      onHint,
      onToolChange: (tool, construction, conKind) => setSketchUi({ tool, construction, conKind }),
      onStatus: setSkStatus,
      onSteps: (canUndo, canRedo) => setSketchSteps({ canUndo, canRedo }),
    });
    s.setShowConstraints(showConsRef.current);
    sketcher.current = s;
    if (import.meta.env.DEV) (window as unknown as { __sketcher?: Sketcher }).__sketcher = s; // for browser tests
    return () => {
      s.dispose();
      sketcher.current = null;
      setSketchSteps({ canUndo: false, canRedo: false });
      onHint('');
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sketchId, hasFrame, viewer]);

  const showConsRef = useRef(showCons);
  showConsRef.current = showCons;
  useEffect(() => sketcher.current?.setShowConstraints(showCons), [showCons]);

  // follow the sketch plane (picked again, offset changed, face moved by an upstream edit) and look at it
  useEffect(() => {
    const fr = skFrameRef.current;
    if (!fr) return;
    sketcher.current?.setPlane(frameMatrix(fr));
    viewer.animateTo(frameViewDir(fr), true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [skFrameKey]);

  useEffect(() => {
    if (pickingPlane) onHint('Select a plane or a flat face to sketch on.');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pickingPlane]);

  // ---------- model-mode picking ----------
  const draftType = editing?.draft.type ?? null;
  /** the pickers of the current mode, for the right-click menu */
  const pickers = useRef<{
    pickEdge: (e: PointerEvent) => THREE.LineSegments | null;
    pickFace: (e: PointerEvent, kinds?: string[]) => FaceRef | null;
    pickAnyPlane: (e: PointerEvent) => { plane: PlaneId; planeRef?: string } | null;
  } | null>(null);
  useEffect(() => {
    if (draftType === 'sketch' && !pickingPlane) return;
    let hoverEdge: THREE.LineSegments | null = null;
    // fillet and chamfer only offer sharp edges: smooth edges (faces blending into each other) and
    // seams of round faces cannot be rounded, and imported parts are full of them
    const sharpOnly = draftType === 'fillet' || draftType === 'chamfer';
    const edgeObjects = () => {
      const out: THREE.Object3D[] = [];
      for (const o of objects) {
        if (!o.object.visible) continue;
        const smooth = o.part.edgeSmooth;
        o.object.traverse((c) => {
          if (c.userData.edgeIndex === undefined) return;
          if (sharpOnly && smooth?.[c.userData.edgeIndex]) return;
          out.push(c);
        });
      }
      return out;
    };
    /** The edge under the pointer, among the edges in front (not hidden behind a face). */
    const pickEdge = (e: PointerEvent) => {
      const body = viewer.hitBody(e);
      const ray = viewer.ray(e);
      const before = ray.params.Line.threshold;
      const px = viewer.pixelSize();
      ray.params.Line.threshold = px * 6;
      const hits = ray.intersectObjects(edgeObjects(), false);
      ray.params.Line.threshold = before;
      const front = body ? body.point.distanceTo(ray.ray.origin) + px * 4 : Infinity;
      // nearest to the pointer among the visible ones, so a crowded corner picks the edge it points at
      let best: THREE.Intersection | null = null;
      let bestD = Infinity;
      for (const h of hits) {
        if (h.distance > front) continue;
        const d = ray.ray.distanceSqToPoint(h.point);
        if (d < bestD) { bestD = d; best = h; }
      }
      return (best?.object as THREE.LineSegments) ?? null;
    };
    const paintHover = (l: THREE.LineSegments | null) => {
      if (hoverEdge === l) return;
      const cur = editingRef.current?.draft;
      const picked: EdgeRef[] = cur?.type === 'fillet' || cur?.type === 'chamfer' ? cur.edges : cur?.type === 'helix' && cur.ref.edge ? [cur.ref.edge] : [];
      const set = new Set(picked.map((r) => r.b + ':' + r.e));
      if (hoverEdge) {
        const k = hoverEdge.userData.bodyId + ':' + hoverEdge.userData.edgeIndex;
        (hoverEdge.material as THREE.LineBasicMaterial).color.setHex(set.has(k) ? COLORS.select : COLORS.edge);
      }
      hoverEdge = l;
      if (l) (l.material as THREE.LineBasicMaterial).color.setHex(COLORS.hover);
    };
    const pickFace = (e: PointerEvent, kinds?: string[]) => {
      const hit = viewer.hitBody(e);
      if (!hit) return null;
      const part = hit.object.userData.part as MeshPart;
      const f = faceOfTriangle(part, hit.faceIndex);
      if (f < 0) return null;
      if (kinds && part.faceKinds && !kinds.includes(part.faceKinds[f])) return null;
      return { b: hit.bodyId, f };
    };
    const partOf = (id: string) => objects.find((o) => o.id === id)?.part;
    /** helix axis under the pointer: a circular edge, else a cylindrical face */
    const pickHelixRef = (e: PointerEvent): { edge?: EdgeRef; face?: FaceRef; line?: THREE.LineSegments } | null => {
      const l = pickEdge(e);
      if (l) {
        const ref = { b: l.userData.bodyId as string, e: l.userData.edgeIndex as number };
        if (partOf(ref.b)?.edgeKinds?.[ref.e] === 'CIRCLE') return { edge: ref, line: l };
      }
      const face = pickFace(e, ['CYLINDRE']);
      return face ? { face } : null;
    };
    const DRAFTABLE = ['PLANE', 'CYLINDRE', 'CONE'];
    const pickPlaneFeature = (e: PointerEvent) => {
      const ray = viewer.ray(e);
      const fills: THREE.Object3D[] = [];
      viewer.overlay.traverse((c) => c.userData.planeFeature && fills.push(c));
      const hit = ray.intersectObjects(fills, false)[0];
      return (hit?.object.userData.planeFeature as string) ?? null;
    };
    const pickAnyPlane = (e: PointerEvent): { plane: PlaneId; planeRef?: string } | null => {
      const ref = pickPlaneFeature(e);
      if (ref) {
        const pf = ps.features.find((f) => f.id === ref);
        if (pf?.type === 'plane') return { plane: pf.base, planeRef: ref };
      }
      const n = viewer.hitPlane(e);
      return n ? { plane: PLANE_OF_NAME[n] } : null;
    };
    /** Plane, Plane feature or flat face under the pointer (sketch targets). */
    const pickSketchTarget = (e: PointerEvent): PlaneSel | null => {
      const p = pickAnyPlane(e);
      if (p) return p;
      const ref = pickFace(e);
      if (!ref) return null;
      const part = objects.find((o) => o.id === ref.b)?.part;
      return isPlanarFace(part, ref.f) ? { face: ref } : null;
    };
    pickers.current = { pickEdge, pickFace, pickAnyPlane };
    let lastHover = '';
    const setHoverTarget = (t: PlaneSel | null) => {
      const k = selKey(t);
      if (k === lastHover) return;
      lastHover = k;
      setHoverPick(t);
    };

    viewer.interaction = {
      hover(e) {
        if (draftType === 'sketch') {
          const t = pickSketchTarget(e);
          setHoverTarget(t);
          viewer.setCursor(t ? 'pointer' : '');
        } else if (draftType === 'fillet' || draftType === 'chamfer') {
          const l = pickEdge(e);
          paintHover(l);
          viewer.setCursor(l ? 'pointer' : '');
        } else if (draftType === 'shell') viewer.setCursor(pickFace(e) ? 'pointer' : '');
        else if (draftType === 'moveFace') viewer.setCursor(pickFace(e, MOVABLE) ? 'pointer' : '');
        else if (draftType === 'boolean' || SCOPED.has(draftType)) viewer.setCursor(viewer.hitBody(e) ? 'pointer' : '');
        else if (draftType === 'draft') {
          const neutral = pickFieldRef.current.draftField === 'neutral';
          viewer.setCursor(pickFace(e, neutral ? ['PLANE'] : DRAFTABLE) ? 'pointer' : '');
        } else if (draftType === 'split') {
          if (pickFieldRef.current.splitField === 'tool') {
            const t = pickSketchTarget(e);
            setHoverTarget(t);
            viewer.setCursor(t ? 'pointer' : '');
          } else viewer.setCursor(viewer.hitBody(e) ? 'pointer' : '');
        } else if (draftType === 'helix') {
          const h = pickHelixRef(e);
          paintHover(h?.line ?? null);
          viewer.setCursor(h ? 'pointer' : '');
        }
        else if (!draftType) viewer.setCursor(viewer.hitBody(e) || pickAnyPlane(e) ? 'pointer' : '');
      },
      click(e) {
        const ed = editingRef.current;
        if (draftType === 'sketch') {
          const t = pickSketchTarget(e);
          if (!t) return true;
          setHoverTarget(null);
          setEditing((cur) => {
            if (!cur || cur.draft.type !== 'sketch') return cur;
            const d = cur.draft;
            const draft: SketchFeature = t.face
              ? { ...d, face: t.face, planeRef: undefined }
              : t.planeRef
                ? { ...d, planeRef: t.planeRef, face: undefined }
                : { ...d, plane: t.plane!, planeRef: undefined, face: undefined };
            return { ...cur, draft, pickPlane: false };
          });
          return true;
        }
        if (draftType === 'fillet' || draftType === 'chamfer') {
          const l = pickEdge(e);
          if (!l) return true;
          const ref = { b: l.userData.bodyId as string, e: l.userData.edgeIndex as number };
          hoverEdge = null;
          setDraft((d) => {
            const f = d as Extract<Feature, { type: 'fillet' | 'chamfer' }>;
            const has = f.edges.some((r) => r.b === ref.b && r.e === ref.e);
            return { ...f, edges: has ? f.edges.filter((r) => !(r.b === ref.b && r.e === ref.e)) : [...f.edges, ref] };
          });
          return true;
        }
        if (draftType === 'shell' || draftType === 'moveFace') {
          const ref = pickFace(e, draftType === 'moveFace' ? MOVABLE : undefined);
          if (!ref) return true;
          setDraft((d) => {
            const f = d as Extract<Feature, { type: 'shell' | 'moveFace' }>;
            const has = f.faces.some((r) => r.b === ref.b && r.f === ref.f);
            return { ...f, faces: has ? f.faces.filter((r) => !(r.b === ref.b && r.f === ref.f)) : [...f.faces, ref] };
          });
          return true;
        }
        if (draftType === 'boolean') {
          const hit = viewer.hitBody(e);
          if (hit) toggleBooleanPart(hit.bodyId);
          return true;
        }
        if (SCOPED.has(draftType!)) {
          // the parts to add to, cut or intersect
          const id = viewer.hitBody(e)?.bodyId;
          if (id && id !== ed?.draft.id) setDraft((d) => (isScoped(d) && d.op !== 'new' ? { ...d, scope: toggleScope(d, id) } : d));
          return true;
        }
        if (draftType === 'draft') {
          const neutral = pickFieldRef.current.draftField === 'neutral';
          const ref = pickFace(e, neutral ? ['PLANE'] : DRAFTABLE);
          if (!ref) return true;
          const same = (r?: FaceRef) => !!r && r.b === ref.b && r.f === ref.f;
          setDraft((d) => {
            const f = d as Extract<Feature, { type: 'draft' }>;
            if (neutral) return { ...f, neutral: same(f.neutral) ? undefined : ref, faces: f.faces.filter((r) => !same(r)) };
            const has = f.faces.some(same);
            return { ...f, faces: has ? f.faces.filter((r) => !same(r)) : [...f.faces, ref], neutral: same(f.neutral) ? undefined : f.neutral };
          });
          if (neutral) setDraftField('faces'); // one fixed face; go back to picking faces
          return true;
        }
        if (draftType === 'split') {
          if (pickFieldRef.current.splitField === 'tool') {
            const t = pickSketchTarget(e);
            if (t) {
              setHoverTarget(null);
              setDraft((d) => ({ ...(d as Extract<Feature, { type: 'split' }>), tool: { ...t } }));
            }
          } else {
            const hit = viewer.hitBody(e);
            if (hit)
              setDraft((d) => {
                const f = d as Extract<Feature, { type: 'split' }>;
                return { ...f, targets: f.targets.includes(hit.bodyId) ? f.targets.filter((x) => x !== hit.bodyId) : [...f.targets, hit.bodyId] };
              });
          }
          return true;
        }
        if (draftType === 'helix') {
          const h = pickHelixRef(e);
          if (!h) return true;
          hoverEdge = null;
          setDraft((d) => ({ ...(d as Extract<Feature, { type: 'helix' }>), ref: h.edge ? { edge: h.edge } : { face: h.face } }));
          return true;
        }
        if (draftType === 'plane') {
          const p = pickAnyPlane(e);
          if (p && ed && !p.planeRef) setDraft((d) => ({ ...d, base: p.plane }));
          return true;
        }
        if (!draftType) {
          // a flat face click also preselects it as a sketch target (and selects its part as before)
          setSelPlane(pickSketchTarget(e));
          return false;
        }
        return false;
      },
      dblclick(e) {
        if (editingRef.current) return;
        const p = pickSketchTarget(e);
        if (p) {
          setSelPlane(p);
          setTimeout(() => startRef.current('sketch'));
        }
      },
      leave() {
        paintHover(null);
        setHoverTarget(null);
      },
    };
    return () => {
      viewer.interaction = null;
      viewer.setCursor('');
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewer, draftType, pickingPlane, objects, ps.features]);

  const startRef = useRef(start);
  startRef.current = start;

  const toggleBooleanPart = (id: string) =>
    setEditing((ed) => {
      if (!ed || ed.draft.type !== 'boolean') return ed;
      const d = ed.draft;
      const field = d.op === 'union' ? 'targets' : boolFieldRef.current;
      const other = field === 'targets' ? 'tools' : 'targets';
      const list = d[field].includes(id) ? d[field].filter((x) => x !== id) : [...d[field], id];
      return { ...ed, draft: { ...d, [field]: list, [other]: d[other].filter((x) => x !== id) } };
    });
  const boolFieldRef = useRef(boolField);
  boolFieldRef.current = boolField;

  // part selection from the viewport when idle
  useEffect(() => {
    viewer.onPick = (id, additive) => {
      if (editingRef.current?.draft.type === 'boolean') return;
      setSelParts((sel) => {
        if (!id) return additive ? sel : [];
        if (additive) return sel.includes(id) ? sel.filter((s) => s !== id) : [...sel, id];
        return [id];
      });
    };
    return () => {
      viewer.onPick = () => {};
    };
  }, [viewer]);

  // ---------- keyboard ----------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('input, select, textarea, .fd-cancel')) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const ed = editingRef.current;
      if (ed?.pickPlane) {
        if (e.key === 'Escape') {
          e.preventDefault();
          const empty = ed.draft.type === 'sketch' && !ed.draft.ents.length;
          if (ed.isNew && empty) cancel();
          else setEditing((cur) => (cur ? { ...cur, pickPlane: false } : cur));
        }
        return;
      }
      if (ed) {
        if (e.key === 'Enter') { e.preventDefault(); accept(); }
        else if (e.key === 'Escape' && ed.draft.type !== 'sketch') { e.preventDefault(); cancel(); }
        return;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [accept, cancel]);

  // ---------- toolbars ----------
  // names and icons come from the command list (src/commands/commands.ts), shared with the CLI and command search
  const tool = (cmd: string) => {
    const m = meta(cmd);
    return { label: m.label, icon: m.icon as IconName, aliases: m.aliases };
  };
  const draft = editing?.draft;
  const modelTools: ToolDef[][] = ([
    [{ id: 'sketch', ...tool('part.sketch'), onClick: () => start('sketch') }],
    [
      { id: 'extrude', ...tool('part.extrude'), onClick: () => start('extrude') },
      { id: 'revolve', ...tool('part.revolve'), onClick: () => start('revolve') },
      { id: 'sweep', ...tool('part.sweep'), onClick: () => start('sweep') },
    ],
    [
      { id: 'fillet', ...tool('part.fillet'), onClick: () => start('fillet') },
      { id: 'chamfer', ...tool('part.chamfer'), onClick: () => start('chamfer') },
      { id: 'draft', ...tool('part.draft'), onClick: () => start('draft') },
      { id: 'shell', ...tool('part.shell'), onClick: () => start('shell') },
    ],
    [{ id: 'moveFace', ...tool('part.moveFace'), onClick: () => start('moveFace') }],
    [
      { id: 'boolean', ...tool('part.boolean'), onClick: () => start('boolean') },
      { id: 'split', ...tool('part.split'), onClick: () => start('split') },
    ],
    [
      { id: 'plane', ...tool('part.plane'), onClick: () => start('plane') },
      { id: 'helix', ...tool('part.helix'), onClick: () => start('helix') },
    ],
    [{ id: 'import', label: importing ? `Importing ${importing}…` : 'Import STEP', icon: 'import', disabled: !!importing, onClick: () => stepInput.current?.click() }],
  ] as ToolDef[][]).map((g) => g.map((t) => ({ ...t, active: draft?.type === t.id, disabled: t.disabled || (!!editing && !t.soon), why: editing ? `Finish or cancel ${editing.draft.name} first` : undefined })));

  const sk = sketcher.current;
  const setTool = (t: SketchTool) => sk?.setTool(t);
  const sketchTools: ToolDef[][] = [
    [
      { id: 'select', label: 'Select', icon: 'select', shortcut: 'Esc', active: sketchUi.tool === 'select', onClick: () => setTool('select') },
    ],
    [
      { id: 'line', label: 'Line', icon: 'line', active: sketchUi.tool === 'line', onClick: () => setTool('line') },
      { id: 'midLine', label: 'Midpoint line', icon: 'midLine', active: sketchUi.tool === 'midline', onClick: () => setTool('midline') },
      { id: 'rect', label: 'Rectangle', icon: 'rect', active: sketchUi.tool === 'rect', onClick: () => setTool('rect') },
      { id: 'circle', label: 'Circle', icon: 'circle', active: sketchUi.tool === 'circle', onClick: () => setTool('circle') },
      { id: 'arc', label: '3-point arc', icon: 'arc', active: sketchUi.tool === 'arc', onClick: () => setTool('arc') },
      { id: 'tarc', label: 'Tangent arc', icon: 'tangentArc', active: sketchUi.tool === 'tarc', onClick: () => setTool('tarc') },
      { id: 'spline', label: 'Spline', icon: 'spline', active: sketchUi.tool === 'spline', onClick: () => setTool('spline') },
      { id: 'slot', label: 'Slot', icon: 'slot', active: sketchUi.tool === 'slot', onClick: () => sk?.slot() },
      { id: 'polygon', label: 'Inscribed polygon', icon: 'polygon', active: sketchUi.tool === 'polygon', onClick: () => setTool('polygon') },
    ],
    [
      { id: 'construction', label: 'Construction', icon: 'construction', active: sketchUi.construction, onClick: () => sk?.toggleConstruction() },
      { id: 'use', label: 'Use / convert', icon: 'use', active: sketchUi.tool === 'use', onClick: () => setTool('use') },
      { id: 'sketchFillet', label: 'Sketch fillet', icon: 'sketchFillet', active: sketchUi.tool === 'fillet', onClick: () => setTool('fillet') },
      { id: 'trim', label: 'Trim', icon: 'trim', active: sketchUi.tool === 'trim', onClick: () => setTool('trim') },
      { id: 'offset', label: 'Offset', icon: 'offset', onClick: () => sk?.offsetSelected() },
      { id: 'mirror', label: 'Mirror', icon: 'mirror', active: sketchUi.tool === 'mirror', onClick: () => setTool('mirror') },
      { id: 'linearPattern', label: 'Linear pattern', icon: 'linearPattern', onClick: () => sk?.patternSelected() },
    ],
    [
      { id: 'dim', label: 'Dimension', icon: 'dimension', active: sketchUi.tool === 'dim', onClick: () => setTool('dim') },
    ],
    [
      { id: 'coincident', label: 'Coincident', icon: 'coincident', active: sketchUi.conKind === 'coincident', onClick: () => sk?.constrain('coincident') },
      { id: 'concentric', label: 'Concentric', icon: 'concentric', active: sketchUi.conKind === 'concentric', onClick: () => sk?.constrain('concentric') },
      { id: 'equal', label: 'Equal', icon: 'equal', active: sketchUi.conKind === 'equal', onClick: () => sk?.constrain('equal') },
      { id: 'parallel', label: 'Parallel', icon: 'parallel', active: sketchUi.conKind === 'parallel', onClick: () => sk?.constrain('parallel') },
      { id: 'perpendicular', label: 'Perpendicular', icon: 'perpendicular', active: sketchUi.conKind === 'perpendicular', onClick: () => sk?.constrain('perpendicular') },
      { id: 'horizontal', label: 'Horizontal', icon: 'horizontal', active: sketchUi.conKind === 'h', onClick: () => sk?.constrain('h') },
      { id: 'vertical', label: 'Vertical', icon: 'vertical', active: sketchUi.conKind === 'v', onClick: () => sk?.constrain('v') },
      { id: 'midpoint', label: 'Midpoint', icon: 'midpoint', active: sketchUi.conKind === 'midpoint', onClick: () => sk?.constrain('midpoint') },
      { id: 'tangent', label: 'Tangent', icon: 'tangent', active: sketchUi.conKind === 'tangent', onClick: () => sk?.constrain('tangent') },
      { id: 'fixSketch', label: 'Fix', icon: 'fix', active: sketchUi.conKind === 'fix', onClick: () => sk?.constrain('fix') },
    ],
    [{ id: 'finish', label: 'Finish sketch', icon: 'finish', shortcut: 'Enter', primary: true, onClick: accept }],
  ];

  // ---------- command search ----------
  // while sketching, picking a part tool finishes the sketch and starts that tool on it
  const startNext = useRef<{ type: FeatureType; sketch: string } | null>(null);
  useEffect(() => {
    if (editing || !startNext.current) return;
    const { type, sketch } = startNext.current;
    startNext.current = null;
    startRef.current(type, { sketch });
  }, [editing]);
  useSearchActions('editor', [
    ...(isSketching
      ? [
          ...modelTools.flat().filter((t) => t.id !== 'sketch' && t.id !== 'import').map((t): SearchAction => ({
            id: 'tool.' + t.id,
            title: t.label,
            icon: icons[t.icon],
            aliases: t.aliases,
            note: 'finishes this sketch',
            after: true,
            run: () => { startNext.current = { type: t.id as FeatureType, sketch: editing!.draft.id }; accept(); },
          })),
          { id: 'sketch.constraints', title: showCons ? 'Hide constraints' : 'Show constraints', icon: showCons ? icons.eyeOff : icons.eye, quiet: true, run: () => setShowCons(!showCons) },
          { id: 'sketch.dim', title: fade ? 'Show parts normally' : 'Dim parts', icon: icons.display, aliases: ['fade'], quiet: true, run: () => setFade(!fade) },
        ]
      : []),
    ...(editing
      ? []
      : [
          ...ps.features.map((f): SearchAction => ({ id: 'feature.' + f.id, title: `Edit ${f.name}`, icon: icons[f.type], aliases: [f.name], note: 'feature', quiet: true, after: true, run: () => edit(f.id) })),
          { id: 'part.showAll', title: 'Show all parts', icon: icons.eye, aliases: ['unhide'], quiet: true, disabled: ps.hiddenParts?.length ? undefined : 'No parts are hidden', run: () => setPartsHidden('all', false) },
          { id: 'part.exportStep', title: selParts.length ? 'Export selected parts as STEP' : 'Export all parts as STEP', icon: icons.download, aliases: ['save step', 'download step', 'stp'], disabled: hasBody && !exporting ? undefined : 'No parts to export', run: () => void exportStep() },
        ]),
  ]);

  // ---------- dialog ----------
  const status = draft ? (PICKS_GEOMETRY.has(draft.type) ? preview : result)?.status[draft.id] : undefined;
  const sketchesBefore = editing
    ? build.features.slice(0, editing.index).filter((f): f is SketchFeature => f.type === 'sketch')
    : [];
  const partName = (id: string) => objects.find((o) => o.id === id)?.part.name ?? 'Missing part';

  // ---------- drag handle ----------
  const shownParts = useMemo(() => objects.map((o) => o.part), [objects]);
  const handle = useMemo(() => (draft && !editing?.pickPlane ? handleFor(draft, build.features, result, shownParts) : null), [draft, editing?.pickPlane, build.features, result, shownParts]);
  const handleFormula = handle ? draft?.exprs?.[handle.field] : undefined;

  let dialog: React.ReactNode = null;
  if (editing && draft) {
    const upd = (patch: Partial<Feature>) =>
      setDraft((d) => {
        // a value set by hand (or by a quick fix) lets go of the formula it had
        const { exprs, ...rest } = d;
        const left = Object.fromEntries(Object.entries({ ...exprs, ...patch.exprs }).filter(([k]) => !(k in patch) || patch.exprs?.[k]));
        return { ...rest, ...patch, exprs: Object.keys(left).length ? left : undefined } as Feature;
      });
    /** value, formula and change handler of a number field of this feature */
    const num = (k: string, fallback = 0) => ({
      value: ((draft as unknown as Record<string, number>)[k] ?? fallback),
      expr: draft.exprs?.[k],
      linkable: true,
      onChange: (v: number, expr?: string) => upd({ [k]: v, ...(expr ? { exprs: { [k]: expr } } : {}) } as Partial<Feature>),
    });
    let body: React.ReactNode = null;
    let canOk = true;
    // extrude, revolve, sweep: which parts they change
    const bodies = result?.bodies ?? [];
    const setOp = (op: BodyOp) => isScoped(draft) && upd({ op, scope: scopeFor({ ...draft, op }, build.features, bodies, ps.hiddenParts) });
    const pickProfile = (sketch: string) => isScoped(draft) && upd({ sketch, scope: scopeFor({ ...draft, sketch }, build.features, bodies, ps.hiddenParts) });
    let scopeField: React.ReactNode = null;
    if (isScoped(draft) && draft.op !== 'new') {
      const names = draft.scope?.map(partName).join(', ');
      const newest = bodies.filter((b) => b.id !== draft.id).at(-1);
      scopeField = (
        <>
          <div className="fd-pick on">
            <span>{draft.op === 'add' ? 'Add to' : draft.op === 'remove' ? 'Cut' : 'Intersect with'}</span>
            <span className="v">{draft.scope ? names || 'Click parts in the view' : draft.op === 'remove' ? 'Every part it goes through' : newest ? partName(newest.id) : 'Click a part in the view'}</span>
          </div>
          {draft.op === 'remove' && draft.scope && <button className="link-btn" onClick={() => upd({ scope: undefined })}>Cut every part</button>}
          {bodies.length > 1 && <div className="fd-note">{draft.op === 'remove' ? 'Click parts in the view to pick which ones are cut.' : 'Click another part in the view to change it.'}</div>}
        </>
      );
    }
    switch (draft.type) {
      case 'import':
        body = (
          <div className="fd-note">
            {draft.fileName}. Imported parts have no feature history: sketch on their faces and add features to keep modeling.
          </div>
        );
        break;
      case 'sketch': {
        const pick = !!editing.pickPlane;
        canOk = !pick;
        const label = sketchPlaneLabel(draft, build.features, partName);
        body = (
          <>
            <button className={'fd-pick' + (pick ? ' on' : '')} onClick={() => setEditing((cur) => (cur ? { ...cur, pickPlane: !cur.pickPlane } : cur))}>
              <span>Sketch plane</span>
              <span className="v">{pick ? 'Select a plane or flat face in the view' : label}</span>
            </button>
            {!pick && !draft.planeRef && !draft.face && <LengthField label="Offset from plane" {...num('offset')} />}
            {!pick && sk && <ConstraintManager sketcher={sk} />}
            {!pick && (
              <div className="fd-note">
                {draft.ents.length} {draft.ents.length === 1 ? 'entity' : 'entities'}. Closed loops become regions; construction lines (Q) are ignored.
                Press Enter or Finish sketch when done.
              </div>
            )}
          </>
        );
        break;
      }
      case 'extrude':
      case 'revolve': {
        const sketch = sketchesBefore.find((s) => s.id === draft.sketch);
        canOk = !!sketch && draft.scope?.length !== 0;
        body = (
          <>
            <Segmented<BodyOp>
              value={draft.op}
              options={[['new', 'New'], ['add', 'Add'], ['remove', 'Remove'], ['intersect', 'Intersect']]}
              onChange={setOp}
            />
            {scopeField}
            <label className="fd-field">
              <span>Sketch</span>
              <select value={draft.sketch} onChange={(e) => pickProfile(e.target.value)}>
                {!sketch && <option value="">Pick a sketch</option>}
                {sketchesBefore.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </label>
            {draft.type === 'extrude' ? (
              <>
                <LengthField label="Depth" {...num('depth')} />
                <label className="fd-check"><input type="checkbox" checked={!!draft.symmetric} onChange={(e) => upd({ symmetric: e.target.checked })} /> Symmetric</label>
                {!draft.symmetric && <label className="fd-check"><input type="checkbox" checked={!!draft.flip} onChange={(e) => upd({ flip: e.target.checked })} /> Opposite direction</label>}
              </>
            ) : (
              <>
                <label className="fd-field">
                  <span>Revolve axis</span>
                  <select value={draft.axis} onChange={(e) => upd({ axis: e.target.value })}>
                    <option value="x">Sketch X axis</option>
                    <option value="y">Sketch Y axis</option>
                    {sketch?.ents.filter((e) => e.t === 'line').map((l, i) => (
                      <option key={l.id} value={l.id}>Line {i + 1}{l.construction ? ' (construction)' : ''}</option>
                    ))}
                  </select>
                </label>
                <NumberField label="Angle" unit="deg" {...num('angle')} />
              </>
            )}
          </>
        );
        break;
      }
      case 'fillet':
      case 'chamfer':
        canOk = draft.edges.length > 0;
        body = (
          <>
            <div className="fd-selection">{draft.edges.length ? `${draft.edges.length} edge${draft.edges.length > 1 ? 's' : ''} selected` : 'Click edges in the view'}</div>
            <LengthField label={draft.type === 'fillet' ? 'Radius' : 'Distance'} min={0} {...num('radius')} />
            {draft.edges.length > 0 && <button className="link-btn" onClick={() => upd({ edges: [] })}>Clear selection</button>}
          </>
        );
        break;
      case 'shell':
        canOk = draft.faces.length > 0;
        body = (
          <>
            <div className="fd-selection">{draft.faces.length ? `${draft.faces.length} face${draft.faces.length > 1 ? 's' : ''} to remove` : 'Click faces to remove'}</div>
            <LengthField label="Thickness" min={0} {...num('thickness')} />
            <label className="fd-check"><input type="checkbox" checked={shellOutward(draft)} onChange={(e) => upd({ side: e.target.checked ? 'out' : 'in' })} /> Thicken outward</label>
            <div className="fd-note">{shellOutward(draft) ? 'The wall is added outside, so the part gets bigger.' : 'The wall is inside: the part keeps its outside size.'}</div>
          </>
        );
        break;
      case 'moveFace': {
        canOk = draft.faces.length > 0;
        const dirs: ['normal' | 'x' | 'y' | 'z', string][] = [['normal', 'Normal'], ['x', 'X'], ['y', 'Y'], ['z', 'Z']];
        body = (
          <>
            <Segmented value={draft.mode} options={[['offset', 'Offset'], ['translate', 'Translate']]} onChange={(mode) => upd({ mode })} />
            <div className="fd-selection">{draft.faces.length ? `${draft.faces.length} face${draft.faces.length > 1 ? 's' : ''}` : 'Click flat faces, or round holes and bosses'}</div>
            <LengthField label="Distance" {...num('distance')} />
            {draft.mode === 'translate' ? (
              <>
                <Segmented value={draft.dir ?? 'normal'} options={dirs} onChange={(dir) => upd({ dir })} />
                <label className="fd-check"><input type="checkbox" checked={!!draft.flip} onChange={(e) => upd({ flip: e.target.checked })} /> Opposite direction</label>
              </>
            ) : (
              <div className="fd-note">Positive moves a face out of the material: a flat face grows the part, a hole gets smaller (by the distance on its radius), a boss gets bigger.</div>
            )}
          </>
        );
        break;
      }
      case 'boolean': {
        const field = draft.op === 'union' ? 'targets' : boolField;
        canOk = draft.op === 'union' ? draft.targets.length + draft.tools.length >= 2 : draft.targets.length > 0 && draft.tools.length > 0;
        const list = (k: 'targets' | 'tools', label: string) => (
          <button className={'fd-pick' + (field === k ? ' on' : '')} onClick={() => setBoolField(k)}>
            <span>{label}</span>
            <span className="v">{draft[k].length ? draft[k].map(partName).join(', ') : field === k ? 'Click parts in the view' : 'None'}</span>
          </button>
        );
        body = (
          <>
            <Segmented value={draft.op} options={[['union', 'Union'], ['subtract', 'Subtract'], ['intersect', 'Intersect']]} onChange={(op) => upd({ op, targets: [...draft.targets, ...(op === 'union' ? draft.tools : [])], tools: op === 'union' ? [] : draft.tools })} />
            {draft.op === 'union' ? list('targets', 'Parts to merge') : (
              <>
                {list('targets', 'Targets')}
                {list('tools', 'Tools')}
                <label className="fd-check"><input type="checkbox" checked={!!draft.keepTools} onChange={(e) => upd({ keepTools: e.target.checked })} /> Keep tools</label>
              </>
            )}
          </>
        );
        break;
      }
      case 'sweep': {
        const paths = build.features.slice(0, editing.index).filter((f) => f.type === 'sketch' || f.type === 'helix');
        canOk = !!draft.sketch && !!draft.path && draft.sketch !== draft.path && draft.scope?.length !== 0;
        body = (
          <>
            <Segmented<BodyOp>
              value={draft.op}
              options={[['new', 'New'], ['add', 'Add'], ['remove', 'Remove'], ['intersect', 'Intersect']]}
              onChange={setOp}
            />
            {scopeField}
            <label className="fd-field">
              <span>Profile</span>
              <select value={draft.sketch} onChange={(e) => pickProfile(e.target.value)}>
                {!draft.sketch && <option value="">Pick a sketch</option>}
                {sketchesBefore.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </label>
            <label className="fd-field">
              <span>Path</span>
              <select value={draft.path} onChange={(e) => upd({ path: e.target.value })}>
                {!draft.path && <option value="">Pick a sketch or helix</option>}
                {paths.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </label>
            <div className="fd-note">
              The profile's closed regions follow the path. A path is a sketch whose lines, arcs and splines join end to end, or a helix.
              Sketch the profile across the start of the path.
            </div>
          </>
        );
        break;
      }
      case 'split': {
        const field = splitField;
        const t = draft.tool;
        const toolLabel = t.face ? `Face of ${partName(t.face.b)}` : t.planeRef ? (build.features.find((f) => f.id === t.planeRef)?.name ?? 'Missing plane') : t.plane ? PLANE_LABEL[t.plane] + ' plane' : null;
        canOk = draft.targets.length > 0 && !!toolLabel;
        body = (
          <>
            <button className={'fd-pick' + (field === 'targets' ? ' on' : '')} onClick={() => setSplitField('targets')}>
              <span>Parts to split</span>
              <span className="v">{draft.targets.length ? draft.targets.map(partName).join(', ') : field === 'targets' ? 'Click parts in the view' : 'None'}</span>
            </button>
            <button className={'fd-pick' + (field === 'tool' ? ' on' : '')} onClick={() => setSplitField('tool')}>
              <span>Split with</span>
              <span className="v">{toolLabel ?? (field === 'tool' ? 'Click a plane or flat face' : 'None')}</span>
            </button>
            <label className="fd-field">
              <span>Keep</span>
              <select value={draft.keep} onChange={(e) => upd({ keep: e.target.value as typeof draft.keep })}>
                <option value="both">Both sides (two parts)</option>
                <option value="front">Side the plane faces</option>
                <option value="back">Opposite side</option>
              </select>
            </label>
          </>
        );
        break;
      }
      case 'draft': {
        const field = draftField;
        canOk = draft.faces.length > 0;
        body = (
          <>
            <button className={'fd-pick' + (field === 'faces' ? ' on' : '')} onClick={() => setDraftField('faces')}>
              <span>Faces to taper</span>
              <span className="v">{draft.faces.length ? `${draft.faces.length} face${draft.faces.length > 1 ? 's' : ''}` : 'Click the side faces in the view'}</span>
            </button>
            <NumberField label="Angle" unit="deg" min={0} {...num('angle')} />
            <div className="fd-field">
              <span>Keep size at</span>
              {draft.neutral ? (
                <span>
                  Picked face <button className="link-btn" onClick={() => upd({ neutral: undefined })}>Clear</button>
                </span>
              ) : (
                <Segmented value={draft.fixedAt} options={[['bottom', 'Bottom'], ['top', 'Top']]} onChange={(fixedAt) => upd({ fixedAt })} />
              )}
            </div>
            <label className="fd-check"><input type="checkbox" checked={!!draft.outward} onChange={(e) => upd({ outward: e.target.checked })} /> Widen instead (lean outward)</label>
            <button className={'fd-pick' + (field === 'neutral' ? ' on' : '')} onClick={() => setDraftField(field === 'neutral' ? 'faces' : 'neutral')}>
              <span>Fixed face (optional)</span>
              <span className="v">{draft.neutral ? 'Picked (amber)' : field === 'neutral' ? 'Click a flat face to keep its size' : 'Not needed for most parts'}</span>
            </button>
            <div className="fd-note">
              The faces keep their size at the {draft.neutral ? 'picked face' : draft.fixedAt} and lean {draft.outward ? 'outward' : 'inward'} by the angle going away from it.
              Blue lines show the result.
            </div>
          </>
        );
        break;
      }
      case 'helix': {
        const circles = sketchesBefore.flatMap((s) =>
          s.ents.filter((e) => e.t === 'circle' && !e.construction).map((e, i) => ({ value: s.id + '/' + e.id, label: `${s.name}: circle ${i + 1} (⌀ ${showLength(2 * (e.r ?? 0), getUnits(), 3)})` })),
        );
        const r = draft.ref;
        const circleValue = r.circle ? r.circle.sketch + '/' + r.circle.ent : '';
        canOk = !!(r.circle || r.edge || r.face);
        const height = Number(draft.height) || 0;
        const turns = draft.mode === 'turns' ? draft.turns : height / (Number(draft.pitch) || 1);
        body = (
          <>
            <label className="fd-field">
              <span>Around</span>
              <select
                value={r.edge ? 'edge' : r.face ? 'face' : circleValue}
                onChange={(e) => {
                  const [sketch, ent] = e.target.value.split('/');
                  if (ent) upd({ ref: { circle: { sketch, ent } } });
                }}
              >
                {!canOk && <option value="">Click a circular edge or cylinder</option>}
                {r.edge && <option value="edge">Circular edge of {partName(r.edge.b)}</option>}
                {r.face && <option value="face">Cylinder face of {partName(r.face.b)}</option>}
                {circles.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
              </select>
            </label>
            <Segmented value={draft.mode} options={[['pitch', 'Height + pitch'], ['turns', 'Height + turns']]} onChange={(mode) => upd({ mode })} />
            {r.face && <label className="fd-check"><input type="checkbox" checked={!!draft.fitHeight} onChange={(e) => upd({ fitHeight: e.target.checked })} /> Full length of the face</label>}
            {!(r.face && draft.fitHeight) && <LengthField label="Height" min={0} {...num('height')} />}
            {draft.mode === 'pitch' ? (
              <LengthField label="Pitch" min={0} {...num('pitch')} />
            ) : (
              <NumberField label="Turns" unit="" min={0} {...num('turns')} />
            )}
            <NumberField label="Start angle" unit="deg" {...num('startAngle')} />
            <label className="fd-check"><input type="checkbox" checked={!!draft.flip} onChange={(e) => upd({ flip: e.target.checked })} /> Opposite direction</label>
            <label className="fd-check"><input type="checkbox" checked={!!draft.leftHand} onChange={(e) => upd({ leftHand: e.target.checked })} /> Left-handed (counter-clockwise)</label>
            {!(r.face && draft.fitHeight) && isFinite(turns) && <div className="fd-note">{+turns.toFixed(2)} turns. Use it as a Sweep path for springs and threads.</div>}
            {r.face && draft.fitHeight && <div className="fd-note">Use it as a Sweep path for springs and threads.</div>}
          </>
        );
        break;
      }
      case 'plane':
        body = (
          <>
            <label className="fd-field">
              <span>Offset from</span>
              <select value={draft.base} onChange={(e) => upd({ base: e.target.value as PlaneId })}>
                {(['XY', 'XZ', 'YZ'] as PlaneId[]).map((p) => <option key={p} value={p}>{PLANE_LABEL[p]}</option>)}
              </select>
            </label>
            <LengthField label="Distance" {...num('offset')} />
          </>
        );
        break;
    }
    dialog = (
      <DialogFrame
        icon={draft.type}
        name={draft.name}
        onName={(name) => setDraft((d) => ({ ...d, name }))}
        okLabel={draft.type === 'sketch' ? 'Finish sketch' : undefined}
        canOk={canOk}
        onOk={accept}
        onCancel={cancel}
        busy={building && !PICKS_GEOMETRY.has(draft.type)}
        error={status && !status.ok ? inUnits(status.error) : undefined}
        fixes={status && !status.ok ? quickFixes(draft, status.cause, upd) : undefined}
      >
        {body}
      </DialogFrame>
    );
  }

  // ---------- right-click menus (Onshape style) ----------
  const ctx = useContextMenu();
  const [renaming, setRenaming] = useState<string | null>(null);
  const allPartIds = (result?.bodies ?? []).map((b) => b.id);
  const hiddenSet = new Set(ps.hiddenParts ?? []);
  const setHiddenList = (hidden: string[]) => commit((p) => ({ ...p, hiddenParts: hidden.length ? hidden : undefined }));
  const viewItems = (): MenuItem[] => [
    { label: 'Zoom to fit', icon: icons.fit, hint: keyFor('view.fit'), onSelect: () => viewer.fit() },
    { label: 'Isometric', icon: icons.home, hint: keyFor('view.iso'), onSelect: () => viewer.setView('iso') },
  ];
  /** Part commands, shared by the view and the Parts list. ids = the parts acted on. */
  const partItems = (ids: string[]): MenuItem[] => {
    const others = allPartIds.filter((id) => !ids.includes(id));
    const allHidden = ids.every((id) => hiddenSet.has(id));
    return [
      allHidden
        ? { label: 'Show', icon: icons.eye, onSelect: () => setPartsHidden(ids, false) }
        : { label: 'Hide', icon: icons.eyeOff, onSelect: () => setPartsHidden(ids, true) },
      others.length > 0 && { label: 'Hide other parts', icon: icons.hideOther, onSelect: () => setHiddenList([...new Set([...(ps.hiddenParts ?? []).filter((id) => !ids.includes(id)), ...others])]) },
      others.length > 0 && { label: 'Isolate', icon: icons.isolate, onSelect: () => { setHiddenList(others); setSelParts(ids); } },
      hiddenSet.size > 0 && { label: 'Show all parts', icon: icons.eye, onSelect: () => setPartsHidden('all', false) },
      'sep',
      ids.length > 1 && { label: 'Boolean (union)', icon: icons.boolean, onSelect: () => start('boolean', { parts: ids }) },
      { label: 'Split…', icon: icons.split, onSelect: () => start('split', { parts: ids, plane: undefined }) },
      'sep',
      { label: 'Zoom to selection', icon: icons.zoomSel, onSelect: () => viewer.fitTo(ids) },
      { label: ids.length > 1 ? `Export ${ids.length} parts as STEP` : 'Export as STEP', icon: icons.download, disabled: exporting, onSelect: () => exportStep(ids) },
    ];
  };
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  /** Plane (default or Plane feature) commands. */
  const planeItems = (t: { plane: PlaneId; planeRef?: string }): MenuItem[] => {
    const pf = t.planeRef ? ps.features.find((f) => f.id === t.planeRef) : undefined;
    const fr = pf?.type === 'plane' ? planeFrame(pf.base, pf.offset) : planeFrame(t.plane);
    const name = PLANE_LABEL[t.plane] as PlaneName;
    return [
      { label: 'New sketch', icon: icons.sketch, hint: keyFor('tool.sketch'), onSelect: () => start('sketch', { plane: t }) },
      !t.planeRef && { label: 'Offset plane', icon: icons.plane, onSelect: () => start('plane', { plane: t }) },
      { label: 'View normal to', icon: icons.viewNormal, onSelect: () => viewer.animateTo(frameViewDir(fr), false) },
      'sep',
      pf && { label: 'Edit plane', icon: icons.edit, onSelect: () => edit(pf.id) },
      !t.planeRef && { label: planeVisible[name] ? 'Hide plane' : 'Show plane', icon: planeVisible[name] ? icons.eyeOff : icons.eye, onSelect: () => setPlaneVisible((v) => ({ ...v, [name]: !v[name] })) },
    ];
  };
  const sketchMenu = (e: PointerEvent) => {
    const s = sketcher.current;
    if (!s) return;
    const sel = s.contextPick(e);
    const n = sel.ents + sel.pts;
    const CON: Record<string, [string, keyof typeof icons]> = {
      coincident: ['Coincident', 'coincident'],
      equal: ['Equal', 'equal'],
      h: ['Horizontal', 'horizontal'],
      v: ['Vertical', 'vertical'],
      midpoint: ['Midpoint', 'midpoint'],
      tangent: ['Tangent', 'tangent'],
      concentric: ['Concentric', 'concentric'],
      parallel: ['Parallel', 'parallel'],
      perpendicular: ['Perpendicular', 'perpendicular'],
      fix: [sel.fixed ? 'Let go (unfix)' : 'Fix', 'fix'],
    };
    const fr = skFrameRef.current;
    const tool = (t: SketchTool, label: string, icon: keyof typeof icons): MenuItem => ({ label, icon: icons[icon], hint: keyFor('tool.' + (icon === 'dimension' ? 'dim' : icon)), checked: sketchUi.tool === t, onSelect: () => s.setTool(t) });
    ctx.open(
      e,
      n > 0
        ? [
            ...sel.constraints.map((k): MenuItem => ({ label: CON[k][0], icon: icons[CON[k][1]], hint: keyFor('tool.' + (k === 'fix' ? 'fixSketch' : CON[k][1])), onSelect: () => s.constrain(k) })),
            'sep',
            sel.ents > 0 && { label: s.selectionIsConstruction ? 'Make regular geometry' : 'Make construction', icon: icons.construction, hint: keyFor('tool.construction'), onSelect: () => s.toggleConstruction() },
            sel.ents > 0 && { label: 'Dimension', icon: icons.dimension, hint: keyFor('tool.dim'), onSelect: () => s.setTool('dim') },
            sel.ents > 0 && { label: 'Offset…', icon: icons.offset, hint: keyFor('tool.offset'), onSelect: () => s.offsetSelected(e) },
            sel.ents > 0 && { label: 'Linear pattern…', icon: icons.linearPattern, onSelect: () => s.patternSelected(e) },
            sel.lines && { label: 'Slot…', icon: icons.slot, onSelect: () => { if (s.tool !== 'select') s.setTool('select'); s.slot(e); } },
            sel.ents > 0 && { label: 'Mirror', icon: icons.mirror, onSelect: () => s.setTool('mirror') },
            'sep',
            { label: 'Clear selection', icon: icons.select, hint: 'Esc', onSelect: () => s.clearSelection() },
            sel.ents > 0 && { label: 'Delete', icon: icons.trash, hint: 'Del', danger: true, onSelect: () => s.deleteSelected() },
          ]
        : [
            { label: 'Select', icon: icons.select, hint: 'Esc', checked: sketchUi.tool === 'select', onSelect: () => s.setTool('select') },
            tool('line', 'Line', 'line'),
            tool('rect', 'Rectangle', 'rect'),
            tool('circle', 'Circle', 'circle'),
            tool('arc', '3-point arc', 'arc'),
            tool('dim', 'Dimension', 'dimension'),
            { label: sketchUi.construction ? 'Construction mode off' : 'Construction mode', icon: icons.construction, hint: keyFor('tool.construction'), checked: sketchUi.construction, onSelect: () => s.toggleConstruction() },
            'sep',
            fr && { label: 'View normal to sketch', icon: icons.viewNormal, onSelect: () => viewer.animateTo(frameViewDir(fr), false) },
            { label: showCons ? 'Hide constraints' : 'Show constraints', icon: showCons ? icons.eyeOff : icons.eye, onSelect: () => setShowCons(!showCons) },
            { label: 'Zoom to fit', icon: icons.fit, hint: keyFor('view.fit'), onSelect: () => viewer.fit() },
            'sep',
            { label: 'Finish sketch', icon: icons.finish, hint: 'Enter', onSelect: accept },
          ],
      n > 0 ? `${n} selected` : 'Sketch',
    );
  };
  const viewportMenu = (e: PointerEvent) => {
    const ed = editingRef.current;
    if (ed && ed.draft.type === 'sketch' && !ed.pickPlane) return sketchMenu(e);
    if (ed) {
      return ctx.open(e, [
        !ed.pickPlane && { label: 'OK', icon: icons.check, hint: 'Enter', onSelect: accept },
        { label: 'Cancel', icon: icons.cancel, hint: 'Esc', onSelect: cancel },
        'sep',
        ...viewItems(),
      ], ed.draft.name);
    }
    const pk = pickers.current;
    if (!pk) return;
    const plane = pk.pickAnyPlane(e);
    if (plane) {
      setSelPlane(plane);
      setSelParts([]);
      const pf = plane.planeRef ? ps.features.find((f) => f.id === plane.planeRef) : undefined;
      return ctx.open(e, planeItems(plane), pf?.name ?? `${PLANE_LABEL[plane.plane]} plane`);
    }
    const edge = pk.pickEdge(e);
    const face = edge ? null : pk.pickFace(e);
    const partId = (edge?.userData.bodyId as string | undefined) ?? face?.b ?? viewer.hitBody(e)?.bodyId;
    if (!partId) {
      return ctx.open(e, [
        hiddenSet.size > 0 && { label: 'Show all parts', icon: icons.eye, onSelect: () => setPartsHidden('all', false) },
        Object.values(planeVisible).some((v) => !v) && { label: 'Show all planes', icon: icons.plane, onSelect: () => setPlaneVisible({ Top: true, Front: true, Right: true }) },
        'sep',
        { label: 'New sketch', icon: icons.sketch, hint: keyFor('tool.sketch'), onSelect: () => start('sketch') },
        { label: 'Import STEP…', icon: icons.import, onSelect: () => stepInput.current?.click() },
        'sep',
        ...viewItems(),
        (selParts.length > 0 || selPlane) && 'sep',
        (selParts.length > 0 || selPlane) && { label: 'Clear selection', icon: icons.select, onSelect: () => { setSelParts([]); setSelPlane(null); } },
      ]);
    }
    const ids = selParts.includes(partId) ? selParts : [partId];
    setSelParts(ids);
    const part = objects.find((o) => o.id === partId)?.part;
    if (edge) {
      setSelPlane(null);
      const ref: EdgeRef = { b: partId, e: edge.userData.edgeIndex as number };
      const smooth = !!part?.edgeSmooth?.[ref.e];
      const circle = part?.edgeKinds?.[ref.e] === 'CIRCLE';
      return ctx.open(e, [
        { label: 'Fillet', icon: icons.fillet, hint: keyFor('tool.fillet'), disabled: smooth, onSelect: () => start('fillet', { edges: [ref] }) },
        { label: 'Chamfer', icon: icons.chamfer, disabled: smooth, onSelect: () => start('chamfer', { edges: [ref] }) },
        circle && { label: 'Helix', icon: icons.helix, onSelect: () => start('helix', { helix: { edge: ref } }) },
        'sep',
        ...partItems(ids),
      ], `Edge of ${part?.name ?? 'part'}${smooth ? ' (smooth)' : ''}`);
    }
    if (face) {
      const kind = part?.faceKinds?.[face.f];
      const planar = isPlanarFace(part, face.f);
      const fr = planar ? faceFrameOf(part, face.f) : null;
      setSelPlane(planar ? { face } : null);
      return ctx.open(e, [
        planar && { label: 'New sketch', icon: icons.sketch, hint: keyFor('tool.sketch'), onSelect: () => start('sketch', { plane: { face } }) },
        fr && { label: 'View normal to', icon: icons.viewNormal, onSelect: () => viewer.animateTo(frameViewDir(fr), false) },
        'sep',
        !!kind && MOVABLE.includes(kind) && { label: 'Move face', icon: icons.moveFace, onSelect: () => start('moveFace', { faces: [face] }) },
        { label: 'Shell (remove this face)', icon: icons.shell, onSelect: () => start('shell', { faces: [face] }) },
        (!kind || ['PLANE', 'CYLINDRE', 'CONE'].includes(kind)) && { label: 'Draft', icon: icons.draft, onSelect: () => start('draft', { faces: [face] }) },
        kind === 'CYLINDRE' && { label: 'Helix', icon: icons.helix, onSelect: () => start('helix', { helix: { face } }) },
        'sep',
        ...partItems(ids),
      ], `${planar ? 'Flat face' : kind === 'CYLINDRE' ? 'Round face' : 'Face'} of ${part?.name ?? 'part'}`);
    }
    setSelPlane(null);
    ctx.open(e, partItems(ids), ids.length > 1 ? plural(ids.length, 'part') : part?.name);
  };
  const viewportMenuRef = useRef(viewportMenu);
  viewportMenuRef.current = viewportMenu;
  useEffect(() => {
    viewer.onContextMenu = (e) => viewportMenuRef.current(e);
    return () => {
      viewer.onContextMenu = null;
    };
  }, [viewer]);

  /** Feature list rows. */
  const featureMenu = (e: { clientX: number; clientY: number }, fid: string) => {
    if (editingRef.current) return;
    const i = ps.features.findIndex((f) => f.id === fid);
    const f = ps.features[i];
    if (!f) return;
    const used = f.type === 'sketch' && sketchUsed(ps.features, f.id);
    const fr = f.type === 'sketch' ? sketchFrameOf(f, ps.features, result, result?.bodies) : f.type === 'plane' ? planeFrame(f.base, f.offset) : null;
    const rolledBack = i >= end;
    ctx.open(e, [
      { label: 'Edit', icon: icons.edit, onSelect: () => edit(fid) },
      { label: 'Rename', icon: icons.rename, onSelect: () => setRenaming(fid) },
      'sep',
      f.type === 'plane' && !f.suppressed && !rolledBack && { label: 'New sketch on plane', icon: icons.sketch, onSelect: () => start('sketch', { plane: { plane: f.base, planeRef: f.id } }) },
      used && { label: f.type === 'sketch' && f.show ? 'Hide sketch' : 'Show sketch', icon: f.type === 'sketch' && f.show ? icons.eyeOff : icons.eye, onSelect: () => commit((p) => ({ ...p, features: p.features.map((x) => (x.id === fid && x.type === 'sketch' ? { ...x, show: !x.show } : x)) })) },
      fr && { label: 'View normal to', icon: icons.viewNormal, onSelect: () => viewer.animateTo(frameViewDir(fr), false) },
      { label: f.suppressed ? 'Unsuppress' : 'Suppress', icon: icons.suppress, onSelect: () => commit((p) => ({ ...p, features: p.features.map((x) => (x.id === fid ? { ...x, suppressed: !x.suppressed } : x)) })) },
      'sep',
      { label: 'Roll to here', icon: icons.rollback, disabled: i + 1 === end, onSelect: () => commit((p) => ({ ...p, rollback: i + 1 >= p.features.length ? null : i + 1 })) },
      { label: 'Roll to before', icon: icons.rollback, disabled: i === end, onSelect: () => commit((p) => ({ ...p, rollback: i })) },
      end < ps.features.length && { label: 'Roll to end', icon: icons.rollback, onSelect: () => commit((p) => ({ ...p, rollback: null })) },
      'sep',
      { label: 'Delete', icon: icons.trash, danger: true, onSelect: () => deleteFeature(fid) },
    ], f.name);
  };
  const deleteFeature = (fid: string) =>
    commit((p) => {
      const idx = p.features.findIndex((f) => f.id === fid);
      const rollback = p.rollback != null && idx < p.rollback ? p.rollback - 1 : p.rollback;
      return { ...p, features: p.features.filter((f) => f.id !== fid), rollback };
    });
  const partListMenu = (e: { clientX: number; clientY: number }, id: string) => {
    if (editingRef.current) return;
    const ids = selParts.includes(id) ? selParts : [id];
    setSelParts(ids);
    ctx.open(e, partItems(ids), ids.length > 1 ? plural(ids.length, 'part') : partName(id));
  };
  const planeListMenu = (e: { clientX: number; clientY: number }, pl: PlaneName) => {
    if (editingRef.current) return;
    ctx.open(e, planeItems({ plane: PLANE_OF_NAME[pl] }), `${pl} plane`);
  };

  // ---------- feature list ----------
  const panel = panelEl
    ? createPortal(
        <>
          <FeatureList
            ps={ps}
            status={editing ? {} : (result?.status ?? {})}
            editingId={editing?.draft.id ?? null}
            parts={(result?.bodies ?? []).map((b) => ({ id: b.id, name: b.name }))}
            selectedParts={selParts}
            hiddenParts={ps.hiddenParts ?? []}
            onSetPartsHidden={setPartsHidden}
            planeVisible={planeVisible}
            onTogglePlane={(p) => setPlaneVisible((v) => ({ ...v, [p]: !v[p] }))}
            onHoverPlane={(p) => viewer.highlightPlane(p)}
            onSelectPart={(id, additive) =>
              setSelParts((s) => (additive ? (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]) : s.length === 1 && s[0] === id ? [] : [id]))
            }
            onExportStep={exporting ? null : exportStep}
            onEdit={edit}
            onToggleSuppress={(fid) =>
              commit((p) => ({ ...p, features: p.features.map((f) => (f.id === fid ? { ...f, suppressed: !f.suppressed } : f)) }))
            }
            onToggleShow={(fid) =>
              commit((p) => ({ ...p, features: p.features.map((f) => (f.id === fid && f.type === 'sketch' ? { ...f, show: !f.show } : f)) }))
            }
            onDelete={deleteFeature}
            onFeatureMenu={featureMenu}
            onPartMenu={partListMenu}
            onPlaneMenu={planeListMenu}
            renamingId={renaming}
            onRename={(fid, name) => {
              setRenaming(null);
              if (name) commit((p) => ({ ...p, features: p.features.map((f) => (f.id === fid ? { ...f, name } : f)) }));
            }}
            onRollback={(i) => commit((p) => ({ ...p, rollback: i >= p.features.length ? null : i }))}
          />
          {dialog}
        </>,
        panelEl,
      )
    : null;

  const viewportEl = viewer.renderer.domElement.parentElement;
  const banner =
    editing?.draft.type === 'sketch' && viewportEl
      ? createPortal(
          <div className={'sk-banner' + (pickingPlane ? ' picking' : '')}>
            {pickingPlane ? (
              <span>Select a plane or flat face to sketch on</span>
            ) : (
              <>
                <span className="dot" />
                <span>
                  Sketching <b>{editing.draft.name}</b> on {sketchPlaneLabel(editing.draft, build.features, partName)}
                </span>
                {skStatus && (
                  <span
                    className={'sk-status' + (skStatus.conflicts ? ' bad' : skStatus.dof === 0 ? ' ok' : '')}
                    title={skStatus.conflicts ? 'The red constraints and dimensions cannot all hold: delete one, or undo' : 'Blue geometry can still move; black is fully defined'}
                  >
                    {skStatus.conflicts ? `Over defined: ${skStatus.conflicts} in conflict` : skStatus.dof === 0 ? 'Fully defined' : `Under defined (${skStatus.dof} free)`}
                    {skStatus.fix && (
                      <button className="fix" onClick={(e) => { sketcher.current?.removeItem(skStatus.fix!.id); e.currentTarget.blur(); }}>
                        Delete {skStatus.fix.label}
                      </button>
                    )}
                    {skStatus.selected > 0 && <span className="sel">{skStatus.selected} selected</span>}
                  </span>
                )}
                <label className="sk-fade" title="Show or hide constraint icons">
                  <input type="checkbox" checked={showCons} onChange={(e) => { setShowCons(e.target.checked); e.target.blur(); }} /> Constraints
                </label>
                <label className="sk-fade" title="Fade the parts behind the sketch">
                  <input type="checkbox" checked={fade} onChange={(e) => { setFade(e.target.checked); e.target.blur(); }} /> Dim parts
                </label>
              </>
            )}
          </div>,
          viewportEl,
        )
      : null;

  return (
    <>
      <Toolbar groups={isSketching ? sketchTools : modelTools} target={toolbarEl} compact={isSketching} />
      {panel}
      {banner}
      {handle && (
        <DragHandle
          key={editing!.draft.id + handle.field}
          viewer={viewer}
          handle={handle}
          formula={handleFormula}
          onDrag={(v) => setDraft((d) => ({ ...d, ...handle.patch(v) }) as Feature)}
          onDragging={setDragging}
          onType={() => {
            const row = [...(panelEl?.querySelectorAll('.feature-dialog .fd-field') ?? [])].find((x) => x.firstElementChild?.textContent === handle.label);
            row?.querySelector('input')?.select();
          }}
          onLocked={() => onToast?.(`${handle.label} follows ${handleFormula}. Change the variable, or type a value in the dialog`)}
        />
      )}
      <ContextMenu menu={ctx.menu} onClose={ctx.close} />
      <input
        ref={stepInput}
        type="file"
        accept=".step,.stp"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files?.length) importFiles(e.target.files);
          e.target.value = '';
        }}
      />
    </>
  );
}
