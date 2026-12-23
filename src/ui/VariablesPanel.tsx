import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { icons } from '../components/icons';
import { runCommand } from '../commands/commands';
import type { RsDocument, Variable } from '../model/document';
import { formatLength, showLength, useUnits } from '../model/units';
import { evaluateVariables, variableProblems, variableUses } from '../model/variables';

/** The document's variables: add, rename, change, delete. Type #name in a dimension or feature field to use one. */
export function VariablesPanel({ doc, commit, onClose }: { doc: RsDocument; commit: (fn: (d: RsDocument) => RsDocument) => void; onClose: () => void }) {
  const units = useUnits();
  const vars = doc.variables ?? [];
  const uses = useMemo(() => variableUses(doc), [doc]);
  const problems = useMemo(() => variableProblems(doc), [doc]);
  const errors = useMemo(() => evaluateVariables(vars).errors, [vars]);
  const [error, setError] = useState<{ at: string; text: string } | null>(null);
  const [kind, setKind] = useState<Variable['kind']>('length');
  const newName = useRef<HTMLInputElement>(null);
  const newValue = useRef<HTMLInputElement>(null);

  /** Run a variable command; the message of a refused one is shown under the row. */
  const run = (at: string, id: string, args: Record<string, unknown>) => {
    try {
      const next = runCommand(doc, id, args).doc;
      commit(() => next);
      setError(null);
      return true;
    } catch (err) {
      setError({ at, text: err instanceof Error ? err.message : String(err) });
      return false;
    }
  };
  const text = (v: Variable) => v.expr ?? (v.kind === 'length' ? formatLength(v.value, units) : String(v.value));
  const shown = (v: Variable) => (v.kind === 'length' ? showLength(v.value, units) : String(v.value));
  const enter = (e: KeyboardEvent<HTMLInputElement>, was: string) => {
    if (e.key === 'Enter') e.currentTarget.blur();
    else if (e.key === 'Escape') { e.currentTarget.value = was; e.currentTarget.blur(); }
  };
  const add = () => {
    const name = newName.current!.value.trim().replace(/^#/, '');
    const value = newValue.current!.value.trim();
    if (!name) return newName.current!.focus();
    if (!value) return newValue.current!.focus();
    if (!run('new', 'var.add', { name, value, kind })) return;
    newName.current!.value = '';
    newValue.current!.value = '';
    newName.current!.focus();
  };
  const note = (at: string) => error?.at === at && <div className="var-error" role="alert">{error.text}</div>;

  return (
    <section className="var-panel" aria-label="Variables">
      <header>
        {icons.variable}
        <b>Variables</b>
        <button className="fd-cancel" title="Close" onClick={onClose}>{icons.close}</button>
      </header>
      <div className="var-rows">
        {vars.map((v) => {
          const used = uses.get(v.name.toLowerCase()) ?? [];
          const bad = errors.get(v.id);
          return (
            <div key={v.id} className="var-item">
              <div className="var-row">
                <input
                  key={'n' + v.name}
                  className="var-name"
                  aria-label={`Name of ${v.name}`}
                  defaultValue={v.name}
                  spellCheck={false}
                  onKeyDown={(e) => enter(e, v.name)}
                  onBlur={(e) => {
                    const to = e.currentTarget.value.trim().replace(/^#/, '');
                    if (to === v.name || !run(v.id, 'var.rename', { variable: v.name, to })) e.currentTarget.value = v.name;
                  }}
                />
                <span>=</span>
                <input
                  key={'v' + text(v)}
                  className="var-value"
                  aria-label={`Value of ${v.name}`}
                  data-formula={v.name}
                  defaultValue={text(v)}
                  spellCheck={false}
                  onKeyDown={(e) => enter(e, text(v))}
                  onBlur={(e) => {
                    if (e.currentTarget.value.trim() === text(v)) return setError((x) => (x?.at === v.id ? null : x));
                    if (!run(v.id, 'var.set', { variable: v.name, value: e.currentTarget.value })) e.currentTarget.value = text(v);
                  }}
                />
                <button
                  className="var-del"
                  title={used.length ? `Delete. ${used.join(', ')} will keep the size ${used.length === 1 ? 'it has' : 'they have'} now` : 'Delete'}
                  aria-label={`Delete ${v.name}`}
                  onClick={() => run(v.id, 'var.delete', { variable: v.name })}
                >
                  {icons.trash}
                </button>
              </div>
              <div className="var-note">
                {v.expr ? `= ${shown(v)}` : v.kind === 'number' ? 'number' : units === 'ft' ? 'length' : units}
                {' · '}
                <span title={used.join('\n')}>{used.length ? `used by ${used.slice(0, 2).join(', ')}${used.length > 2 ? ` and ${used.length - 2} more` : ''}` : 'not used yet'}</span>
              </div>
              {bad && <div className="var-error">{bad}. Still {shown(v)}.</div>}
              {note(v.id)}
            </div>
          );
        })}
        <div className="var-item">
          <div className="var-row">
            <input ref={newName} className="var-name" placeholder="new name" aria-label="New variable name" spellCheck={false} onKeyDown={(e) => e.key === 'Enter' && add()} />
            <span>=</span>
            <input ref={newValue} className="var-value" placeholder={kind === 'length' ? `value (${units})` : 'value'} data-formula="" aria-label="New variable value" spellCheck={false} onKeyDown={(e) => e.key === 'Enter' && add()} />
            <button className="var-del" title="Add variable" aria-label="Add variable" onClick={add}>{icons.plus}</button>
          </div>
          <label className="var-note">
            <select value={kind} onChange={(e) => setKind(e.target.value as Variable['kind'])} aria-label="New variable type">
              <option value="length">Length</option>
              <option value="number">Number or angle</option>
            </select>
          </label>
          {note('new')}
        </div>
      </div>
      {problems.map((x) => <div key={x} className="var-error">{x}</div>)}
      <footer>Type # in a sketch dimension, feature or mate field to use one, e.g. #width / 2 + 3 mm.</footer>
    </section>
  );
}
