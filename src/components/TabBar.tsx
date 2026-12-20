import { useEffect, useRef, useState } from 'react';
import { icons } from './icons';
import type { Tab } from '../model/document';

interface Props {
  tabs: Tab[];
  activeId: string;
  onActivate: (id: string) => void;
  onAdd: (kind: 'partStudio' | 'assembly') => void;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
  /** Move a tab to before position `to` (tabs.length = end). */
  onMove: (id: string, to: number) => void;
}

export function TabBar({ tabs, activeId, onActivate, onAdd, onRename, onDelete, onMove }: Props) {
  const [dropAt, setDropAt] = useState<number | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [menuOpen]);

  const commit = () => {
    if (editing && draft.trim()) onRename(editing, draft.trim());
    setEditing(null);
  };

  return (
    <nav className="tabbar">
      <div className="tab-add" ref={menuRef}>
        <button className="tab-add-btn" title="Insert new tab" onClick={() => setMenuOpen(!menuOpen)}>
          {icons.plus}
        </button>
        {menuOpen && (
          <div className="tab-menu">
            <button onClick={() => { onAdd('partStudio'); setMenuOpen(false); }}>
              {icons.partStudioTab} Create Part Studio
            </button>
            <button onClick={() => { onAdd('assembly'); setMenuOpen(false); }}>
              {icons.assemblyTab} Create Assembly
            </button>
          </div>
        )}
      </div>
      <div className="tabs" role="tablist">
        {tabs.map((t, i) => (
          <div
            key={t.id}
            draggable={editing !== t.id}
            onDragStart={(e) => e.dataTransfer.setData('application/x-robshape-tab', t.id)}
            onDragOver={(e) => {
              if (!e.dataTransfer.types.includes('application/x-robshape-tab')) return;
              e.preventDefault();
              const r = e.currentTarget.getBoundingClientRect();
              setDropAt(e.clientX < r.left + r.width / 2 ? i : i + 1);
            }}
            onDragLeave={() => setDropAt(null)}
            onDrop={(e) => {
              const id = e.dataTransfer.getData('application/x-robshape-tab');
              if (id && dropAt !== null) onMove(id, dropAt);
              setDropAt(null);
            }}
            role="tab"
            aria-selected={t.id === activeId}
            className={'tab' + (t.id === activeId ? ' active' : '') + (dropAt === i ? ' drop-before' : '') + (dropAt === i + 1 && i === tabs.length - 1 ? ' drop-after' : '')}
            onClick={() => onActivate(t.id)}
            onDoubleClick={() => { setEditing(t.id); setDraft(t.name); }}
            title="Double-click to rename, drag to reorder"
          >
            {t.kind === 'partStudio' ? icons.partStudioTab : icons.assemblyTab}
            {editing === t.id ? (
              <input
                autoFocus
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={commit}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commit();
                  if (e.key === 'Escape') setEditing(null);
                }}
              />
            ) : (
              <span>{t.name}</span>
            )}
            {tabs.length > 1 && (
              <button
                className="tab-close"
                title="Delete tab"
                onClick={(e) => { e.stopPropagation(); onDelete(t.id); }}
              >
                {icons.close}
              </button>
            )}
          </div>
        ))}
      </div>
    </nav>
  );
}
