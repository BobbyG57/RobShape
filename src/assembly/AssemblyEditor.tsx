import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import * as THREE from 'three';
import { icons } from '../components/icons';
import { kernel } from '../kernel/client';
import type { Connector, MeshPart } from '../kernel/types';
import {
  nextName,
  sourceKey,
  uid,
  type Assembly,
  type ConnSig,
  type Exprs,
  type Group,
  type Instance,
  type Mate,
  type MateConnector,
  type MateRef,
  type MateType,
  type RsDocument,
} from '../model/document';
import { storeImport } from '../model/store';
import type { PartInfo } from '../model/useParts';
import type { Viewer } from '../viewer/Viewer';
import { buildPartObject, faceGeometry, faceOfTriangle } from '../viewer/meshObject';
import { DialogFrame, LengthField, NumberField, Segmented, Toolbar, type ToolDef } from '../ui/Toolbar';
import { Filter, Section } from '../ui/ListParts';
import { ContextMenu, useContextMenu, type MenuItem } from '../ui/ContextMenu';
import { connFrame, dofFrame, dofLabel, explicitConnector, MATE_DOF, solve, type ConnLookup, type Solved } from './solver';
import { keyFor } from '../commands/shortcuts';
import { findConnector, frameNow } from './mateRefs';
import { useVarScope } from '../model/units';
import { clampMate, refreshConnector, refreshMate } from '../model/variables';

export const MATE_LABEL: Record<MateType, string> = { fastened: 'Fastened', revolute: 'Revolute', slider: 'Slider', planar: 'Planar' };
const DOF_LIMITS: Partial<Record<MateType, { min: number; max: number; unit: string; label: string }>> = {
  revolute: { min: -180, max: 180, unit: 'deg', label: 'Angle' },
  slider: { min: -100, max: 100, unit: 'mm', label: 'Distance' },
};
/** A mate's free value: a length in the document's units (slider) or an angle in degrees. */
function DofField({ lim, ...p }: { lim: { unit: string }; label: string; value: number; expr?: string; linkable?: boolean; onChange: (v: number, expr?: string) => void }) {
  return lim.unit === 'mm' ? <LengthField {...p} /> : <NumberField unit={lim.unit} {...p} />;
}
const COLOR_A = 0xf0c75e;
const COLOR_B = 0x7fa9ee;
const COLOR_BAD = 0xd64545;
const COLOR_HOVER = 0x9dbdf3;
const COLOR_MC = 0x2b6fdb;
/** Pixels: how close the pointer must be to a connector point for it to win over the face centre. */
const SNAP_PX = 14;

interface Draft {
  m: Mate;
  isNew: boolean;
  active: 'a' | 'b' | null;
}
interface McDraft {
  mc: MateConnector;
  isNew: boolean;
  picking: boolean;
}
/** Parts just inserted that follow the pointer until a click drops them (like Onshape's insert). */
interface Placing {
  ids: string[];
  T0: Map<string, THREE.Matrix4>;
  center: THREE.Vector3;
  plane: THREE.Plane;
}
interface HoverConn {
  inst: string;
  conn: string;
  face: number;
}

interface Props {
  asm: Assembly;
  doc: RsDocument;
  parts: { byKey: Map<string, PartInfo>; groups: { id: string; label: string; kind: 'studio' | 'import'; parts: PartInfo[]; loading: boolean }[] };
  viewer: Viewer;
  toolbarEl: HTMLElement | null;
  panelEl: HTMLElement | null;
  /** Change the document with an undo step. */
  commitDoc: (fn: (d: RsDocument) => RsDocument) => void;
  /** Change the document without an undo step (live dragging); call checkpoint() first. */
  mutateDoc: (fn: (d: RsDocument) => RsDocument) => void;
  checkpoint: () => void;
  onHint: (text: string) => void;
  onToast: (text: string) => void;
  /** Make another tab active (Switch to the part's Part Studio). */
  onOpenTab?: (tabId: string) => void;
}

export function AssemblyEditor(p: Props) {
  const { asm, viewer, parts } = p;
  const asmConnectors = useMemo(() => asm.connectors ?? [], [asm.connectors]);
  const [selected, setSelected] = useState<string[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [mcDraft, setMcDraft] = useState<McDraft | null>(null);
  const [placing, setPlacing] = useState<Placing | null>(null);
  const [inserting, setInserting] = useState(false);
  const [importing, setImporting] = useState<string | null>(null);
  const [hoverConn, setHoverConn] = useState<HoverConn | null>(null);
  const [listHover, setListHover] = useState<string[]>([]);
  const ctx = useContextMenu();
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const mcDraftRef = useRef(mcDraft);
  mcDraftRef.current = mcDraft;
  const placingRef = useRef(placing);
  placingRef.current = placing;
  const fileInput = useRef<HTMLInputElement>(null);
  const busy = !!draft || !!mcDraft;

  const withAsm = useCallback(
    (fn: (a: Assembly) => Assembly) => (d: RsDocument) => ({ ...d, tabs: d.tabs.map((t) => (t.id === asm.id && t.kind === 'assembly' ? fn(t) : t)) }),
    [asm.id],
  );
  const commitAsm = (fn: (a: Assembly) => Assembly) => p.commitDoc(withAsm(fn));
  const mutateAsm = (fn: (a: Assembly) => Assembly) => p.mutateDoc(withAsm(fn));

  // ---------- connectors and solving ----------
  const meshOf = useCallback((inst: Instance) => parts.byKey.get(sourceKey(inst.source))?.mesh ?? null, [parts]);
  const byId = useMemo(() => new Map(asm.instances.map((i) => [i.id, i])), [asm.instances]);
  /** Explicit mate connectors, with the one being edited swapped in. */
  const mcs = useMemo(() => {
    let list = asmConnectors;
    if (mcDraft) list = mcDraft.isNew ? [...list, mcDraft.mc] : list.map((c) => (c.id === mcDraft.mc.id ? mcDraft.mc : c));
    return new Map(list.filter((c) => !c.suppressed).map((c) => [c.id, c]));
  }, [asmConnectors, mcDraft]);
  /** A part's own connector, found again by its signature when the part was edited (mateRefs.ts). */
  const implicitConn = useCallback(
    (instId: string, connId: string, sig?: ConnSig) => {
      const inst = byId.get(instId);
      const mesh = inst && meshOf(inst);
      return mesh ? findConnector(mesh, connId, sig) : undefined;
    },
    [byId, meshOf],
  );
  const conn: ConnLookup = useCallback(
    ({ inst: instId, conn: connId, s }) => {
      if (connId.startsWith('mc:')) {
        const mc = mcs.get(connId.slice(3));
        if (!mc || mc.inst !== instId) return undefined;
        const inst = byId.get(instId);
        const base = mc.frame ? { id: 'frame', name: mc.name, ...frameNow(inst ? meshOf(inst) : null, mc) } : implicitConn(instId, mc.base, mc.s);
        return base ? explicitConnector(mc, base) : undefined;
      }
      return implicitConn(instId, connId, s);
    },
    [mcs, implicitConn, byId, meshOf],
  );
  const mates = useMemo(() => {
    if (!draft || !draft.m.a?.inst || !draft.m.b?.inst) return asm.mates.filter((m) => !draft || draft.isNew || m.id !== draft.m.id);
    return draft.isNew ? [...asm.mates, draft.m] : asm.mates.map((m) => (m.id === draft.m.id ? draft.m : m));
  }, [asm.mates, draft]);
  // Onshape: the first-picked part moves to the second, so anchor on the second part while previewing.
  const prefer = draft?.m.b?.inst ? draft.m.b.inst : null;
  const solved: Solved = useMemo(
    () => solve(asm.instances, mates, asm.groups, conn, { prefer: prefer ? [prefer] : [] }),
    [asm.instances, mates, asm.groups, conn, prefer],
  );
  const solvedRef = useRef(solved);
  solvedRef.current = solved;

  /** Write solved placements back into instance transforms (so they persist and seed the next solve). */
  const bake = (a: Assembly, s: Solved) => ({ ...a, instances: a.instances.map((i) => ({ ...i, T: s.world.get(i.id)?.toArray() ?? i.T })) });

  // ---------- viewport bodies ----------
  const objectKey = asm.instances.map((i) => i.id + '=' + sourceKey(i.source) + '=' + meshKey(meshOf(i))).join('|');
  const objects = useMemo(
    () =>
      asm.instances.flatMap((inst) => {
        const mesh = meshOf(inst);
        if (!mesh) return [];
        const object = buildPartObject(mesh, { color: inst.source.kind === 'import' && !mesh.color ? 0xbfc8d4 : undefined });
        object.matrixAutoUpdate = false;
        object.userData.instanceId = inst.id;
        return [{ id: inst.id, object }];
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [objectKey],
  );
  useEffect(() => {
    for (const o of objects) {
      const W = solved.world.get(o.id);
      if (W) o.object.matrix.copy(W);
      o.object.matrixWorldNeedsUpdate = true;
      o.object.visible = !byId.get(o.id)?.hidden;
    }
  }, [objects, solved, byId]);
  // refit whenever parts arrive without a placement step (first insert, meshes arriving after a reload)
  const shown = useRef(0);
  useEffect(() => {
    viewer.setBodies(objects);
    if (objects.length > shown.current && !placingRef.current) viewer.fit();
    shown.current = objects.length;
  }, [viewer, objects]);
  useEffect(() => () => viewer.setBodies([]), [viewer]);
  useEffect(() => {
    viewer.setPlanesVisible(false);
    return () => viewer.setPlanesVisible(true);
  }, [viewer]);

  // colours: selection, list hover, mate sides, conflicts
  useEffect(() => {
    const tints = new Map<string, number>();
    for (const m of asm.mates) if (solved.status.get(m.id) === 'conflict') { tints.set(m.a.inst, COLOR_BAD); tints.set(m.b.inst, COLOR_BAD); }
    for (const id of listHover) tints.set(id, COLOR_HOVER);
    if (draft?.m.a?.inst) tints.set(draft.m.a.inst, COLOR_A);
    if (draft?.m.b?.inst) tints.set(draft.m.b.inst, COLOR_B);
    viewer.setTints(tints);
    viewer.setSelection(busy ? [] : selected);
  }, [viewer, solved, asm.mates, draft, busy, selected, objects, listHover]);
  useEffect(() => () => viewer.setTints(new Map()), [viewer]);

  useEffect(() => {
    viewer.onPick = (id, additive) => {
      if (draftRef.current || mcDraftRef.current || placingRef.current) return;
      setSelected((sel) => {
        if (!id) return additive ? sel : [];
        if (additive) return sel.includes(id) ? sel.filter((s) => s !== id) : [...sel, id];
        return [id];
      });
    };
    return () => {
      viewer.onPick = () => {};
    };
  }, [viewer]);

  // ---------- connector candidates (Onshape's implicit mate connectors) ----------
  /** Connectors offered while hovering `face` of an instance: that face's points plus the instance's explicit connectors. */
  const candidates = (instId: string, face: number, withExplicit: boolean): Connector[] => {
    const inst = byId.get(instId);
    const mesh = inst && meshOf(inst);
    if (!mesh) return [];
    const perFace = mesh.connectors.some((c) => c.legacy); // meshes made before per-face connectors have no legacy entries
    let implicit: Connector[];
    if (perFace) {
      const live = mesh.connectors.filter((c) => !c.legacy);
      const onFace = face >= 0 ? live.filter((c) => c.face === face) : [];
      implicit = onFace.length ? onFace : live.filter((c) => c.face === undefined || face < 0);
      if (!implicit.length) implicit = live;
    } else implicit = mesh.connectors;
    if (!withExplicit) return implicit;
    const explicit = [...mcs.values()].filter((mc) => mc.inst === instId).flatMap((mc) => conn({ inst: instId, conn: 'mc:' + mc.id }) ?? []);
    return [...explicit, ...implicit];
  };
  const pickConnector = (e: PointerEvent, withExplicit: boolean): HoverConn | null => {
    const hit = viewer.hitBody(e);
    if (!hit) return null;
    const inst = byId.get(hit.bodyId);
    const mesh = inst && meshOf(inst);
    const W = solvedRef.current.world.get(hit.bodyId);
    if (!mesh || !W) return null;
    const face = faceOfTriangle(mesh, hit.faceIndex);
    const list = candidates(hit.bodyId, face, withExplicit);
    if (!list.length) return null;
    const r = viewer.renderer.domElement.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    // Nearest point on screen; the face's own centre wins unless the pointer is right on another point.
    let best: Connector | null = null, bs = Infinity;
    for (const c of list) {
      const [sx, sy] = viewer.toScreen(new THREE.Vector3(...c.origin).applyMatrix4(W));
      let s = Math.hypot(sx - mx, sy - my);
      if (s > SNAP_PX && c.face === face && /^f\d+$/.test(c.id)) s = SNAP_PX + s * 0.01;
      if (s < bs) { bs = s; best = c; }
    }
    return best ? { inst: hit.bodyId, conn: best.id, face } : null;
  };

  // ---------- overlay: connector triads, hover dots, hovered face ----------
  const hiddenKey = asm.instances.filter((i) => i.hidden).map((i) => i.id).join();
  useEffect(() => {
    const g = new THREE.Group();
    const triads: { t: THREE.Group; base: THREE.Matrix4; px: number }[] = [];
    const show = (ref: MateRef | null | undefined, color: number, px = 45, opacity = 1) => {
      if (!ref?.inst || !ref.conn) return;
      const c = conn(ref);
      const W = solved.world.get(ref.inst);
      if (!c || !W) return;
      const t = makeTriad(color, opacity);
      triads.push({ t, base: W.clone().multiply(connFrame(c)), px });
      g.add(t);
    };
    // explicit mate connectors stay visible, small, like Onshape
    for (const mc of mcs.values()) {
      if (byId.get(mc.inst)?.hidden || mc.id === mcDraft?.mc.id) continue;
      show({ inst: mc.inst, conn: 'mc:' + mc.id }, COLOR_MC, 26, 0.75);
    }
    if (draft) {
      show(draft.m.a, COLOR_A);
      show(draft.m.b, COLOR_B);
    }
    if (mcDraft?.mc.base) show({ inst: mcDraft.mc.inst, conn: 'mc:' + mcDraft.mc.id }, COLOR_MC, 55);
    const picking = (draft && draft.active) || mcDraft?.picking;
    if (hoverConn && picking) {
      const W = solved.world.get(hoverConn.inst);
      const inst = byId.get(hoverConn.inst);
      const mesh = inst && meshOf(inst);
      if (W && mesh) {
        const fg = hoverConn.face >= 0 ? faceGeometry(mesh, hoverConn.face) : null;
        if (fg) {
          const f = new THREE.Mesh(fg, new THREE.MeshBasicMaterial({ color: COLOR_HOVER, transparent: true, opacity: 0.45, depthTest: false, side: THREE.DoubleSide }));
          f.matrixAutoUpdate = false;
          f.matrix.copy(W);
          f.renderOrder = 11;
          g.add(f);
        }
        const pts = candidates(hoverConn.inst, hoverConn.face, !!draft).map((c) => new THREE.Vector3(...c.origin).applyMatrix4(W));
        const dots = new THREE.Points(
          new THREE.BufferGeometry().setFromPoints(pts),
          new THREE.PointsMaterial({ color: 0x1f5bc4, size: 7, sizeAttenuation: false, depthTest: false, transparent: true, opacity: 0.9 }),
        );
        dots.renderOrder = 12;
        g.add(dots);
      }
      show(hoverConn, 0x1f5bc4, 45);
    }
    const scale = () => {
      const s = viewer.pixelSize();
      for (const { t, base, px } of triads) t.matrix.copy(base).multiply(new THREE.Matrix4().makeScale(s * px, s * px, s * px));
    };
    scale();
    viewer.overlay.add(g);
    viewer.frameListeners.add(scale);
    return () => {
      viewer.frameListeners.delete(scale);
      viewer.overlay.remove(g);
      g.traverse((c) => {
        (c as THREE.Mesh).geometry?.dispose();
        ((c as THREE.Mesh).material as THREE.Material | undefined)?.dispose?.();
      });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewer, draft, mcDraft, hoverConn, solved, conn, mcs, byId, meshOf, hiddenKey]);

  // while picking connectors only the hovered face lights up (Onshape), not the whole part
  const pickingConn = !!(draft?.active || mcDraft?.picking);
  useEffect(() => {
    viewer.bodyHover = !pickingConn;
    return () => {
      viewer.bodyHover = true;
    };
  }, [viewer, pickingConn]);

  // ---------- viewport interaction ----------
  // The handlers live in a ref that is refreshed every render, so they always see current state;
  // the drag itself is kept outside so re-renders while dragging do not lose it.
  const dragRef = useRef<{ move: (e: PointerEvent) => void; started: boolean; locked?: string } | null>(null);
  const handlers = useRef<Required<Pick<NonNullable<Viewer['interaction']>, 'hover' | 'leave' | 'click' | 'down' | 'move' | 'up'>>>(null!);
  handlers.current = {
    hover(e) {
      const pl = placingRef.current;
      if (pl) {
        const q = viewer.ray(e).ray.intersectPlane(pl.plane, new THREE.Vector3());
        if (q) {
          const d = q.sub(pl.center);
          const move = new THREE.Matrix4().makeTranslation(d.x, d.y, d.z);
          mutateAsm((a) => ({ ...a, instances: a.instances.map((i) => (pl.T0.has(i.id) ? { ...i, T: move.clone().multiply(pl.T0.get(i.id)!).toArray() } : i)) }));
        }
        viewer.setCursor('copy');
        return;
      }
      const d = draftRef.current, mc = mcDraftRef.current;
      if (d?.active || mc?.picking) {
        const h = pickConnector(e, !!d);
        setHoverConn((old) => (old?.inst === h?.inst && old?.conn === h?.conn && old?.face === h?.face ? old : h));
        viewer.setCursor(h ? 'crosshair' : '');
      } else viewer.setCursor(viewer.hitBody(e) ? 'pointer' : '');
    },
    leave() {
      setHoverConn(null);
    },
    click(e) {
      if (placingRef.current) {
        finishPlacing();
        return true;
      }
      const mc = mcDraftRef.current;
      if (mc) {
        if (!mc.picking) return true;
        const h = pickConnector(e, false);
        if (h) {
          setMcDraft({ ...mc, picking: false, mc: { ...mc.mc, inst: h.inst, base: h.conn, s: undefined, frame: undefined, anchor: undefined } });
          setHoverConn(null);
        }
        return true;
      }
      const d = draftRef.current;
      if (!d) return false;
      if (!d.active) return true;
      const h = pickConnector(e, true);
      if (!h) return true;
      const other = d.m[d.active === 'a' ? 'b' : 'a'];
      if (other?.inst === h.inst) {
        p.onToast('Pick a mate connector on a different part');
        return true;
      }
      const m = { ...d.m, [d.active]: { inst: h.inst, conn: h.conn } };
      setDraft({ ...d, m, active: !m.a?.inst ? 'a' : !m.b?.inst ? 'b' : null });
      setHoverConn(null);
      return true;
    },
    down(e) {
      if (draftRef.current || mcDraftRef.current || placingRef.current) return false;
      const hit = viewer.hitBody(e);
      if (!hit) return false;
      dragRef.current = beginDrag(hit.bodyId, hit.point, e);
      return !!dragRef.current;
    },
    move(e) {
      const drag = dragRef.current;
      if (!drag) return;
      if (!drag.started) {
        drag.started = true;
        if (drag.locked) p.onToast(drag.locked);
        else p.checkpoint();
      }
      if (!drag.locked) drag.move(e);
    },
    up() {
      const drag = dragRef.current;
      if (drag?.started && !drag.locked) setTimeout(() => mutateAsm((a) => bake(a, solvedRef.current)));
      dragRef.current = null;
    },
  };
  useEffect(() => {
    const h = handlers;
    viewer.interaction = {
      hover: (e) => h.current.hover(e),
      leave: () => h.current.leave(),
      click: (e) => h.current.click(e),
      down: (e) => h.current.down(e),
      move: (e) => h.current.move(e),
      up: (e) => h.current.up(e),
    };
    return () => {
      viewer.interaction = null;
      viewer.setCursor('');
    };
  }, [viewer]);

  /**
   * Drag a part: moves the first non-fastened mate between it and its fixed parent (revolute: angle,
   * slider: distance, planar: in-plane position), or translates a free part in the screen plane.
   */
  function beginDrag(instId: string, point: THREE.Vector3, e: PointerEvent) {
    const s = solvedRef.current;
    const inf = s.info.get(instId);
    if (!inf) return null;
    let child = instId;
    let link = inf.parentLink;
    while (link && link.dof === 0) {
      child = s.info.get(child)!.parent!;
      link = s.info.get(child)!.parentLink;
    }
    if (link?.mate) {
      const mate = link.mate;
      const { F, sign } = dofFrame(mate, child, s.world, conn);
      const o = new THREE.Vector3().setFromMatrixPosition(F);
      const z = new THREE.Vector3().setFromMatrixColumn(F, 2).normalize();
      const Finv = F.clone().invert();
      const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(z, o);
      const setMate = (patch: Partial<Mate>) =>
        mutateAsm((a) => ({ ...a, mates: a.mates.map((m) => (m.id === mate.id ? { ...m, ...patch } : m)) }));
      const follows = (k: string) => mate.exprs?.[k] !== undefined;
      if (mate.type === 'planar' ? follows('u') && follows('v') : follows('value'))
        return { started: false, locked: `${mate.name} follows ${mate.exprs![mate.type === 'planar' ? 'u' : 'value']}. Change the variable, or edit the mate and type a value`, move: () => {} };
      if (mate.type === 'revolute') {
        const ang = (ev: PointerEvent) => {
          const q = viewer.ray(ev).ray.intersectPlane(plane, new THREE.Vector3());
          if (!q) return null;
          q.applyMatrix4(Finv);
          return Math.atan2(q.y, q.x);
        };
        const a0 = ang(e);
        if (a0 == null) return { started: false, locked: 'View is edge-on to the rotation axis; orbit a little first', move: () => {} };
        let prev = a0, acc = 0;
        const v0 = mate.value;
        return {
          started: false,
          move(ev: PointerEvent) {
            const a = ang(ev);
            if (a == null) return;
            let d = a - prev;
            if (d > Math.PI) d -= 2 * Math.PI;
            if (d < -Math.PI) d += 2 * Math.PI;
            acc += d;
            prev = a;
            setMate({ value: clampMate(mate, v0 + (sign * acc * 180) / Math.PI) });
          },
        };
      }
      if (mate.type === 'slider') {
        const tOn = (ev: PointerEvent) => {
          const r = viewer.ray(ev).ray;
          const w0 = r.origin.clone().sub(o), d = r.direction;
          const b = z.dot(d), dd = z.dot(w0), ee = d.dot(w0), den = 1 - b * b;
          return den < 1e-6 ? null : (dd - b * ee) / den;
        };
        const t0 = tOn(e);
        if (t0 == null) return { started: false, locked: 'View is looking straight down the slide axis; orbit a little first', move: () => {} };
        const v0 = mate.value;
        return {
          started: false,
          move(ev: PointerEvent) {
            const t = tOn(ev);
            if (t != null) setMate({ value: clampMate(mate, v0 + sign * (t - t0)) });
          },
        };
      }
      if (mate.type === 'planar') {
        const at = (ev: PointerEvent) => viewer.ray(ev).ray.intersectPlane(plane, new THREE.Vector3())?.applyMatrix4(Finv) ?? null;
        const p0 = at(e);
        if (!p0) return { started: false, locked: 'View is edge-on to the plane; orbit a little first', move: () => {} };
        const u0 = mate.u || 0, w0 = mate.v || 0;
        return {
          started: false,
          move(ev: PointerEvent) {
            const q = at(ev);
            // a direction that follows a variable stays where the variable puts it
            if (q) setMate({ ...(follows('u') ? {} : { u: +(u0 + sign * (q.x - p0.x)).toFixed(3) }), ...(follows('v') ? {} : { v: +(w0 + sign * (q.y - p0.y)).toFixed(3) }) });
          },
        };
      }
    }
    if (inf.grounded) return { started: false, locked: `${byId.get(instId)?.name} is fully constrained`, move: () => {} };
    // free part or free group: move its root in the screen plane
    let root = instId;
    while (s.info.get(root)!.parent) root = s.info.get(root)!.parent!;
    const n = viewer.camera.getWorldDirection(new THREE.Vector3());
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(n, point);
    const T0 = s.world.get(root)!.clone();
    return {
      started: false,
      move(ev: PointerEvent) {
        const q = viewer.ray(ev).ray.intersectPlane(plane, new THREE.Vector3());
        if (!q) return;
        const d = q.sub(point);
        const T = new THREE.Matrix4().makeTranslation(d.x, d.y, d.z).multiply(T0).toArray();
        mutateAsm((a) => ({ ...a, instances: a.instances.map((i) => (i.id === root ? { ...i, T } : i)) }));
      },
    };
  }

  // ---------- inserting and placing ----------
  /**
   * Add instances. The first part of an empty assembly is fixed at the origin (as in Onshape); later parts
   * keep their own layout (STEP files) or are laid out side by side, and then follow the pointer until a click
   * drops them.
   */
  const insertParts = (list: PartInfo[], keepLayout: boolean, base: Assembly, placements?: number[][]) => {
    const names = base.instances.map((i) => i.name);
    const added: Instance[] = [];
    const box = new THREE.Box3();
    let shift = 0;
    for (const part of list) {
      let n = 1;
      while (names.includes(`${part.name} <${n}>`)) n++;
      names.push(`${part.name} <${n}>`);
      let T = keepLayout && placements?.[added.length] ? new THREE.Matrix4().fromArray(placements[added.length]) : new THREE.Matrix4();
      const bb = part.mesh ? new THREE.Box3().setFromArray(part.mesh.vertices) : null;
      if (!keepLayout && bb) {
        T = new THREE.Matrix4().makeTranslation(shift - bb.min.x, 0, 0);
        shift += bb.max.x - bb.min.x + 20;
      }
      if (bb) box.union(bb.clone().applyMatrix4(T));
      added.push({ id: uid('i'), name: `${part.name} <${n}>`, source: part.source, fixed: base.instances.length === 0 && added.length === 0, T: T.toArray() });
    }
    return { asm: { ...base, instances: [...base.instances, ...added] }, added, box };
  };
  const insertAndPlace = (list: PartInfo[], keepLayout: boolean, docFn?: (d: RsDocument) => RsDocument, placements?: number[][]) => {
    finishPlacing();
    const first = asm.instances.length === 0;
    const r = insertParts(list, keepLayout, asm, placements);
    p.commitDoc((d) => withAsm(() => r.asm)(docFn ? docFn(d) : d));
    // select what came in, so Fix or Group (e.g. to keep a STEP file's layout) is one click away
    setSelected(r.added.map((i) => i.id));
    if (first || r.box.isEmpty()) return;
    // follow the pointer on a screen-facing plane through the middle of the assembly
    const sceneBox = new THREE.Box3();
    for (const o of objects) if (o.object.visible) sceneBox.expandByObject(o.object);
    const through = sceneBox.isEmpty() ? new THREE.Vector3() : sceneBox.getCenter(new THREE.Vector3());
    const n = viewer.camera.getWorldDirection(new THREE.Vector3());
    setPlacing({
      ids: r.added.map((i) => i.id),
      T0: new Map(r.added.map((i) => [i.id, new THREE.Matrix4().fromArray(i.T)])),
      center: r.box.getCenter(new THREE.Vector3()),
      plane: new THREE.Plane().setFromNormalAndCoplanarPoint(n, through),
    });
  };
  function finishPlacing() {
    if (!placingRef.current) return;
    placingRef.current = null;
    setPlacing(null);
    viewer.setCursor('');
  }

  const importFiles = async (files: FileList | File[]) => {
    for (const file of Array.from(files)) {
      if (!/\.(step|stp)$/i.test(file.name)) {
        p.onToast(`${file.name} is not a STEP file (.step or .stp)`);
        continue;
      }
      setImporting(file.name);
      try {
        const res = await kernel.importStep(await file.arrayBuffer(), file.name);
        const meshes = res.parts;
        const id = uid('imp');
        await storeImport(id, meshes);
        const name = file.name.replace(/\.(step|stp)$/i, '');
        // one instance per placed copy in the file, at the file's placement
        const info = new Map(meshes.map((m: MeshPart): [string, PartInfo] => [m.id, { source: { kind: 'import', file: id, part: m.id }, name: m.name, mesh: m }]));
        const occ = res.occurrences.filter((o) => info.has(o.part));
        const imported = { id, name, fileName: file.name, parts: meshes.map((m) => ({ id: m.id, name: m.name })), occurrences: res.occurrences };
        insertAndPlace(occ.map((o) => info.get(o.part)!), true, (d) => ({ ...d, imports: [...d.imports, imported] }), occ.map((o) => o.T));
        p.onToast(`Imported ${file.name}: ${occ.length} part${occ.length === 1 ? '' : 's'}${occ.length > meshes.length ? ` (${meshes.length} different)` : ''}`);
      } catch (err) {
        p.onToast(`Could not import ${file.name}: ${err instanceof Error ? err.message : err}`);
      } finally {
        setImporting(null);
      }
    }
  };
  const importRef = useRef(importFiles);
  importRef.current = importFiles;

  // drop STEP files onto the viewport
  useEffect(() => {
    const host = viewer.renderer.domElement.parentElement!;
    const over = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes('Files')) {
        e.preventDefault();
        host.classList.add('drop-hover');
      }
    };
    const leave = () => host.classList.remove('drop-hover');
    const drop = (e: DragEvent) => {
      leave();
      if (!e.dataTransfer?.files.length) return;
      e.preventDefault();
      importRef.current(e.dataTransfer.files);
    };
    host.addEventListener('dragover', over);
    host.addEventListener('dragleave', leave);
    host.addEventListener('drop', drop);
    return () => {
      host.removeEventListener('dragover', over);
      host.removeEventListener('dragleave', leave);
      host.removeEventListener('drop', drop);
    };
  }, [viewer]);

  const hint = importing
    ? `Importing ${importing}…`
    : placing
      ? 'Click to place the inserted part (Esc leaves it where it is).'
      : mcDraft?.picking
        ? 'Hover a face to see its points (centre, hole centres, corners, edge midpoints), then click one.'
        : draft?.active
          ? 'Hover a face to see its mate connectors, then click one. Hold the pointer on a point to snap to it.'
          : 'Drag a part to move it along its free mate. Right-click a part for more. Drop STEP files here to import them.';
  useEffect(() => {
    p.onHint(hint);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hint]);
  useEffect(() => () => p.onHint(''), []); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------- mates ----------
  const newMate = (type: MateType) => {
    if (busy) return;
    finishPlacing();
    setInserting(false);
    const lim = DOF_LIMITS[type];
    const m: Mate = {
      id: uid('m'),
      name: nextName(MATE_LABEL[type], asm.mates.map((x) => x.name)),
      type,
      a: { inst: '', conn: '' },
      b: { inst: '', conn: '' },
      flip: false,
      rot90: 0,
      value: 0,
      ...(lim ? { min: lim.min, max: lim.max } : {}),
    };
    setDraft({ m, isNew: true, active: 'a' });
  };
  const editMate = (id: string) => {
    const m = asm.mates.find((x) => x.id === id);
    if (m && !busy) setDraft({ m: structuredClone(m), isNew: false, active: null });
  };
  const acceptMate = () => {
    const d = draftRef.current;
    if (!d || !d.m.a?.inst || !d.m.b?.inst) return;
    commitAsm((a) => bake({ ...a, mates: d.isNew ? [...a.mates, d.m] : a.mates.map((m) => (m.id === d.m.id ? d.m : m)) }, solvedRef.current));
    if (solvedRef.current.status.get(d.m.id) === 'conflict') p.onToast(`${d.m.name} is over-constrained`);
    setDraft(null);
    setHoverConn(null);
  };
  const cancelMate = () => {
    setDraft(null);
    setHoverConn(null);
  };
  const updMate = (patch: Partial<Mate>) => setDraft((d) => (d ? { ...d, m: { ...d.m, ...patch } } : d));

  /** Field props for a number that can follow a variable: its formula, and how to store both. */
  const mateField = (key: string, set: (v: number) => Partial<Mate>) => ({
    linkable: true,
    expr: draft?.m.exprs?.[key],
    onChange: (v: number, expr?: string) => setDraft((d) => (d ? { ...d, m: { ...d.m, ...set(v), exprs: withFormula(d.m.exprs, key, expr) } } : d)),
  });
  // a variable changed while a mate or connector is open: its preview follows
  const varScope = useVarScope();
  useEffect(() => {
    setDraft((d) => { const m = d && refreshMate(d.m, varScope); return d && m && m !== d.m ? { ...d, m } : d; });
    setMcDraft((d) => { const mc = d && refreshConnector(d.mc, varScope); return d && mc && mc !== d.mc ? { ...d, mc } : d; });
  }, [varScope]);

  // ---------- explicit mate connectors ----------
  const newMateConnector = (inst?: string) => {
    if (busy) return;
    finishPlacing();
    setInserting(false);
    const mc: MateConnector = {
      id: uid('mc'),
      name: nextName('Mate connector', asmConnectors.map((x) => x.name)),
      inst: inst ?? '',
      base: '',
      offset: [0, 0, 0],
      angle: 0,
      flip: false,
      rot90: 0,
    };
    setMcDraft({ mc, isNew: true, picking: true });
  };
  const editMateConnector = (id: string) => {
    const mc = asmConnectors.find((x) => x.id === id);
    if (mc && !busy) setMcDraft({ mc: structuredClone(mc), isNew: false, picking: false });
  };
  const acceptMateConnector = () => {
    const d = mcDraftRef.current;
    if (!d || !d.mc.base) return;
    commitAsm((a) =>
      bake(
        { ...a, connectors: d.isNew ? [...(a.connectors ?? []), d.mc] : (a.connectors ?? []).map((c) => (c.id === d.mc.id ? d.mc : c)) },
        solvedRef.current,
      ),
    );
    setMcDraft(null);
    setHoverConn(null);
  };
  const cancelMateConnector = () => {
    setMcDraft(null);
    setHoverConn(null);
  };
  const updMc = (patch: Partial<MateConnector>) => setMcDraft((d) => (d ? { ...d, mc: { ...d.mc, ...patch } } : d));
  const deleteMateConnector = (id: string) => {
    const used = asm.mates.filter((m) => m.a.conn === 'mc:' + id || m.b.conn === 'mc:' + id);
    commitAsm((a) => ({ ...a, connectors: (a.connectors ?? []).filter((c) => c.id !== id) }));
    if (used.length) p.onToast(`${used.map((m) => m.name).join(', ')} lost ${used.length === 1 ? 'its' : 'their'} connector and now show${used.length === 1 ? 's' : ''} an error`);
  };

  // ---------- fix / group / hide / delete ----------
  const toggleFix = (ids: string[]) => {
    if (!ids.length) return p.onToast('Select parts to fix or unfix');
    const fix = ids.some((id) => !byId.get(id)?.fixed);
    commitAsm((a) => bake({ ...a, instances: a.instances.map((i) => (ids.includes(i.id) ? { ...i, fixed: fix } : i)) }, solvedRef.current));
  };
  const makeGroup = (list = selected) => {
    const ids = list.filter((id) => byId.has(id));
    if (ids.length < 2) return p.onToast('Select two or more parts to group (Shift+click)');
    const W0inv = solved.world.get(ids[0])!.clone().invert();
    const rel: Record<string, number[]> = {};
    for (const id of ids.slice(1)) rel[id] = W0inv.clone().multiply(solved.world.get(id)!).toArray();
    const g: Group = { id: uid('g'), name: nextName('Group', asm.groups.map((x) => x.name)), members: ids, rel };
    commitAsm((a) => bake({ ...a, groups: [...a.groups, g] }, solvedRef.current));
  };
  const ungroup = (ids: string[]) => commitAsm((a) => ({ ...a, groups: a.groups.filter((g) => !g.members.some((m) => ids.includes(m))) }));
  const setHidden = (ids: string[] | 'all', hidden: boolean) =>
    commitAsm((a) => ({ ...a, instances: a.instances.map((i) => (ids === 'all' || ids.includes(i.id) ? { ...i, hidden } : i)) }));
  const isolate = (ids: string[]) => commitAsm((a) => ({ ...a, instances: a.instances.map((i) => ({ ...i, hidden: !ids.includes(i.id) })) }));
  const deleteInstances = (ids: string[]) => {
    setSelected((s) => s.filter((x) => !ids.includes(x)));
    commitAsm((a) => ({
      ...a,
      instances: a.instances.filter((i) => !ids.includes(i.id)),
      mates: a.mates.filter((m) => !ids.includes(m.a.inst) && !ids.includes(m.b.inst)),
      groups: a.groups.map((g) => ({ ...g, members: g.members.filter((x) => !ids.includes(x)) })).filter((g) => g.members.length > 1),
      connectors: (a.connectors ?? []).filter((c) => !ids.includes(c.inst)),
    }));
  };

  // ---------- keyboard ----------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('input, select, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
      if (placingRef.current) {
        if (e.key === 'Escape' || e.key === 'Enter') { e.preventDefault(); finishPlacing(); }
        return;
      }
      if (draftRef.current) {
        if (e.key === 'Enter') { e.preventDefault(); acceptMate(); }
        if (e.key === 'Escape') { e.preventDefault(); cancelMate(); }
        return;
      }
      if (mcDraftRef.current) {
        if (e.key === 'Enter') { e.preventDefault(); acceptMateConnector(); }
        if (e.key === 'Escape') { e.preventDefault(); cancelMateConnector(); }
        return;
      }
      if (e.key === 'Escape' && inserting) setInserting(false);
      if (e.key === 'Delete' && selected.length) deleteInstances(selected);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // ---------- toolbar ----------
  const off = busy || !!placing;
  const tools: ToolDef[][] = [
    [
      { id: 'insert', label: 'Insert', icon: 'insert', active: inserting, disabled: busy, onClick: () => setInserting((v) => !v) },
      { id: 'import', label: 'Import STEP', icon: 'importStep', disabled: busy || !!importing, onClick: () => fileInput.current?.click() },
    ],
    [
      { id: 'mateConnector', label: 'Mate connector', icon: 'mateConnector', active: !!mcDraft, disabled: off, onClick: () => newMateConnector(selected.length === 1 ? selected[0] : undefined) },
      { id: 'fastened', label: 'Fastened', icon: 'fastened', active: draft?.m.type === 'fastened', disabled: off, onClick: () => newMate('fastened') },
      { id: 'slider', label: 'Slider (linear)', icon: 'slider', active: draft?.m.type === 'slider', disabled: off, onClick: () => newMate('slider') },
      { id: 'planar', label: 'Planar', icon: 'planar', active: draft?.m.type === 'planar', disabled: off, onClick: () => newMate('planar') },
    ],
    [
      { id: 'fix', label: 'Fix', icon: 'fix', disabled: off || !selected.length, onClick: () => toggleFix(selected) },
      { id: 'group', label: 'Group', icon: 'group', disabled: off || selected.length < 2, onClick: () => makeGroup() },
    ],
  ];

  // ---------- panel ----------
  const [filter, setFilter] = useState('');
  const [renaming, setRenaming] = useState<string | null>(null);
  const q = filter.trim().toLowerCase();
  const match = (s: string) => !q || s.toLowerCase().includes(q);
  const instName = (id: string) => byId.get(id)?.name ?? 'Missing';
  const connName = (ref: MateRef) => {
    if (!ref.inst) return null;
    const c = conn(ref);
    return `${instName(ref.inst)}: ${c?.name ?? 'Missing item'}`;
  };
  /** Why a mate is broken: which part lost the face or edge the mate was on. */
  const mateProblem = (m: Mate) => {
    const lost = [m.a, m.b].filter((r) => { const i = byId.get(r.inst); return i && meshOf(i) && !conn(r); });
    return lost.length
      ? `Missing item: the mate's face or edge on ${lost.map((r) => instName(r.inst)).join(' and ')} is gone after an edit. Edit the mate and pick it again.`
      : 'A part of this mate is missing or still building.';
  };

  let dialog: React.ReactNode = null;
  if (draft) {
    const m = draft.m;
    const lim = DOF_LIMITS[m.type];
    const st = solved.status.get(m.id);
    const pick = (k: 'a' | 'b', label: string, color: string) => (
      <button className={'fd-pick' + (draft.active === k ? ' on' : '')} onClick={() => setDraft({ ...draft, active: k })}>
        <span><i className="swatch" style={{ background: color }} />{label}</span>
        <span className="v">{connName(m[k]) ?? (draft.active === k ? 'Click a mate connector on a part' : 'Not selected')}</span>
      </button>
    );
    const o = m.offset;
    const offField = (k: 'x' | 'y' | 'z' | 'angle') => mateField(k, (v) => ({ offset: { x: 0, y: 0, z: 0, angle: 0, ...o, [k]: v } }));
    dialog = (
      <DialogFrame
        icon={m.type}
        name={m.name}
        onName={(name) => updMate({ name })}
        canOk={!!m.a.inst && !!m.b.inst}
        onOk={acceptMate}
        onCancel={cancelMate}
        error={st === 'conflict' ? 'This mate fights another mate or a fixed part. It will be flagged as an error.' : st === 'invalid' && m.a.inst && m.b.inst ? mateProblem(m) : undefined}
      >
        <Segmented<MateType>
          value={m.type}
          options={[['fastened', 'Fastened'], ['slider', 'Slider'], ['planar', 'Planar'], ['revolute', 'Revolute']]}
          onChange={(type) => {
            const l = DOF_LIMITS[type];
            updMate({ type, value: 0, u: 0, v: 0, exprs: without(m.exprs, ['value', 'min', 'max', 'u', 'v']), ...(l ? { min: l.min, max: l.max } : {}), name: /^(Fastened|Slider|Planar|Revolute) \d+$/.test(m.name) ? nextName(MATE_LABEL[type], asm.mates.map((x) => x.name)) : m.name });
          }}
        />
        {pick('a', 'First mate connector (moves)', '#f0c75e')}
        {pick('b', 'Second mate connector', '#7fa9ee')}
        <div className="fd-row">
          <button className={'btn small' + (m.flip ? ' on' : '')} title="Flip primary axis: face the two Z axes the same way or opposite" onClick={() => updMate({ flip: !m.flip })}>{icons.flip} Flip primary</button>
          <button className="btn small" title="Reorient secondary axis: turn 90° about the primary axis" onClick={() => updMate({ rot90: ((m.rot90 || 0) + 1) % 4 })}>{icons.rotate} Reorient{m.rot90 ? ` (${m.rot90 * 90}°)` : ''}</button>
        </div>
        {lim && <DofField lim={lim} label={lim.label} value={round(m.value)} {...mateField('value', (value) => ({ value: clampMate(m, value) }))} />}
        {lim && (
          <div className="fd-row">
            <DofField lim={lim} label="Min" value={m.min ?? lim.min} {...mateField('min', (min) => ({ min, value: Math.max(min, m.value) }))} />
            <DofField lim={lim} label="Max" value={m.max ?? lim.max} {...mateField('max', (max) => ({ max, value: Math.min(max, m.value) }))} />
          </div>
        )}
        {m.type === 'planar' && (
          <>
            <LengthField label="In-plane X" value={round(m.u || 0)} {...mateField('u', (u) => ({ u }))} />
            <LengthField label="In-plane Y" value={round(m.v || 0)} {...mateField('v', (v) => ({ v }))} />
            <NumberField label="Rotation" unit="deg" value={round(m.value)} {...mateField('value', (value) => ({ value }))} />
          </>
        )}
        <label className="fd-check">
          <input type="checkbox" checked={!!o} onChange={(e) => updMate({ offset: e.target.checked ? { x: 0, y: 0, z: 0, angle: 0 } : undefined, exprs: without(m.exprs, ['x', 'y', 'z', 'angle']) })} />
          Offset
        </label>
        {o && (
          <div className="fd-grid">
            <LengthField label="X" value={o.x} {...offField('x')} />
            <LengthField label="Y" value={o.y} {...offField('y')} />
            <LengthField label="Z" value={o.z} {...offField('z')} />
            <NumberField label="Angle" unit="deg" value={o.angle} {...offField('angle')} />
          </div>
        )}
        <div className="fd-note">
          {!m.a.inst || !m.b.inst
            ? 'Hover a face to see its points (centre, hole centres, corners, edge midpoints) and click one. The first part moves to the second, unless the first is tied to a fixed part.'
            : MATE_DOF[m.type]
              ? 'Drag the moving part after accepting to try the motion.'
              : 'Use Flip primary or Reorient if the part lands the wrong way round.'}
        </div>
      </DialogFrame>
    );
  } else if (mcDraft) {
    const mc = mcDraft.mc;
    const field = (key: 'x' | 'y' | 'z' | 'angle') => ({
      linkable: true,
      expr: mc.exprs?.[key],
      onChange: (v: number, expr?: string) =>
        updMc({ ...(key === 'angle' ? { angle: v } : { offset: mc.offset.map((x, i) => ('xyz'[i] === key ? v : x)) as [number, number, number] }), exprs: withFormula(mc.exprs, key, expr) }),
    });
    dialog = (
      <DialogFrame icon="mateConnector" name={mc.name} onName={(name) => updMc({ name })} canOk={!!mc.base} onOk={acceptMateConnector} onCancel={cancelMateConnector}>
        <button className={'fd-pick' + (mcDraft.picking ? ' on' : '')} onClick={() => setMcDraft({ ...mcDraft, picking: true })}>
          <span><i className="swatch" style={{ background: '#2b6fdb' }} />Origin</span>
          <span className="v">{mc.frame ? 'Imported position (click a point to replace it)' : mc.base ? connName({ inst: mc.inst, conn: mc.base, s: mc.s }) : mcDraft.picking ? 'Click a point on a part' : 'Not selected'}</span>
        </button>
        <div className="fd-row">
          <button className={'btn small' + (mc.flip ? ' on' : '')} onClick={() => updMc({ flip: !mc.flip })}>{icons.flip} Flip primary</button>
          <button className="btn small" onClick={() => updMc({ rot90: ((mc.rot90 || 0) + 1) % 4 })}>{icons.rotate} Reorient{mc.rot90 ? ` (${mc.rot90 * 90}°)` : ''}</button>
        </div>
        <div className="fd-grid">
          <LengthField label="Move X" value={mc.offset[0]} {...field('x')} />
          <LengthField label="Move Y" value={mc.offset[1]} {...field('y')} />
          <LengthField label="Move Z" value={mc.offset[2]} {...field('z')} />
          <NumberField label="Rotate Z" unit="deg" value={mc.angle} {...field('angle')} />
        </div>
        <div className="fd-note">A named connector on {mc.inst ? instName(mc.inst) : 'a part'}. Mates can use it like any other point, and it moves with the part.</div>
      </DialogFrame>
    );
  } else if (inserting) {
    dialog = (
      <div className="feature-dialog insert-dialog" role="dialog" aria-label="Insert parts">
        <div className="fd-head">
          <span className="fd-icon">{icons.insert}</span>
          <span className="fd-title">Insert parts</span>
          <button className="fd-cancel" title="Close (Esc)" onClick={() => setInserting(false)}>{icons.close}</button>
        </div>
        <div className="fd-body">
          <button className="btn primary" disabled={!!importing} onClick={() => fileInput.current?.click()}>
            {icons.importStep} {importing ? `Importing ${importing}…` : 'Import STEP file…'}
          </button>
          {parts.groups.map((g) => (
            <div className="ins-group" key={g.id}>
              <div className="ins-head">
                <span className="fl-icon">{g.kind === 'studio' ? icons.partStudioTab : icons.importStep}</span>
                <span className="ins-name">{g.label}</span>
                {g.parts.length > 1 && (
                  <button className="link-btn" onClick={() => insertAndPlace(g.parts.filter((x) => x.mesh), g.kind === 'import')}>
                    Insert all
                  </button>
                )}
              </div>
              {g.loading && <div className="fl-empty">Building…</div>}
              {!g.loading && !g.parts.length && <div className="fl-empty">No parts yet</div>}
              {g.parts.map((part) => (
                <button
                  key={sourceKey(part.source)}
                  className="ins-part"
                  disabled={!part.mesh}
                  onClick={() => insertAndPlace([part], false)}
                  title="Insert one instance, then click in the view to place it"
                >
                  {icons.part}
                  <span>{part.name}</span>
                  <span className="plus">{icons.plus}</span>
                </button>
              ))}
            </div>
          ))}
          <div className="fd-note">The first part is fixed at the origin. Later parts follow the pointer: click in the view to drop them.</div>
        </div>
      </div>
    );
  }

  const groupOf = (id: string) => asm.groups.find((g) => g.members.includes(id));
  // ---------- right-click menus (Onshape style) ----------
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const renameInput = (value: string, save: (name: string) => void) => (
    <input
      className="fl-rename"
      autoFocus
      defaultValue={value}
      onFocus={(e) => e.currentTarget.select()}
      onClick={(e) => e.stopPropagation()}
      onBlur={(e) => {
        const name = e.currentTarget.value.trim();
        setRenaming(null);
        if (name && name !== value) save(name);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') setRenaming(null);
      }}
    />
  );
  const viewItems = (): MenuItem[] => [
    { label: 'Zoom to fit', icon: icons.fit, hint: keyFor('view.fit'), onSelect: () => viewer.fit() },
    { label: 'Isometric', icon: icons.home, hint: keyFor('view.iso'), onSelect: () => viewer.setView('iso') },
  ];
  /** Instance commands, for the view and the Instances list. */
  const instanceItems = (ids: string[], extra: MenuItem[] = []): MenuItem[] => {
    const one = ids.length === 1 ? byId.get(ids[0]) : undefined;
    const src = one?.source.kind === 'studio' ? p.doc.tabs.find((t) => t.id === (one.source as { tab: string }).tab) : undefined;
    const allHidden = ids.every((id) => byId.get(id)?.hidden);
    const others = asm.instances.filter((i) => !ids.includes(i.id));
    return [
      ...extra,
      { label: ids.some((id) => !byId.get(id)?.fixed) ? 'Fix' : 'Unfix', icon: icons.pin, onSelect: () => toggleFix(ids) },
      ids.length > 1 && { label: 'Group', icon: icons.group, onSelect: () => makeGroup(ids) },
      ids.some((id) => groupOf(id)) && { label: 'Ungroup', icon: icons.group, onSelect: () => ungroup(ids) },
      one && { label: 'Add mate connector', icon: icons.mateConnector, onSelect: () => newMateConnector(one.id) },
      'sep',
      allHidden
        ? { label: 'Show', icon: icons.eye, onSelect: () => setHidden(ids, false) }
        : { label: 'Hide', icon: icons.eyeOff, onSelect: () => setHidden(ids, true) },
      others.length > 0 && { label: 'Hide other instances', icon: icons.hideOther, onSelect: () => setHidden(others.map((i) => i.id), true) },
      others.length > 0 && { label: 'Isolate', icon: icons.isolate, onSelect: () => isolate(ids) },
      asm.instances.some((i) => i.hidden) && { label: 'Show all', icon: icons.eye, onSelect: () => setHidden('all', false) },
      'sep',
      { label: 'Zoom to selection', icon: icons.zoomSel, onSelect: () => viewer.fitTo(ids) },
      one && { label: 'Rename', icon: icons.rename, onSelect: () => setRenaming(one.id) },
      src && p.onOpenTab && { label: `Switch to ${src.name}`, icon: icons.partStudioTab, onSelect: () => p.onOpenTab!(src.id) },
      'sep',
      { label: ids.length > 1 ? `Delete ${ids.length} instances` : 'Delete', icon: icons.trash, hint: 'Del', danger: true, onSelect: () => deleteInstances(ids) },
    ];
  };
  const selectFor = (id: string) => {
    const ids = selected.includes(id) ? selected : [id];
    if (!selected.includes(id)) setSelected(ids);
    return ids;
  };
  const instanceMenu = (e: MouseEvent, id: string) => {
    if (busy || placingRef.current) return;
    const ids = selectFor(id);
    ctx.open(e, instanceItems(ids), ids.length > 1 ? plural(ids.length, 'instance') : byId.get(id)?.name);
  };
  const viewportMenu = (e: PointerEvent) => {
    if (placingRef.current) return;
    if (draftRef.current || mcDraftRef.current) {
      const isMate = !!draftRef.current;
      return ctx.open(e, [
        { label: 'OK', icon: icons.check, hint: 'Enter', onSelect: isMate ? acceptMate : acceptMateConnector },
        { label: 'Cancel', icon: icons.cancel, hint: 'Esc', onSelect: isMate ? cancelMate : cancelMateConnector },
        'sep',
        ...viewItems(),
      ]);
    }
    const hit = viewer.hitBody(e);
    if (!hit) {
      return ctx.open(e, [
        asm.instances.some((i) => i.hidden) && { label: 'Show all', icon: icons.eye, onSelect: () => setHidden('all', false) },
        'sep',
        { label: 'Insert parts', icon: icons.insert, hint: keyFor('tool.insert'), onSelect: () => setInserting(true) },
        { label: 'Import STEP…', icon: icons.importStep, disabled: !!importing, onSelect: () => fileInput.current?.click() },
        'sep',
        ...viewItems(),
        selected.length > 0 && 'sep',
        selected.length > 0 && { label: 'Clear selection', icon: icons.select, onSelect: () => setSelected([]) },
      ]);
    }
    const ids = selectFor(hit.bodyId);
    const n = hit.normal;
    ctx.open(
      e,
      instanceItems(ids, [n && { label: 'View normal to face', icon: icons.viewNormal, onSelect: () => viewer.viewNormalTo(n) }, n && 'sep']),
      ids.length > 1 ? plural(ids.length, 'instance') : byId.get(hit.bodyId)?.name,
    );
  };
  const viewportMenuRef = useRef(viewportMenu);
  viewportMenuRef.current = viewportMenu;
  useEffect(() => {
    viewer.onContextMenu = (e) => viewportMenuRef.current(e);
    return () => {
      viewer.onContextMenu = null;
    };
  }, [viewer]);
  const mateMenu = (e: MouseEvent, id: string) => {
    const m = asm.mates.find((x) => x.id === id);
    if (!m || busy) return;
    const both = [m.a.inst, m.b.inst].filter((x) => byId.has(x));
    ctx.open(e, [
      { label: 'Edit', icon: icons.edit, onSelect: () => editMate(id) },
      { label: 'Rename', icon: icons.rename, onSelect: () => setRenaming(id) },
      { label: m.suppressed ? 'Unsuppress' : 'Suppress', icon: icons.suppress, onSelect: () => commitAsm((a) => ({ ...a, mates: a.mates.map((x) => (x.id === id ? { ...x, suppressed: !x.suppressed } : x)) })) },
      'sep',
      both.length > 0 && { label: 'Select mated parts', icon: icons.select, onSelect: () => setSelected(both) },
      both.length > 0 && { label: 'Zoom to mated parts', icon: icons.zoomSel, onSelect: () => viewer.fitTo(both) },
      'sep',
      { label: 'Delete', icon: icons.trash, danger: true, onSelect: () => commitAsm((a) => ({ ...a, mates: a.mates.filter((x) => x.id !== id) })) },
    ], `${MATE_LABEL[m.type]} mate: ${m.name}`);
  };
  const connectorMenu = (e: MouseEvent, id: string) => {
    const c = asmConnectors.find((x) => x.id === id);
    if (!c || busy) return;
    ctx.open(e, [
      { label: 'Edit', icon: icons.edit, onSelect: () => editMateConnector(id) },
      { label: 'Rename', icon: icons.rename, onSelect: () => setRenaming(id) },
      'sep',
      byId.has(c.inst) && { label: 'Zoom to its part', icon: icons.zoomSel, onSelect: () => viewer.fitTo([c.inst]) },
      'sep',
      { label: 'Delete', icon: icons.trash, danger: true, onSelect: () => deleteMateConnector(id) },
    ], c.name);
  };
  const groupMenu = (e: MouseEvent, id: string) => {
    const g = asm.groups.find((x) => x.id === id);
    if (!g || busy) return;
    ctx.open(e, [
      { label: 'Select members', icon: icons.select, onSelect: () => setSelected(g.members) },
      { label: 'Zoom to group', icon: icons.zoomSel, onSelect: () => viewer.fitTo(g.members) },
      { label: 'Rename', icon: icons.rename, onSelect: () => setRenaming(id) },
      { label: 'Hide', icon: icons.eyeOff, onSelect: () => setHidden(g.members, true) },
      { label: 'Isolate', icon: icons.isolate, onSelect: () => isolate(g.members) },
      'sep',
      { label: 'Ungroup', icon: icons.trash, danger: true, onSelect: () => commitAsm((a) => ({ ...a, groups: a.groups.filter((x) => x.id !== id) })) },
    ], g.name);
  };

  const connectorsShown = asmConnectors.filter((c) => match(c.name));
  const panel = p.panelEl
    ? createPortal(
        <>
          <div className="feature-panel">
            <Filter value={filter} onChange={setFilter} />
            <div className="fl-scroll" onPointerLeave={() => setListHover([])}>
              <Section title="Instances" count={asm.instances.length}>
                {asm.instances.length === 0 && <div className="fl-empty">Empty assembly. Use Insert{keyFor('tool.insert') ? ` (${keyFor('tool.insert')})` : ''} or drop a STEP file on the view.</div>}
                {asm.instances.filter((i) => match(i.name)).map((inst) => (
                  <div
                    key={inst.id}
                    className={'fl-row' + (selected.includes(inst.id) ? ' selected' : '') + (meshOf(inst) && !inst.hidden ? '' : ' hidden-item')}
                    onClick={(e) => setSelected((s) => (e.shiftKey || e.ctrlKey || e.metaKey ? (s.includes(inst.id) ? s.filter((x) => x !== inst.id) : [...s, inst.id]) : [inst.id]))}
                    onDoubleClick={() => setRenaming(inst.id)}
                    onPointerEnter={() => setListHover([inst.id])}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      instanceMenu(e.nativeEvent, inst.id);
                    }}
                    title={meshOf(inst) ? 'Double-click to rename, right-click for more' : 'Its part is missing or still building'}
                  >
                    <span className="fl-icon">{inst.fixed ? icons.pin : icons.instance}</span>
                    {renaming === inst.id ? (
                      <input
                        className="fl-rename"
                        autoFocus
                        defaultValue={inst.name}
                        onBlur={(e) => {
                          const name = e.currentTarget.value.trim();
                          setRenaming(null);
                          if (name && name !== inst.name) commitAsm((a) => ({ ...a, instances: a.instances.map((i) => (i.id === inst.id ? { ...i, name } : i)) }));
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') e.currentTarget.blur();
                          if (e.key === 'Escape') setRenaming(null);
                        }}
                      />
                    ) : (
                      <span className="fl-name">{inst.name}</span>
                    )}
                    {groupOf(inst.id) && <span className="fl-tag" title={groupOf(inst.id)!.name}>grp</span>}
                    <span className="fl-sub">{dofLabel(solved, inst)}</span>
                    <span className={'fl-actions' + (inst.hidden ? ' always' : '')}>
                      <button title={inst.hidden ? 'Show' : 'Hide'} onClick={(e) => { e.stopPropagation(); setHidden([inst.id], !inst.hidden); }}>{inst.hidden ? icons.eyeOff : icons.eye}</button>
                      {!inst.hidden && <button title={inst.fixed ? 'Unfix' : 'Fix'} onClick={(e) => { e.stopPropagation(); toggleFix([inst.id]); }}>{icons.pin}</button>}
                      {!inst.hidden && <button title="Delete" onClick={(e) => { e.stopPropagation(); deleteInstances([inst.id]); }}>{icons.trash}</button>}
                    </span>
                  </div>
                ))}
              </Section>
              <Section title="Mates" count={asm.mates.length}>
                {asm.mates.length === 0 && <div className="fl-empty">No mates yet. Pick Fastened, Slider or Planar in the toolbar.</div>}
                {asm.mates.filter((m) => match(m.name) || match(MATE_LABEL[m.type])).map((m) => {
                  const st = solved.status.get(m.id);
                  const bad = st === 'conflict' || st === 'invalid';
                  const lim = DOF_LIMITS[m.type];
                  return (
                    <div key={m.id} className={'fl-row mate' + (draft?.m.id === m.id ? ' selected' : '') + (m.suppressed ? ' suppressed' : '') + (bad ? ' error' : '')}
                      onDoubleClick={() => renaming !== m.id && editMate(m.id)}
                      onContextMenu={(e) => { e.preventDefault(); mateMenu(e.nativeEvent, m.id); }}
                      onPointerEnter={() => setListHover([m.a.inst, m.b.inst])}
                      title={st === 'conflict' ? 'Over-constrained: this mate closes a loop that does not fit' : st === 'invalid' ? mateProblem(m) : `${instName(m.a.inst)} ↔ ${instName(m.b.inst)}`}>
                      <span className="fl-icon">{icons[m.type]}</span>
                      {renaming === m.id ? renameInput(m.name, (name) => commitAsm((a) => ({ ...a, mates: a.mates.map((x) => (x.id === m.id ? { ...x, name } : x)) }))) : <span className="fl-name">{m.name}</span>}
                      {bad && <span className="fl-err">!</span>}
                      {lim && !m.suppressed && (
                        <input
                          className="fl-range"
                          type="range"
                          aria-label={`${m.name} ${lim.label}`}
                          min={m.min ?? lim.min}
                          max={m.max ?? lim.max}
                          step={m.type === 'revolute' ? 1 : 0.5}
                          value={m.value}
                          disabled={!!m.exprs?.value}
                          title={m.exprs?.value && `Follows ${m.exprs.value}`}
                          onPointerDown={() => p.checkpoint()}
                          onChange={(e) => mutateAsm((a) => ({ ...a, mates: a.mates.map((x) => (x.id === m.id ? { ...x, value: +e.target.value } : x)) }))}
                          onPointerUp={() => mutateAsm((a) => bake(a, solvedRef.current))}
                        />
                      )}
                      <span className="fl-actions">
                        <button title="Edit" onClick={() => editMate(m.id)}>{icons.edit}</button>
                        <button title={m.suppressed ? 'Unsuppress' : 'Suppress'} onClick={() => commitAsm((a) => ({ ...a, mates: a.mates.map((x) => (x.id === m.id ? { ...x, suppressed: !x.suppressed } : x)) }))}>
                          {m.suppressed ? icons.eyeOff : icons.eye}
                        </button>
                        <button title="Delete" onClick={() => commitAsm((a) => ({ ...a, mates: a.mates.filter((x) => x.id !== m.id) }))}>{icons.trash}</button>
                      </span>
                    </div>
                  );
                })}
              </Section>
              {asmConnectors.length > 0 && (
                <Section title="Mate connectors" count={asmConnectors.length}>
                  {connectorsShown.map((c) => (
                    <div key={c.id} className={'fl-row' + (mcDraft?.mc.id === c.id ? ' selected' : '') + (c.suppressed ? ' suppressed' : '') + (conn({ inst: c.inst, conn: 'mc:' + c.id }) || c.suppressed ? '' : ' error')}
                      onDoubleClick={() => renaming !== c.id && editMateConnector(c.id)}
                      onContextMenu={(e) => { e.preventDefault(); connectorMenu(e.nativeEvent, c.id); }}
                      onPointerEnter={() => setListHover([c.inst])}
                      title={`On ${instName(c.inst)}`}>
                      <span className="fl-icon">{icons.mateConnector}</span>
                      {renaming === c.id ? renameInput(c.name, (name) => commitAsm((a) => ({ ...a, connectors: (a.connectors ?? []).map((x) => (x.id === c.id ? { ...x, name } : x)) }))) : <span className="fl-name">{c.name}</span>}
                      <span className="fl-sub">{instName(c.inst)}</span>
                      <span className="fl-actions">
                        <button title="Edit" onClick={() => editMateConnector(c.id)}>{icons.edit}</button>
                        <button title="Delete" onClick={() => deleteMateConnector(c.id)}>{icons.trash}</button>
                      </span>
                    </div>
                  ))}
                </Section>
              )}
              {asm.groups.length > 0 && (
                <Section title="Groups" count={asm.groups.length}>
                  {asm.groups.map((g) => (
                    <div key={g.id} className={'fl-row' + (g.suppressed ? ' suppressed' : '')} title={g.members.map(instName).join(', ')} onPointerEnter={() => setListHover(g.members)}
                      onContextMenu={(e) => { e.preventDefault(); groupMenu(e.nativeEvent, g.id); }}>
                      <span className="fl-icon">{icons.group}</span>
                      {renaming === g.id ? renameInput(g.name, (name) => commitAsm((a) => ({ ...a, groups: a.groups.map((x) => (x.id === g.id ? { ...x, name } : x)) }))) : <span className="fl-name">{g.name}</span>}
                      <span className="fl-sub">{g.members.length} parts</span>
                      <span className="fl-actions">
                        <button title="Select members" onClick={() => setSelected(g.members)}>{icons.select}</button>
                        <button title="Ungroup" onClick={() => commitAsm((a) => ({ ...a, groups: a.groups.filter((x) => x.id !== g.id) }))}>{icons.trash}</button>
                      </span>
                    </div>
                  ))}
                </Section>
              )}
            </div>
          </div>
          {dialog}
          <input
            ref={fileInput}
            type="file"
            accept=".step,.stp,.STEP,.STP"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files?.length) importFiles(e.target.files);
              e.target.value = '';
            }}
          />
        </>,
        p.panelEl,
      )
    : null;

  return (
    <>
      <Toolbar groups={tools} target={p.toolbarEl} />
      {panel}
      <ContextMenu menu={ctx.menu} onClose={ctx.close} />
    </>
  );
}

/** A number per mesh, so a part's view is rebuilt when a new mesh arrives for it. */
const meshKeys = new WeakMap<MeshPart, number>();
let lastMeshKey = 0;
function meshKey(mesh: MeshPart | null) {
  if (!mesh) return '?';
  if (!meshKeys.has(mesh)) meshKeys.set(mesh, ++lastMeshKey);
  return meshKeys.get(mesh);
}

const round = (v: number) => Math.round(v * 100) / 100;

/** Formulas with one set, or let go of when the field got a plain value. */
function withFormula(exprs: Exprs | undefined, key: string, expr?: string): Exprs | undefined {
  const { [key]: _, ...rest } = exprs ?? {};
  const next = expr ? { ...rest, [key]: expr } : rest;
  return Object.keys(next).length ? next : undefined;
}
const without = (exprs: Exprs | undefined, keys: string[]) => keys.reduce<Exprs | undefined>((x, k) => withFormula(x, k), exprs);

/** Mate connector triad: Z in the given colour, X and Y in grey. Scaled per frame to a constant screen size. */
function makeTriad(color: number, opacity = 1) {
  const g = new THREE.Group();
  g.matrixAutoUpdate = false;
  const line = (to: [number, number, number], c: number) => {
    const l = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(...to)]),
      new THREE.LineBasicMaterial({ color: c, depthTest: false, transparent: true, opacity }),
    );
    l.renderOrder = 13;
    return l;
  };
  g.add(line([1, 0, 0], 0x7a8594), line([0, 0.7, 0], 0xa6afbb), line([0, 0, 1.3], color));
  const dot = new THREE.Mesh(new THREE.SphereGeometry(0.12, 12, 8), new THREE.MeshBasicMaterial({ color, depthTest: false, transparent: true, opacity }));
  dot.renderOrder = 13;
  g.add(dot);
  return g;
}
