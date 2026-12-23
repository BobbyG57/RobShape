import { useEffect, useRef, useState } from 'react';
import { icons } from '../components/icons';
import { keyFor } from '../commands/shortcuts';
import { currentActions, findActions, recentIds, rememberRecent, type SearchAction } from '../commands/search';

/**
 * Command search (S or Ctrl+K): type a few letters of a tool, or another word for it, and press Enter.
 * It lists what the toolbar, view tools and menus can do at this moment (src/commands/search.ts).
 */
export function CommandSearch({ onClose }: { onClose: () => void }) {
  const [q, setQ] = useState('');
  const [recent] = useState(recentIds);
  const list = findActions(q, currentActions(), recent);
  // the row the person moved to; until then, the best match that can run
  const [moved, setMoved] = useState<number | null>(null);
  const firstOk = Math.max(0, list.findIndex((a) => !a.disabled));
  const sel = Math.min(moved ?? firstOk, list.length - 1);
  const rows = useRef<HTMLDivElement>(null);
  useEffect(() => {
    rows.current?.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  }, [sel, q]);

  const run = (a: SearchAction | undefined) => {
    if (!a || a.disabled) return;
    rememberRecent(a.id);
    onClose();
    a.run();
  };
  const step = (d: number) => list.length && setMoved((sel + d + list.length) % list.length);

  return (
    <div className="cmd-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="cmd-box" role="dialog" aria-label="Search tools and commands">
        <div className="cmd-input">
          {icons.filter}
          <input
            autoFocus
            value={q}
            placeholder="Search tools and commands"
            role="combobox"
            aria-expanded="true"
            aria-controls="cmd-list"
            aria-activedescendant={list.length ? `cmd-${sel}` : undefined}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => { setQ(e.target.value); setMoved(null); }}
            onBlur={onClose}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') step(1);
              else if (e.key === 'ArrowUp') step(-1);
              else if (e.key === 'Enter') { if (!e.nativeEvent.isComposing) run(list[sel]); }
              else if (e.key === 'Escape' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k')) onClose();
              else return;
              e.preventDefault();
              e.stopPropagation();
            }}
          />
          <kbd>Esc</kbd>
        </div>
        {/* keep focus in the box while clicking a row */}
        <div className="cmd-list" id="cmd-list" role="listbox" ref={rows} onMouseDown={(e) => e.preventDefault()}>
          {list.map((a, i) => (
            <button
              key={a.id}
              id={`cmd-${i}`}
              role="option"
              tabIndex={-1}
              aria-selected={i === sel}
              aria-disabled={!!a.disabled}
              className={(i === sel ? 'on' : '') + (a.disabled ? ' off' : '')}
              onMouseMove={() => i !== sel && setMoved(i)}
              onClick={() => run(a)}
            >
              <span className="cmd-icon">{a.icon}</span>
              <span className="cmd-title">{a.title}</span>
              <span className="cmd-note">{a.disabled ?? a.note ?? matchedAlias(q, a)}</span>
              {keyShown(a) && <kbd>{keyShown(a)}</kbd>}
            </button>
          ))}
          {!list.length && <div className="cmd-empty">Nothing matches "{q.trim()}"</div>}
        </div>
      </div>
    </div>
  );
}

/** An action's key; one listed only for the search (`after`) has none right now. */
const keyShown = (a: SearchAction) => a.shortcut ?? (a.after ? undefined : keyFor(a.id));

/** "bevel" next to Chamfer: why it is in the list when its name doesn't match. */
function matchedAlias(q: string, a: SearchAction) {
  const s = q.trim().toLowerCase();
  if (!s || a.title.toLowerCase().includes(s)) return undefined;
  return a.aliases?.find((x) => x.toLowerCase().startsWith(s)) ?? a.aliases?.find((x) => x.toLowerCase().includes(s));
}
