import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import type { Viewer } from '../viewer/Viewer';
import type { SectionDef } from '../viewer/section';
import { MeasureTool, type CircleInfo, type MeasurePoint, type MeasureState, type Measurement } from '../viewer/measure';
import { formatAngle } from '../viewer/lengthFormat';
import type { MeshPart } from '../kernel/types';
import { faceOfTriangle } from '../viewer/meshObject';
import { icons } from './icons';
import { LengthField } from '../ui/Toolbar';
import { useUnits } from '../model/units';

/** Onshape's default plane normals: Top +Z, Front -Y (seen from the front), Right +X. */
const PLANES: { id: string; normal: [number, number, number] }[] = [
  { id: 'Top', normal: [0, 0, 1] },
  { id: 'Front', normal: [0, -1, 0] },
  { id: 'Right', normal: [1, 0, 0] },
];

const round = (v: number) => Math.round(v * 1e4) / 1e4;

/** Offset range that sweeps the plane across everything shown. */
function offsetRange(viewer: Viewer, s: SectionDef): [number, number] {
  const b = viewer.contentBounds();
  if (!b) return [-100, 100];
  const n = new THREE.Vector3(...s.normal);
  const c = n.dot(b.center) - n.dot(new THREE.Vector3(...s.origin));
  const r = b.radius * 1.02;
  return [Math.min(c - r, s.offset), Math.max(c + r, s.offset)];
}

/** Section view panel: pick a default plane or click a flat face, then slide the cut through the model. */
export function SectionPanel({ viewer, onClose }: { viewer: Viewer; onClose: () => void }) {
  const [s, setS] = useState<SectionDef | null>(viewer.section);
  const [msg, setMsg] = useState('');
  useEffect(() => {
    const l = (x: SectionDef | null) => setS(x);
    viewer.sectionListeners.add(l);
    return () => void viewer.sectionListeners.delete(l);
  }, [viewer]);

  // While the panel is open, clicking a flat face puts the section plane on it.
  useEffect(() => {
    viewer.tool = {
      hover: (e) => viewer.setCursor(viewer.hitBody(e) ? 'crosshair' : ''),
      click: (e) => {
        const hit = viewer.hitBody(e);
        if (!hit) return true;
        const part = hit.object.userData.part as MeshPart | undefined;
        const face = part ? faceOfTriangle(part, hit.faceIndex) : -1;
        if (!hit.normal || (part?.faceKinds && part.faceKinds[face] !== 'PLANE')) {
          setMsg('Pick a flat face (or a default plane above).');
          return true;
        }
        const n = hit.normal.clone().normalize();
        if (n.dot(viewer.ray(e).ray.direction) > 0) n.negate(); // the face we see points at us
        setMsg('');
        viewer.setSection({ origin: hit.point.toArray().map(round) as [number, number, number], normal: n.toArray().map(round) as [number, number, number], offset: 0, source: 'Face' });
        return true;
      },
    };
    return () => {
      viewer.tool = null;
      viewer.setCursor('');
    };
  }, [viewer]);

  useUnits(); // redraw when the document unit changes
  const set = (patch: Partial<SectionDef>) => s && viewer.setSection({ ...s, ...patch });
  const range = s ? offsetRange(viewer, s) : null;
  return (
    <div className="vt-panel" role="dialog" aria-label="Section view">
      <div className="vt-panel-head">
        {icons.section}
        <b>Section view</b>
        <button className="icon-btn" title="Close (the section stays on)" onClick={onClose}>{icons.close}</button>
      </div>
      <div className="vt-panel-body">
        <div className="seg">
          {PLANES.map((p) => (
            <button
              key={p.id}
              className={s?.source === p.id ? 'on' : ''}
              onClick={() => viewer.setSection({ origin: [0, 0, 0], normal: p.normal, offset: 0, source: p.id })}
            >
              {p.id}
            </button>
          ))}
        </div>
        <p className="vt-note">{msg || (s?.source === 'Face' ? 'Cut at the picked face; a negative offset goes into the part. Click another face to move it.' : 'Or click a flat face of a part.')}</p>
        {s && range && (
          <>
            <LengthField label="Offset" value={round(s.offset)} onChange={(v) => set({ offset: v })} />
            <input
              type="range"
              className="vt-slider"
              aria-label="Offset"
              min={range[0]}
              max={range[1]}
              step={(range[1] - range[0]) / 1000 || 0.01}
              value={s.offset}
              onChange={(e) => set({ offset: round(parseFloat(e.target.value)) })}
            />
            <div className="vt-row">
              <button className="btn" title="Cut away the other side" onClick={() => set({ normal: s.normal.map((v) => -v || 0) as [number, number, number], offset: -s.offset || 0 })}>
                {icons.flip} Flip
              </button>
              <button className="btn" title="Look straight at the cut" onClick={() => viewer.animateTo(new THREE.Vector3(...s.normal), false)}>
                {icons.eye} Look at
              </button>
              <button className="btn" onClick={() => viewer.setSection(null)}>Turn off</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function Delta({ m, fmt }: { m: Measurement; fmt: Viewer['lengths'] }) {
  return (
    <>
      <div className="mr-axes">
        {(['X', 'Y', 'Z'] as const).map((a, k) => (
          <span key={a} className={'ax-' + a.toLowerCase()}>
            Δ{a} {fmt.format(Math.abs(m.delta.getComponent(k)))}
          </span>
        ))}
      </div>
      {m.faceGap != null && <div className="mr-extra">Between the parallel faces: <b>{fmt.format(m.faceGap)}</b></div>}
      {m.faceAngle != null && <div className="mr-extra">Angle between the faces: <b>{formatAngle(m.faceAngle)}</b></div>}
      {m.axisDistance != null && <div className="mr-extra">To the cylinder axis: <b>{fmt.format(m.axisDistance)}</b></div>}
    </>
  );
}

/** What a picked circle, arc or cylinder measures. */
function CircleResult({ c, fmt }: { c: CircleInfo; fmt: Viewer['lengths'] }) {
  return (
    <div className="mr-axes">
      <span>Radius {fmt.format(c.radius)}</span>
      {c.arcDeg != null && <span>Arc {formatAngle(c.arcDeg)}, length {fmt.format((c.radius * Math.PI * c.arcDeg) / 180)}</span>}
      {c.arcDeg == null && <span>Circumference {fmt.format(2 * Math.PI * c.radius)}</span>}
    </div>
  );
}

const circleName = (m: MeasurePoint) => (m.circle ? `${m.label} centre` : m.label);

/** Tape measure panel. The tool itself (snapping, lines, labels) lives in viewer/measure.ts. */
export function MeasurePanel({ viewer, labelLayer, onClose }: { viewer: Viewer; labelLayer: HTMLElement; onClose: () => void }) {
  const [st, setSt] = useState<MeasureState>({ list: [], first: null, hover: null });
  const tool = useRef<MeasureTool | null>(null);
  useEffect(() => {
    const t = new MeasureTool(viewer, labelLayer, setSt);
    tool.current = t;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || (e.target as HTMLElement).closest('input, select, textarea')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!t.cancelFirst()) onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      t.dispose();
      tool.current = null;
    };
  }, [viewer, labelLayer, onClose]);

  useUnits();
  const fmt = viewer.lengths;
  const list = [...st.list].reverse();
  return (
    <div className="vt-panel" role="dialog" aria-label="Measure">
      <div className="vt-panel-head">
        {icons.measure}
        <b>Measure</b>
        <button className="icon-btn" title="Close (Esc)" onClick={onClose}>{icons.close}</button>
      </div>
      <div className="vt-panel-body">
        <p className="vt-note">
          {st.first
            ? `First point: ${circleName(st.first)}. Click the second point, or Esc to start over.`
            : 'Click a circle, arc or cylinder for its diameter, or two points for a distance. Points snap to vertices, centres, midpoints and edges.'}
        </p>
        {list.map((m, i) => (
          <div className={'measure-result' + (i === 0 ? ' latest' : '')} key={m.id}>
            <div className="mr-top">
              <span className="mr-dist">{m.b ? fmt.format(m.distance) : `Ø ${fmt.format(m.a.circle!.radius * 2)}`}</span>
              <button className="icon-btn" title="Remove" onClick={() => tool.current?.remove(m.id)}>{icons.close}</button>
            </div>
            {m.b ? i === 0 && <Delta m={m} fmt={fmt} /> : <CircleResult c={m.a.circle!} fmt={fmt} />}
            <div className="mr-ends">{m.b ? `${circleName(m.a)} → ${circleName(m.b)}` : m.a.label}</div>
          </div>
        ))}
        {st.list.length > 1 && (
          <div className="vt-row">
            <button className="btn" onClick={() => tool.current?.clear()}>Clear all</button>
          </div>
        )}
      </div>
    </div>
  );
}
