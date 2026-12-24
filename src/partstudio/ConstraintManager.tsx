// The list of everything that shapes the open sketch, in its dialog: constraints and dimensions, what each one
// acts on, and the ones in conflict. Pointing at a line shows it in the view; clicking selects it (Del removes),
// and a dimension's size can be edited from here. The sketcher holds the state; this only shows it.
import { useEffect, useRef, useState } from 'react';
import { icons } from '../components/icons';
import type { Sketcher, SketchItem } from './sketcher';

const ICON: Record<SketchItem['look'], keyof typeof icons> = {
  h: 'horizontal', v: 'vertical', coincident: 'coincident', onCurve: 'coincident', concentric: 'concentric', midpoint: 'midpoint',
  equal: 'equal', tangent: 'tangent', parallel: 'parallel', perpendicular: 'perpendicular', symmetric: 'mirror', fix: 'fix',
  angle: 'dimension', distance: 'dimension', length: 'dimension', diameter: 'dimension', radius: 'dimension',
};
type Show = 'all' | 'selection' | 'conflicts';

export function ConstraintManager({ sketcher }: { sketcher: Sketcher }) {
  const [open, setOpen] = useState(true);
  const [show, setShow] = useState<Show>('all');
  const listEl = useRef<HTMLUListElement>(null);
  // clicking a line of the list lets the geometry go; "On selection" keeps showing what was picked last
  const picked = useRef<string[]>([]);
  const now = sketcher.selectedRefs();
  if (now.length) picked.current = now;

  const all = sketcher.items();
  const lists: Record<Show, SketchItem[]> = {
    all,
    selection: all.filter((i) => i.refs.some((r) => picked.current.includes(r))),
    conflicts: all.filter((i) => i.bad),
  };
  // the conflicts are gone once they are solved, and so is their list
  const view: Show = show === 'conflicts' && !lists.conflicts.length ? 'all' : show;
  const items = lists[view];

  const selected = all.find((i) => i.selected)?.id;
  useEffect(() => {
    listEl.current?.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  }, [selected]);
  useEffect(() => () => sketcher.pointAt(null), [sketcher]);

  const tab = (id: Show, label: string) => (
    <button className={view === id ? 'on' : ''} aria-pressed={view === id} onClick={(e) => { setShow(id); e.currentTarget.blur(); }}>
      {label} {lists[id].length}
    </button>
  );
  return (
    <div className="con-list">
      <button className="con-head" aria-expanded={open} onClick={(e) => { setOpen(!open); e.currentTarget.blur(); }}>
        <span className={'chev' + (open ? ' open' : '')}>{icons.chevron}</span>
        Constraints and dimensions <em>{all.length}</em>
      </button>
      {open && all.length > 0 && (
        <div className="con-tabs">
          {tab('all', 'All')}
          {tab('selection', 'On selection')}
          {lists.conflicts.length > 0 && tab('conflicts', 'In conflict')}
        </div>
      )}
      {open && (
        <ul ref={listEl} onPointerLeave={() => sketcher.pointAt(null)}>
          {items.map((i) => (
            <li key={i.id} className={(i.selected ? 'on' : '') + (i.bad ? ' bad' : '')} onPointerEnter={() => sketcher.pointAt(i)}>
              <button
                className="con-item"
                title={`${i.title}: ${i.on}` + (i.formula ? `\n= ${i.formula}` : '') + (i.bad ? '\nIn conflict with the other red ones' : '')}
                onClick={(e) => { sketcher.selectItem(i.id, e.shiftKey); e.currentTarget.blur(); }}
              >
                {icons[ICON[i.look]]}
                <span className="t">{i.title}</span>
                <span className="w">{i.on}</span>
              </button>
              {i.value !== undefined && (
                <button className={'con-value' + (i.formula ? ' linked' : '')} title="Change" onClick={(e) => { e.currentTarget.blur(); sketcher.editItem(i.id, e); }}>{i.value}</button>
              )}
              <button className="con-del" aria-label={`Delete ${i.title}`} title="Delete" onClick={() => sketcher.removeItem(i.id)}>{icons.trash}</button>
            </li>
          ))}
          {!items.length && (
            <li className="none">{view === 'selection' ? (picked.current.length ? 'Nothing holds what you picked' : 'Pick lines, curves or points in the view') : 'None yet. Snaps while drawing add them.'}</li>
          )}
        </ul>
      )}
    </div>
  );
}
