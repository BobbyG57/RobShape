import { useEffect, useState } from 'react';
import { icons } from '../components/icons';
import { clashes, FIXED, keyPressed, keysOf, resetShortcuts, setShortcut, SHORTCUTS, useShortcuts, WHERE_LABEL, type Shortcut, type Where } from '../commands/shortcuts';

/** Every keyboard shortcut, by where it works. Click a key and press another to change it. */
export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  const changed = useShortcuts();
  const [q, setQ] = useState('');
  /** the action waiting for a key press */
  const [waiting, setWaiting] = useState<string | null>(null);
  /** a pressed key that something else has, waiting for a yes */
  const [taken, setTaken] = useState<{ id: string; key: string; by: Shortcut[] } | null>(null);
  const [note, setNote] = useState<{ id: string; text: string } | null>(null);

  useEffect(() => {
    // ahead of every other listener: while this is open, keys are for it alone
    const onKey = (e: KeyboardEvent) => {
      if (!waiting) {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (taken) setTaken(null); else onClose(); }
        return;
      }
      if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(e.key)) return;
      e.preventDefault();
      e.stopPropagation();
      const id = waiting;
      if (e.key === 'Escape') { setWaiting(null); setNote(null); return; }
      if (e.key === 'Backspace' || e.key === 'Delete') { setShortcut(id, ''); setWaiting(null); setNote(null); return; }
      const key = keyPressed(e);
      if (!key) { setNote({ id, text: 'Use a letter, digit or sign, with or without Shift.' }); return; }
      setWaiting(null);
      setNote(null);
      const by = keysOf(id).includes(key) ? [] : clashes(id, key);
      if (by.length) setTaken({ id, key, by });
      else if (!keysOf(id).includes(key)) setShortcut(id, key);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [waiting, taken, onClose]);

  const s = q.trim().toLowerCase();
  const rows = SHORTCUTS.filter((x) => !s || x.title.toLowerCase().includes(s) || keysOf(x.id).some((k) => k.toLowerCase() === s));
  const fixed = FIXED.filter(([k, what]) => !s || what.toLowerCase().includes(s) || k.toLowerCase().includes(s));
  const wait = (id: string) => { setTaken(null); setNote(null); setWaiting(waiting === id ? null : id); };

  const row = (x: Shortcut) => {
    const keys = keysOf(x.id);
    return (
      <div key={x.id} className="keys-item">
        <div className="keys-row">
          <span>{x.title}</span>
          {changed[x.id] !== undefined && (
            <button className="link-btn" title={x.keys.length ? `Back to ${x.keys.join(' or ')}` : 'Back to no key'} onClick={() => { setTaken(null); setShortcut(x.id, null); }}>Reset</button>
          )}
          <button className={'keys-key' + (waiting === x.id ? ' on' : '') + (keys.length ? '' : ' none')} aria-label={`Key for ${x.title}: ${keys.join(' or ') || 'none'}. Change it`} onClick={() => wait(x.id)}>
            {waiting === x.id ? 'Press a key…' : keys.length ? keys.map((k) => <kbd key={k}>{k}</kbd>) : 'None'}
          </button>
        </div>
        {waiting === x.id && <div className="keys-note">{note?.id === x.id ? note.text : `Esc keeps it as it is${keys.length ? ', Backspace removes the key' : ''}.`}</div>}
        {taken?.id === x.id && (
          <div className="keys-note" role="alert">
            {taken.key} is {taken.by.map((b) => b.title).join(' and ')}.
            <button className="btn small primary" autoFocus onClick={() => { setShortcut(taken.id, taken.key); setTaken(null); }}>Use it here instead</button>
            <button className="btn small" onClick={() => setTaken(null)}>Keep</button>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="modal-scrim" onMouseDown={onClose}>
      <div className="modal keys" role="dialog" aria-label="Keyboard shortcuts" onMouseDown={(e) => e.stopPropagation()}>
        <h2>Keyboard shortcuts</h2>
        <div className="keys-find">
          {icons.filter}
          <input autoFocus value={q} placeholder="Find a tool or a key" aria-label="Find a tool or a key" spellCheck={false} onFocus={() => setWaiting(null)} onChange={(e) => setQ(e.target.value)} />
        </div>
        <div className="keys-list">
          {(['anywhere', 'sketch', 'part', 'assembly'] as Where[]).map((w) => {
            const here = rows.filter((x) => x.where === w);
            return here.length > 0 && <section key={w}><h3>{WHERE_LABEL[w]}</h3>{here.map(row)}</section>;
          })}
          {fixed.length > 0 && (
            <section>
              <h3>Always the same</h3>
              {fixed.map(([k, what]) => <div key={k} className="keys-row"><span>{what}</span><span className="keys-fixed"><kbd>{k}</kbd></span></div>)}
            </section>
          )}
          {!rows.length && !fixed.length && <p>Nothing matches "{q.trim()}"</p>}
        </div>
        <p className="keys-foot">Click a key, then press the one you want. Saved in this browser.</p>
        <div className="modal-actions">
          <button className="btn" disabled={!Object.keys(changed).length} onClick={() => { setTaken(null); setWaiting(null); resetShortcuts(); }}>Reset all</button>
          <button className="btn primary" onClick={onClose}>Done</button>
        </div>
      </div>
    </div>
  );
}
