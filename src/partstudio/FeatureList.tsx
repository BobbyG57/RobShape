import { useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { icons } from '../components/icons';
import type { FeatureStatus } from '../kernel/types';
import { endIndex, sketchUsed, type PartStudio } from '../model/document';
import type { PlaneName } from '../viewer/Viewer';
import { Filter, Section } from '../ui/ListParts';
import { inUnits } from '../model/units';

interface Props {
  ps: PartStudio;
  status: Record<string, FeatureStatus>;
  editingId: string | null;
  parts: { id: string; name: string }[];
  selectedParts: string[];
  hiddenParts: string[];
  /** Hide or show parts; 'all' with false shows every part. */
  onSetPartsHidden: (ids: string[] | 'all', hidden: boolean) => void;
  planeVisible: Record<PlaneName, boolean>;
  onTogglePlane: (p: PlaneName) => void;
  onHoverPlane: (p: PlaneName | null) => void;
  onSelectPart: (id: string, additive: boolean) => void;
  /** Export the selected parts (or all parts) as STEP; null while an export runs. */
  onExportStep: (() => void) | null;
  onEdit: (featureId: string) => void;
  onToggleSuppress: (featureId: string) => void;
  onToggleShow: (featureId: string) => void;
  onDelete: (featureId: string) => void;
  /** Move the rollback bar to just before feature index i (features.length = end). */
  onRollback: (index: number) => void;
  /** Right-click menus, opened by the Part Studio. */
  onFeatureMenu: (e: MouseEvent, featureId: string) => void;
  onPartMenu: (e: MouseEvent, partId: string) => void;
  onPlaneMenu: (e: MouseEvent, plane: PlaneName) => void;
  /** Feature being renamed in place (from the menu); onRename(id, null) cancels. */
  renamingId: string | null;
  onRename: (featureId: string, name: string | null) => void;
}

/** Calls fn with the native event and stops the browser's own menu. */
const menu = (fn: (e: MouseEvent) => void) => (e: ReactMouseEvent) => {
  e.preventDefault();
  e.stopPropagation();
  fn(e.nativeEvent);
};

const PLANES: PlaneName[] = ['Top', 'Front', 'Right'];

export function FeatureList(p: Props) {
  const [filter, setFilter] = useState('');
  const [dragOver, setDragOver] = useState<number | null>(null);
  const q = filter.trim().toLowerCase();
  const match = (s: string) => !q || s.toLowerCase().includes(q);
  const end = endIndex(p.ps);

  const rollbackBar = (
    <div
      key="rollback"
      className="rollback-bar"
      draggable
      title="Drag onto a feature to roll the history back to it"
      onDragStart={(e) => e.dataTransfer.setData('text/plain', 'rollback')}
      onDragEnd={() => setDragOver(null)}
    >
      <span>Rollback bar</span>
    </div>
  );

  const rows: ReactNode[] = [];
  p.ps.features.forEach((f, i) => {
    if (i === end) rows.push(rollbackBar);
    if (!match(f.name)) return;
    const st = p.status[f.id];
    const err = st && !st.ok ? inUnits(st.error) ?? '' : '';
    const warn = st?.ok ? st.warning : '';
    const used = f.type === 'sketch' && sketchUsed(p.ps.features, f.id);
    rows.push(
      <div
        key={f.id}
        className={
          'fl-row feature' +
          (p.editingId === f.id ? ' selected' : '') +
          (f.suppressed ? ' suppressed' : '') +
          (i >= end ? ' rolled-back' : '') +
          (err ? ' error' : '') +
          (dragOver === i ? ' drop-target' : '')
        }
        onDoubleClick={() => p.renamingId !== f.id && p.onEdit(f.id)}
        onContextMenu={menu((e) => p.onFeatureMenu(e, f.id))}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(i);
        }}
        onDragLeave={() => setDragOver(null)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(null);
          p.onRollback(i + 1);
        }}
        title={err || warn || `${f.name}: double-click to edit, right-click for more`}
      >
        <span className="fl-icon">{icons[f.type]}</span>
        {p.renamingId === f.id ? (
          <input
            className="fl-rename"
            autoFocus
            defaultValue={f.name}
            onFocus={(e) => e.currentTarget.select()}
            onBlur={(e) => {
              const name = e.currentTarget.value.trim();
              p.onRename(f.id, name && name !== f.name ? name : null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
              if (e.key === 'Escape') p.onRename(f.id, null);
            }}
          />
        ) : (
          <span className="fl-name">{f.name}</span>
        )}
        {err && <span className="fl-err" aria-label="Error">!</span>}
        {warn && <span className="fl-err warn" aria-label="Warning">!</span>}
        <span className="fl-actions">
          <button title="Edit" onClick={(e) => { e.stopPropagation(); p.onEdit(f.id); }}>{icons.edit}</button>
          {used && (
            <button title={f.type === 'sketch' && f.show ? 'Hide sketch' : 'Show sketch'} onClick={(e) => { e.stopPropagation(); p.onToggleShow(f.id); }}>
              {f.type === 'sketch' && f.show ? icons.eye : icons.eyeOff}
            </button>
          )}
          <button title={f.suppressed ? 'Unsuppress' : 'Suppress'} onClick={(e) => { e.stopPropagation(); p.onToggleSuppress(f.id); }}>
            {f.suppressed ? icons.eyeOff : icons.eye}
          </button>
          <button title="Delete" onClick={(e) => { e.stopPropagation(); p.onDelete(f.id); }}>{icons.trash}</button>
        </span>
      </div>,
    );
  });
  if (end >= p.ps.features.length) rows.push(rollbackBar);

  return (
    <div className="feature-panel">
      <Filter value={filter} onChange={setFilter} />
      <div className="fl-scroll">
        <Section title="Features" count={p.ps.features.length}>
          <Section title="Default geometry" defaultOpen={false}>
            <div className="fl-row">
              <span className="fl-icon">{icons.origin}</span>
              <span className="fl-name">Origin</span>
            </div>
            {PLANES.map((pl) => (
              <div
                key={pl}
                className={'fl-row' + (p.planeVisible[pl] ? '' : ' hidden-item')}
                onMouseEnter={() => p.onHoverPlane(pl)}
                onContextMenu={menu((e) => p.onPlaneMenu(e, pl))}
                onMouseLeave={() => p.onHoverPlane(null)}
              >
                <span className="fl-icon">{icons.plane}</span>
                <span className="fl-name">{pl}</span>
                <span className="fl-actions always">
                  <button title={p.planeVisible[pl] ? 'Hide' : 'Show'} onClick={() => p.onTogglePlane(pl)}>
                    {p.planeVisible[pl] ? icons.eye : icons.eyeOff}
                  </button>
                </span>
              </div>
            ))}
          </Section>
          {rows}
          {p.ps.features.length === 0 && <div className="fl-empty">No features yet. Start with Sketch, or double-click a plane.</div>}
          {end < p.ps.features.length && (
            <button className="link-btn" onClick={() => p.onRollback(p.ps.features.length)}>
              Roll to end
            </button>
          )}
        </Section>
      </div>
      <div className="fl-parts">
        <Section title="Parts" count={p.parts.length}>
          {p.parts.length === 0 && <div className="fl-empty">No parts</div>}
          {p.parts.filter((part) => match(part.name)).map((part) => {
            const hidden = p.hiddenParts.includes(part.id);
            // the eye acts on every selected part when this one is among them
            const ids = p.selectedParts.includes(part.id) ? p.selectedParts : [part.id];
            return (
              <div
                key={part.id}
                className={'fl-row' + (p.selectedParts.includes(part.id) ? ' selected' : '') + (hidden ? ' hidden-item' : '')}
                onClick={(e) => p.onSelectPart(part.id, e.shiftKey || e.ctrlKey || e.metaKey)}
                onContextMenu={menu((e) => p.onPartMenu(e, part.id))}
                title="Right-click for more"
              >
                <span className="fl-icon">{icons.part}</span>
                <span className="fl-name">{part.name}</span>
                <span className="fl-actions always">
                  <button
                    title={hidden ? 'Show' : 'Hide'}
                    onClick={(e) => {
                      e.stopPropagation();
                      p.onSetPartsHidden(ids, !hidden);
                    }}
                  >
                    {hidden ? icons.eyeOff : icons.eye}
                  </button>
                </span>
              </div>
            );
          })}
          {p.parts.some((part) => p.hiddenParts.includes(part.id)) && (
            <button className="link-btn" onClick={() => p.onSetPartsHidden('all', false)}>
              {icons.eye} Show all parts
            </button>
          )}
          {p.parts.length > 0 && (
            <button className="link-btn" disabled={!p.onExportStep} onClick={() => p.onExportStep?.()} title="Download a STEP file (mm) of these parts">
              {icons.download} {!p.onExportStep ? 'Exporting…' : p.selectedParts.length ? `Export ${p.selectedParts.length} selected as STEP` : 'Export all parts as STEP'}
            </button>
          )}
        </Section>
      </div>
    </div>
  );
}
