import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import * as THREE from 'three';
import { kernel } from '../kernel/client';
import type { MeshPart, RebuildResult } from '../kernel/types';
import {
  endIndex,
  nextName,
  uid,
  type BodyOp,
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
import { DialogFrame, NumberField, Segmented, Toolbar, type ToolDef } from '../ui/Toolbar';
import { Sketcher, entityLine, SKETCH_COLORS, type SketchStatus, type SketchTool } from './sketcher';
import { FeatureList } from './FeatureList';
import { applyProjections } from './linked';
import { PLANE_LABEL, frameKey, frameMatrix, frameViewDir, isPlanarFace, planeMatrix, sketchFrameOf, sketchPlaneLabel } from './geometry';

export const FEATURE_LABEL: Record<FeatureType, string> = {
  sketch: 'Sketch',
  extrude: 'Extrude',
  revolve: 'Revolve',
  fillet: 'Fillet',
  chamfer: 'Chamfer',
  shell: 'Shell',
  boolean: 'Boolean',
  plane: 'Plane',
};

/** Features whose references are picked on the model as it was before them. */
const PICKS_GEOMETRY = new Set<FeatureType>(['fillet', 'chamfer', 'shell', 'boolean']);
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
}

export function PartStudioEditor({ ps, viewer, toolbarEl, panelEl, commit, sync, onHint }: Props) {
  const [editing, setEditing] = useState<Editing | null>(null);
  const [result, setResult] = useState<RebuildResult | null>(null);
  const [building, setBuilding] = useState(true);
  const [selParts, setSelParts] = useState<string[]>([]);
  const [selPlane, setSelPlane] = useState<PlaneSel | null>(null);
  const [hoverPick, setHoverPick] = useState<PlaneSel | null>(null);
  const [fade, setFade] = useState(false);
  const [showCons, setShowCons] = useState(true);
  const [skStatus, setSkStatus] = useState<SketchStatus | null>(null);
  const [sketchUi, setSketchUi] = useState<{ tool: SketchTool; construction: boolean; conKind?: string | null }>({ tool: 'line', construction: false });
  const [boolField, setBoolField] = useState<'targets' | 'tools'>('targets');
  const [planeVisible, setPlaneVisible] = useState<Record<PlaneName, boolean>>({ Top: true, Front: true, Right: true });
  const sketcher = useRef<Sketcher | null>(null);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const end = endIndex(ps);

  // ---------- what to build ----------
  const build = useMemo(() => {
    if (!editing) return { features: ps.features, upTo: end };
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
    return { features, upTo };
  }, [ps.features, end, editing]);

  useEffect(() => {
    let live = true;
    setBuilding(true);
    const t = setTimeout(() => {
      kernel.rebuild(ps.id + ':edit', build.features, build.upTo).then(
        (r) => {
          if (!live || !r) return;
          setResult(r);
          setBuilding(false);
        },
        () => live && setBuilding(false),
      );
    }, 40);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [ps.id, build]);

  // converted (U) edges follow model changes: write re-projected geometry back into their sketches
  useEffect(() => {
    if (!result || editing) return;
    const next = applyProjections(ps.features, result.status);
    if (next) sync((p) => (p.features === ps.features ? { ...p, features: next } : p));
  }, [result, editing, ps.features, sync]);

  // ---------- bodies in the viewport ----------
  const objects = useMemo(
    () => (result?.bodies ?? []).map((b) => ({ id: b.id, part: b, object: buildPartObject(b, { pickableEdges: true }) })),
    [result],
  );
  const firstFit = useRef(false);
  useEffect(() => {
    viewer.setBodies(objects);
    if (!firstFit.current && result) {
      firstFit.current = true;
      viewer.setView('iso');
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

  useEffect(() => {
    const p = hoverPick?.plane && !hoverPick.planeRef && !hoverPick.face ? hoverPick : selPlane?.plane && !selPlane.planeRef && !selPlane.face ? selPlane : null;
    viewer.highlightPlane(p ? (PLANE_LABEL[p.plane!] as PlaneName) : null);
    return () => viewer.highlightPlane(null);
  }, [viewer, selPlane, hoverPick]);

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
    } else {
      viewer.setTints(new Map());
      viewer.setSelection(editing ? [] : selParts);
    }
  }, [viewer, editing, selParts, objects]);

  // picked edges (fillet / chamfer) in the selection colour
  const pickedEdges = editing && (editing.draft.type === 'fillet' || editing.draft.type === 'chamfer') ? editing.draft.edges : null;
  useEffect(() => {
    const set = new Set((pickedEdges ?? []).map((r) => r.b + ':' + r.e));
    for (const o of objects)
      o.object.traverse((c) => {
        if (c.userData.edgeIndex === undefined) return;
        ((c as THREE.LineSegments).material as THREE.LineBasicMaterial).color.setHex(set.has(o.id + ':' + c.userData.edgeIndex) ? COLORS.select : COLORS.edge);
      });
  }, [objects, pickedEdges]);

  // picked faces (shell) as an overlay
  const pickedFaces = editing?.draft.type === 'shell' ? editing.draft.faces : null;
  useEffect(() => {
    if (!pickedFaces?.length) return;
    const g = new THREE.Group();
    const mat = new THREE.MeshBasicMaterial({ color: COLORS.select, transparent: true, opacity: 0.55, side: THREE.DoubleSide, depthTest: false });
    for (const r of pickedFaces) {
      const part = objects.find((o) => o.id === r.b)?.part;
      const geo = part && faceGeometry(part, r.f);
      if (geo) g.add(new THREE.Mesh(geo, mat));
    }
    viewer.overlay.add(g);
    return () => {
      viewer.overlay.remove(g);
      g.traverse((c) => (c as THREE.Mesh).geometry?.dispose());
      mat.dispose();
    };
  }, [viewer, objects, pickedFaces]);

  // ---------- sketches and datum planes drawn in the viewport ----------
  useEffect(() => {
    const g = new THREE.Group();
    const feats = build.features;
    const visibleEnd = editing ? Math.max(build.upTo, editing.index + 1) : build.upTo;
    feats.forEach((f, i) => {
      if (i >= visibleEnd || f.suppressed) return;
      if (f.type === 'plane') {
        const m = planeMatrix(f.base, f.offset);
        const sel = selPlane?.planeRef === f.id || (editing?.draft.type === 'plane' && editing.draft.id === f.id);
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
        const used = feats.some((o) => (o.type === 'extrude' || o.type === 'revolve') && o.sketch === f.id);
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
    (type: FeatureType) => {
      if (editingRef.current) return;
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
          pickPlane = !selPlane;
          draft = { ...base, type, plane: selPlane?.plane ?? 'XY', offset: 0, planeRef: selPlane?.planeRef, face: selPlane?.face, ents: [], cons: [] };
          break;
        case 'extrude':
          draft = { ...base, type, sketch: lastSketch, depth: 20, op, flip: false, symmetric: false };
          break;
        case 'revolve':
          draft = { ...base, type, sketch: lastSketch, axis: 'y', angle: 360, op };
          break;
        case 'fillet':
          draft = { ...base, type, radius: 2, edges: [] };
          break;
        case 'chamfer':
          draft = { ...base, type, radius: 1, edges: [] };
          break;
        case 'shell':
          draft = { ...base, type, thickness: 2, faces: [] };
          break;
        case 'boolean':
          draft = { ...base, type, op: 'union', targets: selParts.slice(0, 1), tools: selParts.slice(1) };
          setBoolField(selParts.length ? 'tools' : 'targets');
          break;
        case 'plane':
          draft = { ...base, type, base: selPlane?.plane && !selPlane.planeRef ? selPlane.plane : 'XY', offset: 20 };
          break;
      }
      setSelParts([]);
      setSelPlane(null);
      setEditing({ draft, isNew: true, index, pickPlane });
    },
    [end, ps.features, hasBody, selPlane, selParts],
  );

  const edit = (id: string) => {
    if (editingRef.current) return;
    const index = ps.features.findIndex((f) => f.id === id);
    if (index < 0) return;
    setEditing({ draft: structuredClone(ps.features[index]), isNew: false, index });
  };

  const setDraft = (fn: (d: Feature) => Feature) => setEditing((e) => (e ? { ...e, draft: fn(e.draft) } : e));

  const accept = useCallback(() => {
    const ed = editingRef.current;
    if (!ed) return;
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
  const cancel = useCallback(() => setEditing(null), []);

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
    });
    s.setShowConstraints(showConsRef.current);
    sketcher.current = s;
    if (import.meta.env.DEV) (window as unknown as { __sketcher?: Sketcher }).__sketcher = s; // for browser tests
    return () => {
      s.dispose();
      sketcher.current = null;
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
  useEffect(() => {
    if (draftType === 'sketch' && !pickingPlane) return;
    let hoverEdge: THREE.LineSegments | null = null;
    const edgeObjects = () => {
      const out: THREE.Object3D[] = [];
      for (const o of objects) o.object.traverse((c) => c.userData.edgeIndex !== undefined && out.push(c));
      return out;
    };
    const pickEdge = (e: PointerEvent) => {
      const ray = viewer.ray(e);
      const before = ray.params.Line.threshold;
      ray.params.Line.threshold = viewer.pixelSize() * 6;
      const hit = ray.intersectObjects(edgeObjects(), false)[0];
      ray.params.Line.threshold = before;
      return (hit?.object as THREE.LineSegments) ?? null;
    };
    const paintHover = (l: THREE.LineSegments | null) => {
      if (hoverEdge === l) return;
      const set = new Set(((editingRef.current?.draft as { edges?: { b: string; e: number }[] }).edges ?? []).map((r) => r.b + ':' + r.e));
      if (hoverEdge) {
        const k = hoverEdge.userData.bodyId + ':' + hoverEdge.userData.edgeIndex;
        (hoverEdge.material as THREE.LineBasicMaterial).color.setHex(set.has(k) ? COLORS.select : COLORS.edge);
      }
      hoverEdge = l;
      if (l) (l.material as THREE.LineBasicMaterial).color.setHex(COLORS.hover);
    };
    const pickFace = (e: PointerEvent) => {
      const hit = viewer.hitBody(e);
      if (!hit) return null;
      const part = hit.object.userData.part as MeshPart;
      const f = faceOfTriangle(part, hit.faceIndex);
      return f < 0 ? null : { b: hit.bodyId, f };
    };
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
        else if (draftType === 'boolean') viewer.setCursor(viewer.hitBody(e) ? 'pointer' : '');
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
        if (draftType === 'shell') {
          const ref = pickFace(e);
          if (!ref) return true;
          setDraft((d) => {
            const f = d as Extract<Feature, { type: 'shell' }>;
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
      if (!e.shiftKey) return;
      const map: Record<string, FeatureType> = { S: 'sketch', E: 'extrude', W: 'revolve', F: 'fillet' };
      const type = map[e.key.toUpperCase()];
      if (type) { e.preventDefault(); startRef.current(type); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [accept, cancel]);

  // ---------- toolbars ----------
  const draft = editing?.draft;
  const modelTools: ToolDef[][] = ([
    [{ id: 'sketch', label: 'Sketch', icon: 'sketch', shortcut: 'Shift+S', onClick: () => start('sketch') }],
    [
      { id: 'extrude', label: 'Extrude', icon: 'extrude', shortcut: 'Shift+E', onClick: () => start('extrude') },
      { id: 'revolve', label: 'Revolve', icon: 'revolve', shortcut: 'Shift+W', onClick: () => start('revolve') },
      { id: 'sweep', label: 'Sweep', icon: 'sweep', soon: true },
    ],
    [
      { id: 'fillet', label: 'Fillet', icon: 'fillet', shortcut: 'Shift+F', onClick: () => start('fillet') },
      { id: 'chamfer', label: 'Chamfer', icon: 'chamfer', onClick: () => start('chamfer') },
      { id: 'draft', label: 'Draft', icon: 'draft', soon: true },
      { id: 'shell', label: 'Shell', icon: 'shell', onClick: () => start('shell') },
    ],
    [
      { id: 'boolean', label: 'Boolean', icon: 'boolean', onClick: () => start('boolean') },
      { id: 'split', label: 'Split', icon: 'split', soon: true },
    ],
    [
      { id: 'plane', label: 'Plane', icon: 'plane', onClick: () => start('plane') },
      { id: 'helix', label: 'Helix', icon: 'helix', soon: true },
    ],
  ] as ToolDef[][]).map((g) => g.map((t) => ({ ...t, active: draft?.type === t.id, disabled: !!editing && !t.soon })));

  const sk = sketcher.current;
  const setTool = (t: SketchTool) => sk?.setTool(t);
  const sketchTools: ToolDef[][] = [
    [
      { id: 'select', label: 'Select', icon: 'select', shortcut: 'S', active: sketchUi.tool === 'select', onClick: () => setTool('select') },
    ],
    [
      { id: 'line', label: 'Line', icon: 'line', shortcut: 'L', active: sketchUi.tool === 'line', onClick: () => setTool('line') },
      { id: 'midLine', label: 'Midpoint line', icon: 'midLine', active: sketchUi.tool === 'midline', onClick: () => setTool('midline') },
      { id: 'rect', label: 'Rectangle', icon: 'rect', shortcut: 'G', active: sketchUi.tool === 'rect', onClick: () => setTool('rect') },
      { id: 'circle', label: 'Circle', icon: 'circle', shortcut: 'C', active: sketchUi.tool === 'circle', onClick: () => setTool('circle') },
      { id: 'arc', label: '3-point arc', icon: 'arc', shortcut: 'A', active: sketchUi.tool === 'arc', onClick: () => setTool('arc') },
      { id: 'tarc', label: 'Tangent arc', icon: 'tangentArc', active: sketchUi.tool === 'tarc', onClick: () => setTool('tarc') },
      { id: 'spline', label: 'Spline', icon: 'spline', active: sketchUi.tool === 'spline', onClick: () => setTool('spline') },
      { id: 'polygon', label: 'Inscribed polygon', icon: 'polygon', active: sketchUi.tool === 'polygon', onClick: () => setTool('polygon') },
    ],
    [
      { id: 'construction', label: 'Construction', icon: 'construction', shortcut: 'Q', active: sketchUi.construction, onClick: () => sk?.toggleConstruction() },
      { id: 'use', label: 'Use / convert', icon: 'use', shortcut: 'U', active: sketchUi.tool === 'use', onClick: () => setTool('use') },
      { id: 'sketchFillet', label: 'Sketch fillet', icon: 'sketchFillet', active: sketchUi.tool === 'fillet', onClick: () => setTool('fillet') },
      { id: 'trim', label: 'Trim', icon: 'trim', shortcut: 'M', active: sketchUi.tool === 'trim', onClick: () => setTool('trim') },
      { id: 'offset', label: 'Offset', icon: 'offset', shortcut: 'O', onClick: () => sk?.offsetSelected() },
      { id: 'mirror', label: 'Mirror', icon: 'mirror', active: sketchUi.tool === 'mirror', onClick: () => setTool('mirror') },
      { id: 'linearPattern', label: 'Linear pattern', icon: 'linearPattern', onClick: () => sk?.patternSelected() },
    ],
    [
      { id: 'dim', label: 'Dimension', icon: 'dimension', shortcut: 'D', active: sketchUi.tool === 'dim', onClick: () => setTool('dim') },
    ],
    [
      { id: 'coincident', label: 'Coincident', icon: 'coincident', shortcut: 'I', active: sketchUi.conKind === 'coincident', onClick: () => sk?.constrain('coincident') },
      { id: 'equal', label: 'Equal', icon: 'equal', shortcut: 'E', active: sketchUi.conKind === 'equal', onClick: () => sk?.constrain('equal') },
      { id: 'horizontal', label: 'Horizontal', icon: 'horizontal', shortcut: 'H', active: sketchUi.conKind === 'h', onClick: () => sk?.constrain('h') },
      { id: 'vertical', label: 'Vertical', icon: 'vertical', shortcut: 'V', active: sketchUi.conKind === 'v', onClick: () => sk?.constrain('v') },
      { id: 'midpoint', label: 'Midpoint', icon: 'midpoint', shortcut: 'Shift+M', active: sketchUi.conKind === 'midpoint', onClick: () => sk?.constrain('midpoint') },
      { id: 'tangent', label: 'Tangent', icon: 'tangent', shortcut: 'T', active: sketchUi.conKind === 'tangent', onClick: () => sk?.constrain('tangent') },
    ],
    [{ id: 'finish', label: 'Finish sketch', icon: 'finish', shortcut: 'Enter', primary: true, onClick: accept }],
  ];

  // ---------- dialog ----------
  const status = draft ? result?.status[draft.id] : undefined;
  const sketchesBefore = editing
    ? build.features.slice(0, editing.index).filter((f): f is SketchFeature => f.type === 'sketch')
    : [];
  const partName = (id: string) => objects.find((o) => o.id === id)?.part.name ?? 'Missing part';

  let dialog: React.ReactNode = null;
  if (editing && draft) {
    const upd = (patch: Partial<Feature>) => setDraft((d) => ({ ...d, ...patch }) as Feature);
    let body: React.ReactNode = null;
    let canOk = true;
    switch (draft.type) {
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
            {!pick && !draft.planeRef && !draft.face && <NumberField label="Offset from plane" unit="mm" value={draft.offset} onChange={(v) => upd({ offset: v })} />}
            {!pick && (
              <div className="fd-note">
                {draft.ents.length} {draft.ents.length === 1 ? 'entity' : 'entities'}, {(draft.cons ?? []).length} constraints. Closed loops become regions; construction lines (Q) are ignored.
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
        canOk = !!sketch;
        body = (
          <>
            <Segmented<BodyOp>
              value={draft.op}
              options={[['new', 'New'], ['add', 'Add'], ['remove', 'Remove'], ['intersect', 'Intersect']]}
              onChange={(op) => upd({ op })}
            />
            <label className="fd-field">
              <span>Sketch</span>
              <select value={draft.sketch} onChange={(e) => upd({ sketch: e.target.value })}>
                {!sketch && <option value="">Pick a sketch</option>}
                {sketchesBefore.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </label>
            {draft.type === 'extrude' ? (
              <>
                <NumberField label="Depth" unit="mm" value={draft.depth} onChange={(v) => upd({ depth: v })} />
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
                <NumberField label="Angle" unit="deg" value={draft.angle} onChange={(v) => upd({ angle: v })} />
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
            <NumberField label={draft.type === 'fillet' ? 'Radius' : 'Distance'} unit="mm" min={0} value={draft.radius} onChange={(v) => upd({ radius: v })} />
            {draft.edges.length > 0 && <button className="link-btn" onClick={() => upd({ edges: [] })}>Clear selection</button>}
          </>
        );
        break;
      case 'shell':
        canOk = draft.faces.length > 0;
        body = (
          <>
            <div className="fd-selection">{draft.faces.length ? `${draft.faces.length} face${draft.faces.length > 1 ? 's' : ''} to remove` : 'Click faces to remove'}</div>
            <NumberField label="Thickness" unit="mm" min={0} value={draft.thickness} onChange={(v) => upd({ thickness: v })} />
            <label className="fd-check"><input type="checkbox" checked={!!draft.outward} onChange={(e) => upd({ outward: e.target.checked })} /> Thicken outward</label>
          </>
        );
        break;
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
      case 'plane':
        body = (
          <>
            <label className="fd-field">
              <span>Offset from</span>
              <select value={draft.base} onChange={(e) => upd({ base: e.target.value as PlaneId })}>
                {(['XY', 'XZ', 'YZ'] as PlaneId[]).map((p) => <option key={p} value={p}>{PLANE_LABEL[p]}</option>)}
              </select>
            </label>
            <NumberField label="Distance" unit="mm" value={draft.offset} onChange={(v) => upd({ offset: v })} />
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
        error={status && !status.ok ? status.error : undefined}
      >
        {body}
      </DialogFrame>
    );
  }

  // ---------- feature list ----------
  const panel = panelEl
    ? createPortal(
        <>
          <FeatureList
            ps={ps}
            status={editing ? {} : (result?.status ?? {})}
            editingId={editing?.draft.id ?? null}
            parts={(editing ? [] : (result?.bodies ?? [])).map((b) => ({ id: b.id, name: b.name }))}
            selectedParts={selParts}
            planeVisible={planeVisible}
            onTogglePlane={(p) => setPlaneVisible((v) => ({ ...v, [p]: !v[p] }))}
            onHoverPlane={(p) => viewer.highlightPlane(p)}
            onSelectPart={(id, additive) =>
              setSelParts((s) => (additive ? (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]) : s.length === 1 && s[0] === id ? [] : [id]))
            }
            onEdit={edit}
            onToggleSuppress={(fid) =>
              commit((p) => ({ ...p, features: p.features.map((f) => (f.id === fid ? { ...f, suppressed: !f.suppressed } : f)) }))
            }
            onToggleShow={(fid) =>
              commit((p) => ({ ...p, features: p.features.map((f) => (f.id === fid && f.type === 'sketch' ? { ...f, show: !f.show } : f)) }))
            }
            onDelete={(fid) =>
              commit((p) => {
                const idx = p.features.findIndex((f) => f.id === fid);
                const rollback = p.rollback != null && idx < p.rollback ? p.rollback - 1 : p.rollback;
                return { ...p, features: p.features.filter((f) => f.id !== fid), rollback };
              })
            }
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
                  <span className={'sk-status' + (skStatus.dof === 0 ? ' ok' : '')} title="Blue geometry can still move; black is fully defined">
                    {skStatus.dof === 0 ? 'Fully defined' : `Under defined (${skStatus.dof} free)`}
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
    </>
  );
}
