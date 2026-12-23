import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import * as THREE from 'three';
import { getUnits, MM_PER, showLength } from '../model/units';
import type { Viewer } from '../viewer/Viewer';
import { niceStep, settle, type Handle } from './handles';

interface Props {
  viewer: Viewer;
  handle: Handle;
  /** the formula the value follows: it can't be dragged then */
  formula?: string;
  onDrag: (value: number) => void;
  onDragging: (on: boolean) => void;
  /** clicked without dragging: type the value instead */
  onType: () => void;
  onLocked: () => void;
}

const DEG = Math.PI / 180;
/** Arrows seen nearly end-on can't be dragged with any precision, so they hide. */
const END_ON = 0.2;

/** The arrow in the view that drags the edited feature's size. Drawn in screen pixels, so it is the same size at any zoom. */
export function DragHandle(p: Props) {
  const line = useRef<SVGPathElement>(null);
  const head = useRef<SVGGElement>(null);
  const label = useRef<HTMLDivElement>(null);
  const now = useRef(p);
  now.current = p;
  const drag = useRef<{ x: number; y: number; from: number; moved: boolean; turn?: { last: number; sum: number } } | null>(null);
  const { viewer } = p;
  const canvas = viewer.renderer.domElement;

  useEffect(() => {
    const draw = () => {
      const h = now.current.handle;
      let d = '', tip: [number, number], way: [number, number], shown = true;
      if (h.kind === 'arrow') {
        const at = viewer.toScreen(h.at), one = perMm(viewer, h), end = h.value * h.scale;
        tip = [at[0] + one[0] * end, at[1] + one[1] * end];
        const len = Math.hypot(...one) || 1, s = h.value < 0 ? -1 : 1;
        way = [(one[0] / len) * s, (one[1] / len) * s];
        shown = len * viewer.pixelSize() > END_ON;
        d = `M${at}L${tip}`;
      } else {
        const arm = h.at.clone().sub(h.origin);
        const spot = (deg: number) => viewer.toScreen(arm.clone().applyAxisAngle(h.axis, deg * DEG).add(h.origin));
        const n = Math.max(2, Math.ceil(Math.abs(h.value) / 6));
        for (let i = 0; i <= n; i++) d += (i ? 'L' : 'M') + spot((h.value * i) / n);
        tip = spot(h.value);
        const next = spot(h.value + (h.value < 0 ? -2 : 2)), len = Math.hypot(next[0] - tip[0], next[1] - tip[1]) || 1;
        way = [(next[0] - tip[0]) / len, (next[1] - tip[1]) / len];
        shown = Math.abs(viewer.camera.getWorldDirection(new THREE.Vector3()).dot(h.axis)) > END_ON;
      }
      line.current!.style.display = head.current!.style.display = shown ? '' : 'none';
      line.current!.setAttribute('d', d);
      head.current!.setAttribute('transform', `translate(${tip}) rotate(${Math.atan2(way[1], way[0]) / DEG})`);
      const l = label.current!;
      l.hidden = !shown || !drag.current?.moved;
      l.textContent = h.kind === 'turn' ? `${Math.abs(h.value)}°` : showLength(Math.abs(h.value) * (h.min === undefined && h.field !== 'depth' && h.value < 0 ? -1 : 1), getUnits());
      l.style.transform = `translate(${tip[0] + way[0] * 56}px, ${tip[1] + way[1] * 44}px) translate(-50%, -50%)`;
    };
    draw();
    viewer.frameListeners.add(draw);
    return () => void viewer.frameListeners.delete(draw);
  }, [viewer]);

  /** Where the pointer is round the axis, in degrees. */
  const angleAt = (e: { clientX: number; clientY: number }) => {
    const h = now.current.handle;
    if (h.kind !== 'turn') return null;
    const q = viewer.ray(e).ray.intersectPlane(new THREE.Plane().setFromNormalAndCoplanarPoint(h.axis, h.origin), new THREE.Vector3());
    if (!q) return null;
    const x = h.at.clone().sub(h.origin).normalize(), y = h.axis.clone().cross(x);
    q.sub(h.origin);
    return Math.atan2(q.dot(y), q.dot(x)) / DEG;
  };

  const down = (e: React.PointerEvent<SVGGElement>) => {
    // turning and panning can start on the arrow too
    if (e.button !== 0) { canvas.dispatchEvent(new PointerEvent('pointerdown', e.nativeEvent)); return; }
    e.preventDefault();
    e.stopPropagation();
    // a value being typed in the dialog is taken first
    (document.activeElement as HTMLElement | null)?.blur();
    const start = angleAt(e);
    drag.current = { x: e.clientX, y: e.clientY, from: now.current.handle.value, moved: false, ...(start !== null ? { turn: { last: start, sum: 0 } } : {}) };
    const move = (ev: PointerEvent) => {
      const g = drag.current;
      if (!g) return;
      const dx = ev.clientX - g.x, dy = ev.clientY - g.y;
      if (!g.moved) {
        if (Math.hypot(dx, dy) < 3) return;
        if (now.current.formula) { now.current.onLocked(); end(); return; }
        g.moved = true;
        g.from = now.current.handle.value; // after a typed value was taken
        now.current.onDragging(true);
      }
      const h = now.current.handle, fine = ev.shiftKey ? 0.1 : 1;
      let v: number;
      if (h.kind === 'arrow') {
        const one = perMm(viewer, h), mm = MM_PER[getUnits() === 'ft' ? 'in' : getUnits()];
        const raw = g.from + (dx * one[0] + dy * one[1]) / (one[0] ** 2 + one[1] ** 2) / h.scale;
        v = settle(h, raw, niceStep((viewer.pixelSize() * 5) / mm) * mm * fine);
      } else {
        const a = angleAt(ev);
        if (a === null || !g.turn) return;
        let step = a - g.turn.last;
        if (step > 180) step -= 360;
        if (step < -180) step += 360;
        g.turn.last = a;
        g.turn.sum += step;
        v = settle(h, g.from + g.turn.sum, ev.shiftKey ? 1 : 5);
      }
      if (v !== h.value) now.current.onDrag(v);
    };
    const end = () => {
      const g = drag.current;
      drag.current = null;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', end);
      window.removeEventListener('keydown', key, true);
      if (g?.moved) now.current.onDragging(false);
    };
    const up = () => { const click = drag.current && !drag.current.moved; end(); if (click) now.current.onType(); };
    // Esc puts the size back and keeps the feature open; other keys wait until the drag is over
    const key = (ev: KeyboardEvent) => {
      if (ev.key === 'Shift') return;
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.key !== 'Escape') return;
      if (drag.current?.moved) now.current.onDrag(drag.current.from);
      end();
    };
    stop.current = end;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', end);
    window.addEventListener('keydown', key, true);
  };
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);

  // drawn above the canvas, so zooming over the arrow is passed on
  const pass = (e: React.WheelEvent) => canvas.dispatchEvent(new WheelEvent('wheel', e.nativeEvent));
  return createPortal(
    <div className="drag-handle">
      <svg>
        <path ref={line} className="dh-line" />
        <g ref={head} className={'dh-head' + (p.formula ? ' locked' : '')} onPointerDown={down} onWheel={pass} onContextMenu={(e) => e.preventDefault()}>
          <title>{p.formula ? `${p.handle.label} follows ${p.formula}` : `Drag to change ${p.handle.label.toLowerCase()} (Shift for finer steps), click to type it`}</title>
          <rect x="-8" y="-13" width="44" height="26" fill="transparent" />
          <path d="M0 0H14M14 -7L28 0L14 7Z" />
        </g>
      </svg>
      <div ref={label} className="dh-label" hidden />
    </div>,
    canvas.parentElement!,
  );
}

/** Pixels on screen for 1 mm along an arrow. */
function perMm(viewer: Viewer, h: Extract<Handle, { kind: 'arrow' }>): [number, number] {
  const a = viewer.toScreen(h.at), b = viewer.toScreen(h.at.clone().add(h.dir));
  return [b[0] - a[0], b[1] - a[1]];
}
