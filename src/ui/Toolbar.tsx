import { useState } from 'react';
import { formatLength, parseInput, showLength, useUnits, useVarScope, type ParsedInput } from '../model/units';
import { createPortal } from 'react-dom';
import { icons, type IconName } from '../components/icons';
import { useShortcuts, keyFor } from '../commands/shortcuts';
import { TOOL_ALIASES, useSearchActions } from '../commands/search';

export interface ToolDef {
  id: string;
  label: string;
  icon: IconName;
  /** a fixed key (Esc, Enter); the others come from src/commands/shortcuts.ts by id */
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
  useShortcuts(); // tooltips follow changed keys
  const keyOf = (t: ToolDef) => t.shortcut ?? keyFor('tool.' + t.id);
  // every tool on the toolbar can also be run from the command search
  useSearchActions(
    'tools',
    groups.flat().filter((t) => !t.soon && t.onClick).map((t) => ({
      id: 'tool.' + t.id,
      title: t.label,
      icon: icons[t.icon],
      shortcut: keyOf(t),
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
              title={t.soon ? `${t.label}: coming soon` : keyOf(t) ? `${t.label} (${keyOf(t)})` : t.label}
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

interface FieldProps {
  label: string;
  value: number;
  min?: number;
  /** the formula behind the value, when it uses variables (#width / 2) */
  expr?: string;
  /** the field can follow variables: onChange gets the formula too, or undefined for a plain value */
  linkable?: boolean;
  onChange: (v: number, expr?: string) => void;
}

/** Number input that accepts formulas (e.g. 25/2, #count * 2) and only reports valid numbers. */
export function NumberField({ unit, ...p }: FieldProps & { unit?: string }) {
  return <NumInput {...p} text={String(p.value)} result={`${p.value}${unit ? ' ' + unit : ''}`} unit={unit} parse={(s) => parseInput(s, 'number')} />;
}

/**
 * Length input in the document's units (value and onChange are in mm). Accepts expressions and
 * any unit, e.g. 3' 6", 1/2", 25 mm, 2*1.5in, #width/2; a bare number is in the document unit.
 */
export function LengthField(p: FieldProps) {
  const units = useUnits();
  return (
    <NumInput
      {...p}
      length
      text={formatLength(p.value, units)}
      result={showLength(p.value, units)}
      unit={units === 'ft' ? undefined : units}
      parse={(s) => parseInput(s, 'length', units)}
    />
  );
}

function NumInput(p: FieldProps & { length?: boolean; text: string; result: string; unit?: string; parse: (s: string) => ParsedInput }) {
  useVarScope(); // a result shown next to a formula follows its variables
  const [error, setError] = useState<string | null>(null);
  const shown = p.expr ?? p.text;
  const commit = (el: HTMLInputElement) => {
    if (el.value.trim() === shown) { el.value = shown; setError(null); return; }
    const r = p.parse(el.value);
    const why =
      r.error ??
      (r.expr && !p.linkable ? "This field can't follow a variable yet. Type a value" : p.min !== undefined && r.value! < p.min ? `Must be ${p.min} or more` : null);
    setError(why);
    if (why) return;
    const v = +r.value!.toFixed(6);
    if (v !== p.value || r.expr !== p.expr) p.onChange(v, r.expr);
    else el.value = shown;
  };
  return (
    <label className={'fd-field' + (error ? ' bad' : '')}>
      <span>{p.label}</span>
      <span className="fd-number">
        <input
          type="text"
          inputMode={p.length ? 'text' : 'decimal'}
          defaultValue={shown}
          key={shown}
          data-formula={p.linkable ? '' : undefined}
          aria-invalid={error ? true : undefined}
          onInput={() => error && setError(null)}
          onBlur={(e) => commit(e.currentTarget)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit(e.currentTarget);
          }}
        />
        {p.expr ? <em className="fd-result">= {p.result}</em> : p.unit && <em>{p.unit}</em>}
      </span>
      {error && <span className="fd-error" role="alert">{error}. The value is still {p.result}.</span>}
    </label>
  );
}
