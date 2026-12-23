import { formatLength, parseLength, parseNumber, useUnits } from '../model/units';
import { createPortal } from 'react-dom';
import { icons, type IconName } from '../components/icons';
import { TOOL_ALIASES, useSearchActions } from '../commands/search';

export interface ToolDef {
  id: string;
  label: string;
  icon: IconName;
  shortcut?: string;
  /** Not built yet: shown so the toolbar matches the planned tool set, but disabled. */
  soon?: boolean;
  disabled?: boolean;
  active?: boolean;
  /** other words the command search finds it by; TOOL_ALIASES has the ones for tools that are not commands */
  aliases?: string[];
  /** why it is disabled, for the command search */
  why?: string;
  /** Primary-coloured button with its label always shown (e.g. Finish sketch). */
  primary?: boolean;
  onClick?: () => void;
}

/** Editor toolbar, rendered into the shared toolbar row by whichever tab is active. */
/** compact: icons only (except primary buttons), for long toolbars such as the sketch tools. */
export function Toolbar({ groups, target, compact }: { groups: ToolDef[][]; target: HTMLElement | null; compact?: boolean }) {
  // every tool on the toolbar can also be run from the command search
  useSearchActions(
    'tools',
    groups.flat().filter((t) => !t.soon && t.onClick).map((t) => ({
      id: 'tool.' + t.id,
      title: t.label,
      icon: icons[t.icon],
      shortcut: t.shortcut,
      aliases: t.aliases ?? TOOL_ALIASES[t.id],
      disabled: t.disabled ? (t.why ?? 'Not available right now') : undefined,
      run: t.onClick!,
    })),
  );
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
  /** quick fixes shown under the error */
  fixes?: { label: string; onClick: () => void }[];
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
        {p.error && (
          <div className="fd-note error">
            {p.error}
            {!!p.fixes?.length && (
              <div className="fd-fixes">
                {p.fixes.map((f) => (
                  <button key={f.label} onClick={f.onClick}>
                    {f.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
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
  return <NumInput label={label} text={String(value)} unit={unit} parse={parseNumber} prev={value} onChange={onChange} min={min} />;
}

/**
 * Length input in the document's units (value and onChange are in mm). Accepts expressions and
 * any unit, e.g. 3' 6", 1/2", 25 mm, 2*1.5in; a bare number is in the document unit.
 */
export function LengthField({ label, value, onChange, min }: { label: string; value: number; onChange: (v: number) => void; min?: number }) {
  const units = useUnits();
  return (
    <NumInput
      length
      label={label}
      text={formatLength(value, units)}
      unit={units === 'ft' ? undefined : units}
      parse={(s) => parseLength(s, units)}
      prev={value}
      onChange={onChange}
      min={min}
    />
  );
}

function NumInput(p: { length?: boolean; label: string; text: string; unit?: string; parse: (s: string) => number; prev: number; onChange: (v: number) => void; min?: number }) {
  const commit = (el: HTMLInputElement) => {
    const v = p.parse(el.value);
    if (!Number.isFinite(v) || (p.min !== undefined && v < p.min)) {
      el.value = p.text;
      return;
    }
    const r = +v.toFixed(6);
    if (r !== p.prev) p.onChange(r);
    else el.value = p.text;
  };
  return (
    <label className="fd-field">
      <span>{p.label}</span>
      <span className="fd-number">
        <input
          type="text"
          inputMode={p.length ? 'text' : 'decimal'}
          defaultValue={p.text}
          key={p.text}
          onBlur={(e) => commit(e.currentTarget)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit(e.currentTarget);
          }}
        />
        {p.unit && <em>{p.unit}</em>}
      </span>
    </label>
  );
}
