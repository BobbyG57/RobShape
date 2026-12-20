import { createPortal } from 'react-dom';
import { icons, type IconName } from '../components/icons';

export interface ToolDef {
  id: string;
  label: string;
  icon: IconName;
  shortcut?: string;
  /** Not built yet: shown so the toolbar matches the planned tool set, but disabled. */
  soon?: boolean;
  disabled?: boolean;
  active?: boolean;
  /** Primary-coloured button with its label always shown (e.g. Finish sketch). */
  primary?: boolean;
  onClick?: () => void;
}

/** Editor toolbar, rendered into the shared toolbar row by whichever tab is active. */
/** compact: icons only (except primary buttons), for long toolbars such as the sketch tools. */
export function Toolbar({ groups, target, compact }: { groups: ToolDef[][]; target: HTMLElement | null; compact?: boolean }) {
  if (!target) return null;
  return createPortal(
    <>
      {groups.map((group, gi) => (
        <div className="tool-group" key={gi}>
          {group.map((t) => (
            <button
              key={t.id}
              className={'tool-btn' + (t.active ? ' active' : '') + (t.soon ? ' soon' : '') + (t.primary ? ' primary' : '')}
              title={t.soon ? `${t.label}: coming soon` : t.shortcut ? `${t.label} (${t.shortcut})` : t.label}
              aria-pressed={t.active || undefined}
              disabled={t.soon || t.disabled}
              onClick={t.onClick}
            >
              {icons[t.icon]}
              {!t.soon && (!compact || t.primary) && <span className="tool-label">{t.label}</span>}
            </button>
          ))}
        </div>
      ))}
    </>,
    target,
  );
}

/** Floating dialog over the feature list, like Onshape's feature dialogs. */
export function DialogFrame(p: {
  icon: IconName;
  name: string;
  onName: (n: string) => void;
  okLabel?: string;
  canOk: boolean;
  onOk: () => void;
  onCancel: () => void;
  error?: string;
  busy?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="feature-dialog" role="dialog" aria-label={p.name}>
      <div className="fd-head">
        <span className="fd-icon">{icons[p.icon]}</span>
        <input className="fd-name" value={p.name} onChange={(e) => p.onName(e.target.value)} aria-label="Name" />
        <button className="fd-ok" title={(p.okLabel ?? 'Accept') + ' (Enter)'} disabled={!p.canOk} onClick={p.onOk}>
          {icons.check}
        </button>
        <button className="fd-cancel" title="Cancel (Esc)" onClick={p.onCancel}>
          {icons.close}
        </button>
      </div>
      <div className="fd-body">
        {p.children}
        {p.busy && <div className="fd-note">Rebuilding…</div>}
        {p.error && <div className="fd-note error">{p.error}</div>}
      </div>
    </div>
  );
}

export function Segmented<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="seg" role="radiogroup">
      {options.map(([v, label]) => (
        <button key={v} role="radio" aria-checked={value === v} className={value === v ? 'on' : ''} onClick={() => onChange(v)}>
          {label}
        </button>
      ))}
    </div>
  );
}

/** Number input that accepts simple expressions (e.g. 25/2) and only reports valid numbers. */
export function NumberField({ label, value, unit, onChange, min }: { label: string; value: number; unit?: string; onChange: (v: number) => void; min?: number }) {
  return (
    <label className="fd-field">
      <span>{label}</span>
      <span className="fd-number">
        <input
          type="text"
          inputMode="decimal"
          defaultValue={String(value)}
          key={String(value)}
          onBlur={(e) => commitNum(e.currentTarget.value, onChange, min, e.currentTarget, value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commitNum(e.currentTarget.value, onChange, min, e.currentTarget, value);
          }}
        />
        {unit && <em>{unit}</em>}
      </span>
    </label>
  );
}

function commitNum(s: string, onChange: (v: number) => void, min: number | undefined, el: HTMLInputElement, prev: number) {
  const t = s.trim().replace(/(mm|deg|°)$/, '');
  let v = NaN;
  if (/^[\d\s.+\-*/()]+$/.test(t)) {
    try {
      v = Number(Function('"use strict";return (' + t + ')')());
    } catch {
      v = NaN;
    }
  }
  if (!Number.isFinite(v) || (min !== undefined && v < min)) {
    el.value = String(prev);
    return;
  }
  if (v !== prev) onChange(+v.toFixed(6));
}
