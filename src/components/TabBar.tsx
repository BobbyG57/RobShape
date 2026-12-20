import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { icons } from './icons';
import { ContextMenu, useContextMenu, type MenuItem } from '../ui/ContextMenu';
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
  /** Copy a tab next to itself. */
  onDuplicate: (id: string) => void;
}

export function TabBar({ tabs, activeId, onActivate, onAdd, onRename, onDelete, onMove, onDuplicate }: Props) {
  const ctx = useContextMenu();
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

  const createItems: MenuItem[] = [
    { label: 'Create Part Studio', icon: icons.partStudioTab, onSelect: () => onAdd('partStudio') },
    { label: 'Create Assembly', icon: icons.assemblyTab, onSelect: () => onAdd('assembly') },
  ];
  const tabMenu = (e: ReactMouseEvent, t: Tab, i: number) => {
    e.preventDefault();
    e.stopPropagation();
    ctx.open(e, [
      { label: 'Rename', icon: icons.rename, onSelect: () => { setEditing(t.id); setDraft(t.name); } },
      { label: 'Duplicate', icon: icons.duplicate, onSelect: () => onDuplicate(t.id) },
      'sep',
      { label: 'Move left', icon: <span className="ctx-arrow">←</span>, disabled: i === 0, onSelect: () => onMove(t.id, i - 1) },
      { label: 'Move right', icon: <span className="ctx-arrow">→</span>, disabled: i === tabs.length - 1, onSelect: () => onMove(t.id, i + 2) },
      'sep',
      ...createItems,
      'sep',
      { label: 'Delete', icon: icons.trash, danger: true, disabled: tabs.length < 2, onSelect: () => onDelete(t.id) },
    ], t.name);
  };

  return (
    <nav className="tabbar" onContextMenu={(e) => { e.preventDefault(); ctx.open(e, createItems); }}>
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
      <div
        className="tabs"
        role="tablist"
        // many tabs scroll sideways; a mouse wheel scrolls them too
        onWheel={(e) => { if (!e.deltaX) e.currentTarget.scrollLeft += e.deltaY; }}
      >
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
            onContextMenu={(e) => editing !== t.id && tabMenu(e, t, i)}
            title="Double-click to rename, drag to reorder, right-click for more"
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
      <ContextMenu menu={ctx.menu} onClose={ctx.close} />
    </nav>
  );
}
