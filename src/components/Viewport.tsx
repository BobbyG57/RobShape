import { useCallback, useEffect, useRef, useState } from 'react';
import { Viewer, type DisplayMode, type ViewName } from '../viewer/Viewer';
import { icons } from './icons';
import { useSearchActions } from '../commands/search';
import { MeasurePanel, SectionPanel } from './ViewTools';
import type { SectionDef } from '../viewer/section';

interface Props {
  onReady: (v: Viewer | null) => void;
  /** The active tab. Each tab keeps its own section view; measurements end when the tab changes. */
  scope?: string;
}

const VIEWS: { id: ViewName; label: string; key: string }[] = [
  { id: 'front', label: 'Front', key: '1' },
  { id: 'back', label: 'Back', key: '2' },
  { id: 'left', label: 'Left', key: '3' },
  { id: 'right', label: 'Right', key: '4' },
  { id: 'top', label: 'Top', key: '5' },
  { id: 'bottom', label: 'Bottom', key: '6' },
  { id: 'iso', label: 'Isometric', key: '7' },
];

const MODES: { id: DisplayMode; label: string }[] = [
  { id: 'shadedEdges', label: 'Shaded with edges' },
  { id: 'shaded', label: 'Shaded without edges' },
  { id: 'wireframe', label: 'Hidden line (edges only)' },
];

export function Viewport({ onReady, scope }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const cubeHost = useRef<HTMLDivElement>(null);
  const viewer = useRef<Viewer | null>(null);
  const [menu, setMenu] = useState<'views' | 'display' | null>(null);
  const [mode, setMode] = useState<DisplayMode>('shadedEdges');
  const [tool, setTool] = useState<'section' | 'measure' | null>(null);
  const [sectionOn, setSectionOn] = useState(false);
  const [labelLayer, setLabelLayer] = useState<HTMLDivElement | null>(null);
  const closeTool = useCallback(() => setTool(null), []);


  useEffect(() => {
    const v = new Viewer(host.current!, cubeHost.current!);
    viewer.current = v;
    if (import.meta.env.DEV) (window as unknown as { __viewer?: Viewer }).__viewer = v; // for browser tests
    onReady(v);
    // Onshape-like view shortcuts: F fits, number keys pick standard views.
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('input, select, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'f' || e.key === 'F') v.fit();
      const view = VIEWS.find((x) => x.key === e.key);
      if (view) v.setView(view.id);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      onReady(null);
      v.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // One section view per tab: remember it when leaving a tab, put it back when returning.
  // (After the effect above, so the viewer exists on first mount.)
  const sections = useRef(new Map<string, SectionDef>());
  useEffect(() => {
    const v = viewer.current;
    if (!v || scope == null) return;
    const saved = sections.current.get(scope) ?? null;
    v.setSection(saved);
    setTool(null);
    const l = (s: SectionDef | null) => {
      setSectionOn(!!s);
      if (s) sections.current.set(scope, s);
      else sections.current.delete(scope);
    };
    l(saved);
    v.sectionListeners.add(l);
    return () => void v.sectionListeners.delete(l);
  }, [scope]);

  useSearchActions('view', [
    { id: 'view.fit', title: 'Zoom to fit', icon: icons.fit, shortcut: 'F', aliases: ['zoom extents', 'fit all'], quiet: true, run: () => viewer.current?.fit() },
    ...VIEWS.map((v) => ({ id: 'view.' + v.id, title: v.label, icon: v.id === 'iso' ? icons.home : icons.viewNormal, shortcut: v.key, note: 'view', aliases: [`${v.label} view`], quiet: true, run: () => viewer.current?.setView(v.id) })),
    { id: 'view.section', title: 'Section view', icon: icons.section, aliases: ['cut view', 'cross section', 'slice view'], quiet: true, run: () => setTool('section') },
    { id: 'view.measure', title: 'Measure', icon: icons.measure, aliases: ['distance', 'ruler'], quiet: true, run: () => setTool('measure') },
    ...MODES.map((m) => ({ id: 'view.' + m.id, title: m.label, icon: icons.display, note: 'display', aliases: ['display mode'], quiet: true, run: () => { setMode(m.id); viewer.current?.setDisplayMode(m.id); } })),
  ]);

  return (
    <div className="viewport">
      <div className="viewport-host" ref={host} onMouseDown={() => setMenu(null)} />
      <div className="viewcube" ref={cubeHost} title="Click a face to look at it" />
      <div className="view-tools">
        <button title="Zoom to fit (F)" onClick={() => viewer.current?.fit()}>
          {icons.fit}
        </button>
        <button title="Isometric (7)" onClick={() => viewer.current?.setView('iso')}>
          {icons.home}
        </button>
        <button
          title={sectionOn ? 'Section view (on)' : 'Section view'}
          className={tool === 'section' || sectionOn ? 'on' : ''}
          onClick={() => setTool(tool === 'section' ? null : 'section')}
        >
          {icons.section}
        </button>
        <button title="Measure" className={tool === 'measure' ? 'on' : ''} onClick={() => setTool(tool === 'measure' ? null : 'measure')}>
          {icons.measure}
        </button>
        <div className="vt-menu-wrap">
          <button title="Named views" className={menu === 'views' ? 'on' : ''} onClick={() => setMenu(menu === 'views' ? null : 'views')}>
            {icons.menu}
          </button>
          {menu === 'views' && (
            <div className="vt-menu">
              {VIEWS.map((v) => (
                <button key={v.id} onClick={() => { viewer.current?.setView(v.id); setMenu(null); }}>
                  {v.label}
                  <kbd>{v.key}</kbd>
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="vt-menu-wrap">
          <button title="Display mode" className={menu === 'display' ? 'on' : ''} onClick={() => setMenu(menu === 'display' ? null : 'display')}>
            {icons.display}
          </button>
          {menu === 'display' && (
            <div className="vt-menu">
              {MODES.map((m) => (
                <button
                  key={m.id}
                  className={mode === m.id ? 'checked' : ''}
                  onClick={() => { setMode(m.id); viewer.current?.setDisplayMode(m.id); setMenu(null); }}
                >
                  {m.label}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
      <div className="measure-layer" ref={setLabelLayer} />
      {tool === 'section' && viewer.current && <SectionPanel viewer={viewer.current} onClose={closeTool} />}
      {tool === 'measure' && viewer.current && labelLayer && <MeasurePanel viewer={viewer.current} labelLayer={labelLayer} onClose={closeTool} />}
      <div className="mouse-hint">
        <span><b>Right drag</b> rotate</span>
        <span><b>Middle or Ctrl+right drag</b> pan</span>
        <span><b>Wheel</b> zoom</span>
        <span><b>Click</b> select</span>
        <span><b>F</b> fit</span>
      </div>
    </div>
  );
}
