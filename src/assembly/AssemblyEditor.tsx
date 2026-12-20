import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import * as THREE from 'three';
import { icons } from '../components/icons';
import { kernel } from '../kernel/client';
import type { Connector } from '../kernel/types';
import {
  nextName,
  sourceKey,
  uid,
  type Assembly,
  type Group,
  type Instance,
  type Mate,
  type MateType,
  type RsDocument,
} from '../model/document';
import { storeImport } from '../model/store';
import type { PartInfo } from '../model/useParts';
import type { Viewer } from '../viewer/Viewer';
import { buildPartObject, faceOfTriangle } from '../viewer/meshObject';
import { DialogFrame, NumberField, Segmented, Toolbar, type ToolDef } from '../ui/Toolbar';
import { Filter, Section } from '../ui/ListParts';
import { connFrame, dofFrame, dofLabel, MATE_DOF, solve, type ConnLookup, type Solved } from './solver';

export const MATE_LABEL: Record<MateType, string> = { fastened: 'Fastened', revolute: 'Revolute', slider: 'Slider', planar: 'Planar' };
const DOF_LIMITS: Partial<Record<MateType, { min: number; max: number; unit: string; label: string }>> = {
  revolute: { min: -180, max: 180, unit: 'deg', label: 'Angle' },
  slider: { min: -100, max: 100, unit: 'mm', label: 'Distance' },
};
const COLOR_A = 0xf0c75e;
const COLOR_B = 0x7fa9ee;
const COLOR_BAD = 0xd64545;

interface Draft {
  m: Mate;
  isNew: boolean;
  active: 'a' | 'b' | null;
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
}

export function AssemblyEditor(p: Props) {
  const { asm, viewer, parts } = p;
  const [selected, setSelected] = useState<string[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [inserting, setInserting] = useState(false);
  const [importing, setImporting] = useState<string | null>(null);
  const [hoverConn, setHoverConn] = useState<{ inst: string; conn: string } | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const fileInput = useRef<HTMLInputElement>(null);

  const withAsm = useCallback(
    (fn: (a: Assembly) => Assembly) => (d: RsDocument) => ({ ...d, tabs: d.tabs.map((t) => (t.id === asm.id && t.kind === 'assembly' ? fn(t) : t)) }),
    [asm.id],
  );
  const commitAsm = (fn: (a: Assembly) => Assembly) => p.commitDoc(withAsm(fn));
  const mutateAsm = (fn: (a: Assembly) => Assembly) => p.mutateDoc(withAsm(fn));

  // ---------- solving ----------
  const meshOf = useCallback((inst: Instance) => parts.byKey.get(sourceKey(inst.source))?.mesh ?? null, [parts]);
  const byId = useMemo(() => new Map(asm.instances.map((i) => [i.id, i])), [asm.instances]);
  const conn: ConnLookup = useCallback(
    (instId, connId) => {
      const inst = byId.get(instId);
      return inst ? meshOf(inst)?.connectors.find((c) => c.id === connId) : undefined;
    },
    [byId, meshOf],
  );
  const mates = useMemo(() => {
    if (!draft || !draft.m.a?.inst || !draft.m.b?.inst) return asm.mates.filter((m) => !draft || draft.isNew || m.id !== draft.m.id);
    return draft.isNew ? [...asm.mates, draft.m] : asm.mates.map((m) => (m.id === draft.m.id ? draft.m : m));
  }, [asm.mates, draft]);
  const solved: Solved = useMemo(() => solve(asm.instances, mates, asm.groups, conn), [asm.instances, mates, asm.groups, conn]);
  const solvedRef = useRef(solved);
  solvedRef.current = solved;

  /** Write solved placements back into instance transforms (so they persist and seed the next solve). */
  const bake = (a: Assembly, s: Solved) => ({ ...a, instances: a.instances.map((i) => ({ ...i, T: s.world.get(i.id)?.toArray() ?? i.T })) });

  // ---------- viewport bodies ----------
  const objectKey = asm.instances.map((i) => i.id + '=' + sourceKey(i.source) + (meshOf(i) ? '' : '?')).join('|');
  const objects = useMemo(
    () =>
      asm.instances.flatMap((inst) => {
        const mesh = meshOf(inst);
        if (!mesh) return [];
        const object = buildPartObject(mesh, { color: inst.source.kind === 'import' ? 0xbfc8d4 : undefined });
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
    }
  }, [objects, solved]);
  // refit whenever parts are added (insert, import, or meshes arriving after a reload)
  const shown = useRef(0);
  useEffect(() => {
    viewer.setBodies(objects);
    if (objects.length > shown.current) viewer.fit();
    shown.current = objects.length;
  }, [viewer, objects]);
  useEffect(() => () => viewer.setBodies([]), [viewer]);
  useEffect(() => {
    viewer.setPlanesVisible(false);
    return () => viewer.setPlanesVisible(true);
  }, [viewer]);

  // colours: selection, mate sides, conflicts
  useEffect(() => {
    const tints = new Map<string, number>();
    for (const m of asm.mates) if (solved.status.get(m.id) === 'conflict') { tints.set(m.a.inst, COLOR_BAD); tints.set(m.b.inst, COLOR_BAD); }
    if (draft?.m.a?.inst) tints.set(draft.m.a.inst, COLOR_A);
    if (draft?.m.b?.inst) tints.set(draft.m.b.inst, COLOR_B);
    viewer.setTints(tints);
    viewer.setSelection(draft ? [] : selected);
  }, [viewer, solved, asm.mates, draft, selected, objects]);
  useEffect(() => () => viewer.setTints(new Map()), [viewer]);

  useEffect(() => {
    viewer.onPick = (id, additive) => {
      if (draftRef.current) return;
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

  // ---------- mate connector overlay ----------
  useEffect(() => {
    if (!draft) return;
    const g = new THREE.Group();
    const triads: THREE.Group[] = [];
    const show = (ref: { inst: string; conn: string } | null | undefined, color: number) => {
      if (!ref?.inst) return;
      const c = conn(ref.inst, ref.conn);
      const W = solved.world.get(ref.inst);
      if (!c || !W) return;
      const t = makeTriad(color);
      t.userData.base = W.clone().multiply(connFrame(c));
      triads.push(t);
      g.add(t);
    };
    show(draft.m.a, COLOR_A);
    show(draft.m.b, COLOR_B);
    if (hoverConn && draft.active) {
      const inst = byId.get(hoverConn.inst);
      const mesh = inst && meshOf(inst);
      const W = solved.world.get(hoverConn.inst);
      if (mesh && W) {
        const pts = mesh.connectors.map((c) => new THREE.Vector3(...c.origin).applyMatrix4(W));
        const dots = new THREE.Points(
          new THREE.BufferGeometry().setFromPoints(pts),
          new THREE.PointsMaterial({ color: 0x2b6fdb, size: 7, sizeAttenuation: false, depthTest: false, transparent: true, opacity: 0.8 }),
        );
        dots.renderOrder = 12;
        g.add(dots);
      }
      show(hoverConn, 0x9dbdf3);
    }
    const scale = () => {
      const s = viewer.pixelSize() * 45;
      for (const t of triads) t.matrix.copy(t.userData.base).multiply(new THREE.Matrix4().makeScale(s, s, s));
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
  }, [viewer, draft, hoverConn, solved, conn, byId, meshOf]);

  // ---------- viewport interaction: connector picking and dragging ----------
  const nearestConn = (instId: string, point: THREE.Vector3, normal: THREE.Vector3 | null, faceIndex: number, object: THREE.Mesh): Connector | null => {
    const inst = byId.get(instId);
    const mesh = inst && meshOf(inst);
    const W = solvedRef.current.world.get(instId);
    if (!mesh || !W) return null;
    const face = faceOfTriangle(mesh, faceIndex);
    void object;
    const local = point.clone().applyMatrix4(W.clone().invert());
    const nLocal = normal ? normal.clone().transformDirection(W.clone().invert()) : null;
    let best: Connector | null = null, bs = Infinity;
    for (const c of mesh.connectors) {
      let s = local.distanceTo(new THREE.Vector3(...c.origin));
      if (c.face !== undefined && c.face === face) s -= 1e6; // the clicked face's own connector wins
      if (nLocal && nLocal.dot(new THREE.Vector3(...c.z)) > 0.7) s -= 12;
      if (s < bs) { bs = s; best = c; }
    }
    return best;
  };

  // kept outside the effect: the effect re-runs while dragging (instances change) and must not lose the drag
  const dragRef = useRef<{ move: (e: PointerEvent) => void; started: boolean; locked?: string } | null>(null);
  useEffect(() => {
    viewer.interaction = {
      hover(e) {
        const d = draftRef.current;
        const hit = viewer.hitBody(e);
        if (d?.active) {
          const c = hit && nearestConn(hit.bodyId, hit.point, hit.normal, hit.faceIndex, hit.object);
          setHoverConn(hit && c ? { inst: hit.bodyId, conn: c.id } : null);
          viewer.setCursor(hit ? 'crosshair' : '');
        } else viewer.setCursor(hit ? 'pointer' : '');
      },
      leave() {
        setHoverConn(null);
      },
      click(e) {
        const d = draftRef.current;
        if (!d) return false;
        if (!d.active) return true;
        const hit = viewer.hitBody(e);
        const c = hit && nearestConn(hit.bodyId, hit.point, hit.normal, hit.faceIndex, hit.object);
        if (!hit || !c) return true;
        const other = d.m[d.active === 'a' ? 'b' : 'a'];
        if (other?.inst === hit.bodyId) {
          p.onToast('Pick a mate connector on a different part');
          return true;
        }
        const m = { ...d.m, [d.active]: { inst: hit.bodyId, conn: c.id } };
        setDraft({ ...d, m, active: !m.a?.inst ? 'a' : !m.b?.inst ? 'b' : null });
        setHoverConn(null);
        return true;
      },
      down(e) {
        if (draftRef.current) return false;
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
    return () => {
      viewer.interaction = null;
      viewer.setCursor('');
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewer, byId, meshOf]);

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
            if (q) setMate({ u: +(u0 + sign * (q.x - p0.x)).toFixed(3), v: +(w0 + sign * (q.y - p0.y)).toFixed(3) });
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

  // ---------- inserting ----------
  const placementOffset = (count: number) => {
    if (!count) return new THREE.Matrix4();
    const box = new THREE.Box3();
    for (const o of objects) box.expandByObject(o.object);
    return box.isEmpty() ? new THREE.Matrix4() : new THREE.Matrix4().makeTranslation(box.max.x + 30, 0, 0);
  };

  const insertParts = (list: PartInfo[], keepLayout: boolean, a?: Assembly) => {
    const base = a ?? asm;
    const offset = placementOffset(base.instances.length);
    const names = base.instances.map((i) => i.name);
    const added: Instance[] = [];
    let shift = 0;
    for (const part of list) {
      let n = 1;
      while (names.includes(`${part.name} <${n}>`)) n++;
      names.push(`${part.name} <${n}>`);
      let T = offset.clone();
      if (!keepLayout && part.mesh) {
        // lay separate parts out along X so they do not overlap
        const bb = new THREE.Box3().setFromArray(part.mesh.vertices);
        T = new THREE.Matrix4().makeTranslation(shift - bb.min.x, 0, 0).premultiply(offset);
        shift += bb.max.x - bb.min.x + 20;
      }
      added.push({ id: uid('i'), name: `${part.name} <${n}>`, source: part.source, fixed: base.instances.length === 0 && added.length === 0, T: T.toArray() });
    }
    return { ...base, instances: [...base.instances, ...added] };
  };

  const importFiles = async (files: FileList | File[]) => {
    for (const file of Array.from(files)) {
      if (!/\.(step|stp)$/i.test(file.name)) {
        p.onToast(`${file.name} is not a STEP file (.step or .stp)`);
        continue;
      }
      setImporting(file.name);
      try {
        const meshes = await kernel.importStep(await file.arrayBuffer(), file.name);
        const id = uid('imp');
        await storeImport(id, meshes);
        const name = file.name.replace(/\.(step|stp)$/i, '');
        const infos: PartInfo[] = meshes.map((m) => ({ source: { kind: 'import', file: id, part: m.id }, name: m.name, mesh: m }));
        p.commitDoc((d) => {
          const imports = [...d.imports, { id, name, fileName: file.name, parts: meshes.map((m) => ({ id: m.id, name: m.name })) }];
          return withAsm((a) => insertParts(infos, true, a))({ ...d, imports });
        });
        p.onToast(`Imported ${file.name}: ${meshes.length} part${meshes.length === 1 ? '' : 's'}`);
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

  useEffect(() => {
    p.onHint(importing ? `Importing ${importing}…` : draft?.active ? 'Hover a part to see its mate connectors, then click one.' : 'Drag a part to move it along its free mate. Drop STEP files here to import them.');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [importing, draft?.active]);
  useEffect(() => () => p.onHint(''), []); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------- mates ----------
  const newMate = (type: MateType) => {
    if (draft) return;
    setInserting(false);
    const lim = DOF_LIMITS[type];
    const sel = selected.filter((id) => byId.has(id));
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
    void sel;
    setDraft({ m, isNew: true, active: 'a' });
  };
  const editMate = (id: string) => {
    const m = asm.mates.find((x) => x.id === id);
    if (m && !draft) setDraft({ m: structuredClone(m), isNew: false, active: null });
  };
  const acceptMate = () => {
    const d = draftRef.current;
    if (!d || !d.m.a?.inst || !d.m.b?.inst) return;
    commitAsm((a) => bake({ ...a, mates: d.isNew ? [...a.mates, d.m] : a.mates.map((m) => (m.id === d.m.id ? d.m : m)) }, solvedRef.current));
    if (solvedRef.current.status.get(d.m.id) === 'conflict') p.onToast(`${d.m.name} is over-constrained`);
    setDraft(null);
    setHoverConn(null);
  };
  const updMate = (patch: Partial<Mate>) => setDraft((d) => (d ? { ...d, m: { ...d.m, ...patch } } : d));

  // ---------- fix / group / delete ----------
  const toggleFix = (ids: string[]) => {
    if (!ids.length) return p.onToast('Select parts to fix or unfix');
    const fix = ids.some((id) => !byId.get(id)?.fixed);
    commitAsm((a) => bake({ ...a, instances: a.instances.map((i) => (ids.includes(i.id) ? { ...i, fixed: fix } : i)) }, solvedRef.current));
  };
  const makeGroup = () => {
    const ids = selected.filter((id) => byId.has(id));
    if (ids.length < 2) return p.onToast('Select two or more parts to group (Shift+click)');
    const W0inv = solved.world.get(ids[0])!.clone().invert();
    const rel: Record<string, number[]> = {};
    for (const id of ids.slice(1)) rel[id] = W0inv.clone().multiply(solved.world.get(id)!).toArray();
    const g: Group = { id: uid('g'), name: nextName('Group', asm.groups.map((x) => x.name)), members: ids, rel };
    commitAsm((a) => bake({ ...a, groups: [...a.groups, g] }, solvedRef.current));
  };
  const deleteInstances = (ids: string[]) => {
    setSelected((s) => s.filter((x) => !ids.includes(x)));
    commitAsm((a) => ({
      ...a,
      instances: a.instances.filter((i) => !ids.includes(i.id)),
      mates: a.mates.filter((m) => !ids.includes(m.a.inst) && !ids.includes(m.b.inst)),
      groups: a.groups.map((g) => ({ ...g, members: g.members.filter((x) => !ids.includes(x)) })).filter((g) => g.members.length > 1),
    }));
  };

  // ---------- keyboard ----------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('input, select, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
      if (draftRef.current) {
        if (e.key === 'Enter') { e.preventDefault(); acceptMate(); }
        if (e.key === 'Escape') { e.preventDefault(); setDraft(null); setHoverConn(null); }
        return;
      }
      if (e.key === 'Escape' && inserting) setInserting(false);
      if ((e.key === 'i' || e.key === 'I') && !e.shiftKey) { e.preventDefault(); setInserting(true); }
      if (e.key === 'Delete' && selected.length) deleteInstances(selected);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // ---------- toolbar ----------
  const busy = !!draft;
  const tools: ToolDef[][] = [
    [
      { id: 'insert', label: 'Insert', icon: 'insert', shortcut: 'I', active: inserting, disabled: busy, onClick: () => setInserting((v) => !v) },
      { id: 'import', label: 'Import STEP', icon: 'importStep', disabled: busy || !!importing, onClick: () => fileInput.current?.click() },
    ],
    [
      { id: 'mateConnector', label: 'Mate connector', icon: 'mateConnector', soon: true },
      { id: 'fastened', label: 'Fastened', icon: 'fastened', active: draft?.m.type === 'fastened', disabled: busy, onClick: () => newMate('fastened') },
      { id: 'slider', label: 'Slider (linear)', icon: 'slider', active: draft?.m.type === 'slider', disabled: busy, onClick: () => newMate('slider') },
      { id: 'planar', label: 'Planar', icon: 'planar', active: draft?.m.type === 'planar', disabled: busy, onClick: () => newMate('planar') },
    ],
    [
      { id: 'fix', label: 'Fix', icon: 'fix', disabled: busy || !selected.length, onClick: () => toggleFix(selected) },
      { id: 'group', label: 'Group', icon: 'group', disabled: busy || selected.length < 2, onClick: makeGroup },
    ],
  ];

  // ---------- panel ----------
  const [filter, setFilter] = useState('');
  const [renaming, setRenaming] = useState<string | null>(null);
  const q = filter.trim().toLowerCase();
  const match = (s: string) => !q || s.toLowerCase().includes(q);
  const instName = (id: string) => byId.get(id)?.name ?? 'Missing';
  const connName = (ref: { inst: string; conn: string }) => {
    const c = ref.inst ? conn(ref.inst, ref.conn) : undefined;
    return ref.inst ? `${instName(ref.inst)}: ${c?.name ?? 'missing connector'}` : null;
  };

  let dialog: React.ReactNode = null;
  if (draft) {
    const m = draft.m;
    const lim = DOF_LIMITS[m.type];
    const st = solved.status.get(m.id);
    const pick = (k: 'a' | 'b', label: string) => (
      <button className={'fd-pick' + (draft.active === k ? ' on' : '')} onClick={() => setDraft({ ...draft, active: k })}>
        <span><i className="swatch" style={{ background: k === 'a' ? '#f0c75e' : '#7fa9ee' }} />{label}</span>
        <span className="v">{connName(m[k]) ?? (draft.active === k ? 'Click a mate connector on a part' : 'Not selected')}</span>
      </button>
    );
    dialog = (
      <DialogFrame
        icon={m.type}
        name={m.name}
        onName={(name) => updMate({ name })}
        canOk={!!m.a.inst && !!m.b.inst}
        onOk={acceptMate}
        onCancel={() => { setDraft(null); setHoverConn(null); }}
        error={st === 'conflict' ? 'This mate fights another mate or a fixed part. It will be flagged as an error.' : undefined}
      >
        <Segmented<MateType>
          value={m.type}
          options={[['fastened', 'Fastened'], ['slider', 'Slider'], ['planar', 'Planar'], ['revolute', 'Revolute']]}
          onChange={(type) => {
            const l = DOF_LIMITS[type];
            updMate({ type, value: 0, u: 0, v: 0, ...(l ? { min: l.min, max: l.max } : {}), name: /^(Fastened|Slider|Planar|Revolute) \d+$/.test(m.name) ? nextName(MATE_LABEL[type], asm.mates.map((x) => x.name)) : m.name });
          }}
        />
        {pick('a', 'First connector')}
        {pick('b', 'Second connector (this part moves)')}
        <div className="fd-row">
          <button className={'btn small' + (m.flip ? ' on' : '')} onClick={() => updMate({ flip: !m.flip })}>{icons.flip} Flip</button>
          <button className="btn small" onClick={() => updMate({ rot90: ((m.rot90 || 0) + 1) % 4 })}>{icons.rotate} Rotate 90°{m.rot90 ? ` (${m.rot90 * 90}°)` : ''}</button>
        </div>
        {lim && <NumberField label={lim.label} unit={lim.unit} value={round(m.value)} onChange={(value) => updMate({ value: clampMate(m, value) })} />}
        {m.type === 'planar' && (
          <>
            <NumberField label="In-plane X" unit="mm" value={round(m.u || 0)} onChange={(u) => updMate({ u })} />
            <NumberField label="In-plane Y" unit="mm" value={round(m.v || 0)} onChange={(v) => updMate({ v })} />
            <NumberField label="Rotation" unit="deg" value={round(m.value)} onChange={(value) => updMate({ value })} />
          </>
        )}
        <div className="fd-note">
          {!m.a.inst || !m.b.inst
            ? 'Hover a part to see its mate connectors (face centres and hole centres), then click one. The part that is not fixed moves.'
            : MATE_DOF[m.type]
              ? 'Drag the moving part after accepting to try the motion.'
              : 'Use Flip or Rotate 90° if the part lands the wrong way round.'}
        </div>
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
                  <button className="link-btn" onClick={() => commitAsm((a) => insertParts(g.parts.filter((x) => x.mesh), g.kind === 'import', a))}>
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
                  onClick={() => commitAsm((a) => insertParts([part], false, a))}
                  title="Insert one instance"
                >
                  {icons.part}
                  <span>{part.name}</span>
                  <span className="plus">{icons.plus}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
      </div>
    );
  }

  const panel = p.panelEl
    ? createPortal(
        <>
          <div className="feature-panel">
            <Filter value={filter} onChange={setFilter} />
            <div className="fl-scroll">
              <Section title="Instances" count={asm.instances.length}>
                {asm.instances.length === 0 && <div className="fl-empty">Empty assembly. Use Insert (I) or drop a STEP file on the view.</div>}
                {asm.instances.filter((i) => match(i.name)).map((inst) => (
                  <div
                    key={inst.id}
                    className={'fl-row' + (selected.includes(inst.id) ? ' selected' : '') + (meshOf(inst) ? '' : ' hidden-item')}
                    onClick={(e) => setSelected((s) => (e.shiftKey || e.ctrlKey || e.metaKey ? (s.includes(inst.id) ? s.filter((x) => x !== inst.id) : [...s, inst.id]) : [inst.id]))}
                    onDoubleClick={() => setRenaming(inst.id)}
                    title={meshOf(inst) ? 'Double-click to rename' : 'Its part is missing or still building'}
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
                    <span className="fl-sub">{dofLabel(solved, inst)}</span>
                    <span className="fl-actions">
                      <button title={inst.fixed ? 'Unfix' : 'Fix'} onClick={(e) => { e.stopPropagation(); toggleFix([inst.id]); }}>{icons.pin}</button>
                      <button title="Delete" onClick={(e) => { e.stopPropagation(); deleteInstances([inst.id]); }}>{icons.trash}</button>
                    </span>
                  </div>
                ))}
              </Section>
              <Section title="Mates" count={asm.mates.length}>
                {asm.mates.length === 0 && <div className="fl-empty">No mates yet. Pick Fastened, Slider or Planar in the toolbar.</div>}
                {asm.mates.filter((m) => match(m.name)).map((m) => {
                  const st = solved.status.get(m.id);
                  const bad = st === 'conflict' || st === 'invalid';
                  const lim = DOF_LIMITS[m.type];
                  return (
                    <div key={m.id} className={'fl-row mate' + (draft?.m.id === m.id ? ' selected' : '') + (m.suppressed ? ' suppressed' : '') + (bad ? ' error' : '')}
                      onDoubleClick={() => editMate(m.id)}
                      title={st === 'conflict' ? 'Over-constrained: this mate closes a loop that does not fit' : st === 'invalid' ? 'A referenced part or connector is missing' : `${instName(m.a.inst)} ↔ ${instName(m.b.inst)}`}>
                      <span className="fl-icon">{icons[m.type]}</span>
                      <span className="fl-name">{m.name}</span>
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
              {asm.groups.length > 0 && (
                <Section title="Groups" count={asm.groups.length}>
                  {asm.groups.map((g) => (
                    <div key={g.id} className={'fl-row' + (g.suppressed ? ' suppressed' : '')} title={g.members.map(instName).join(', ')}>
                      <span className="fl-icon">{icons.group}</span>
                      <span className="fl-name">{g.name}</span>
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
    </>
  );
}

const round = (v: number) => Math.round(v * 100) / 100;

function clampMate(m: Mate, v: number) {
  if (m.type === 'revolute' && (m.min ?? -180) <= -180 && (m.max ?? 180) >= 180) return ((((v + 180) % 360) + 360) % 360) - 180;
  return Math.min(m.max ?? Infinity, Math.max(m.min ?? -Infinity, v));
}

/** Mate connector triad: Z in the given colour, X and Y in grey. Scaled per frame to a constant screen size. */
function makeTriad(color: number) {
  const g = new THREE.Group();
  g.matrixAutoUpdate = false;
  const line = (to: [number, number, number], c: number) => {
    const l = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(...to)]),
      new THREE.LineBasicMaterial({ color: c, depthTest: false, transparent: true }),
    );
    l.renderOrder = 13;
    return l;
  };
  g.add(line([1, 0, 0], 0x7a8594), line([0, 0.7, 0], 0xa6afbb), line([0, 0, 1.3], color));
  const dot = new THREE.Mesh(new THREE.SphereGeometry(0.12, 12, 8), new THREE.MeshBasicMaterial({ color, depthTest: false, transparent: true }));
  dot.renderOrder = 13;
  g.add(dot);
  return g;
}
