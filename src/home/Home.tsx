import { useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent as RMouseEvent, type ReactNode } from 'react';
import { icons } from '../components/icons';
import {
  blankDocument,
  createDoc,
  deleteForever,
  duplicateDoc,
  folderAndBelow,
  folderPath,
  renameDoc,
  updateLibrary,
  useLibrary,
  type DocMeta,
  type Folder,
  type Library,
} from '../model/library';
import { uid } from '../model/document';
import { homeIcons as hi } from './homeIcons';
import { BackupChip } from '../components/BackupChip';
import { BringInButton, DocBadge, MoveOnlineBanner, OnlineChip } from '../cloud/ui';
import { otherLock, useOnlineStatus } from '../cloud/sync';
import { isDocFile, openDocFile } from '../model/docFile';
import './home.css';

/**
 * The documents page (Onshape's "Documents" home): folders, documents, sorting, a recently
 * opened strip, search, drag to move, a right-click menu and a trash.
 */

type View = { kind: 'folder'; id: string | null } | { kind: 'recent' } | { kind: 'trash' };
type SortKey = 'name' | 'modified' | 'opened' | 'created';
type Item = { kind: 'folder'; f: Folder } | { kind: 'doc'; d: DocMeta };
const keyOf = (it: Item) => (it.kind === 'folder' ? `f:${it.f.id}` : `d:${it.d.id}`);

interface Props {
  /** open a document; files = import these into it once it opens */
  onOpen: (id: string, files?: File[]) => void;
}

const PREFS = 'robshape.home';
function loadPrefs(): { sort: SortKey; dir: 1 | -1; layout: 'list' | 'grid' } {
  try {
    return { sort: 'modified', dir: -1, layout: 'list', ...JSON.parse(localStorage.getItem(PREFS) ?? '{}') };
  } catch {
    return { sort: 'modified', dir: -1, layout: 'list' };
  }
}

export function Home({ onOpen }: Props) {
  const lib = useLibrary();
  const { email } = useOnlineStatus();
  const [view, setView] = useState<View>(() => {
    const f = new URLSearchParams(location.hash.split('?')[1] ?? '').get('folder');
    return { kind: 'folder', id: f || null };
  });
  const [prefs, setPrefs] = useState(loadPrefs);
  useEffect(() => localStorage.setItem(PREFS, JSON.stringify(prefs)), [prefs]);
  const [query, setQuery] = useState('');
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: Item[] } | null>(null);
  const [createMenu, setCreateMenu] = useState(false);
  const [dialog, setDialog] = useState<ReactNode>(null);
  const [dropOn, setDropOn] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const importInput = useRef<HTMLInputElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  // keep the folder in the address so Back from a document returns to it
  useEffect(() => {
    const h = view.kind === 'folder' && view.id ? `#/documents?folder=${view.id}` : '#/documents';
    if (location.hash !== h) history.replaceState(null, '', h);
  }, [view]);

  // a folder that was deleted (here or in another browser tab) falls back to the top level
  useEffect(() => {
    if (lib && view.kind === 'folder' && view.id && !lib.folders.some((f) => f.id === view.id)) setView({ kind: 'folder', id: null });
  }, [lib, view]);

  const currentFolder = view.kind === 'folder' ? view.id : null;

  const items: Item[] = useMemo(() => {
    if (!lib) return [];
    const q = query.trim().toLowerCase();
    let folders: Folder[] = [];
    let docs: DocMeta[];
    if (q) {
      folders = view.kind === 'trash' ? [] : lib.folders.filter((f) => f.name.toLowerCase().includes(q));
      docs = lib.docs.filter((d) => !!d.trashed === (view.kind === 'trash') && d.name.toLowerCase().includes(q));
    } else if (view.kind === 'trash') {
      docs = lib.docs.filter((d) => d.trashed);
    } else if (view.kind === 'recent') {
      docs = lib.docs.filter((d) => !d.trashed && d.opened).sort((a, b) => b.opened! - a.opened!);
      return docs.map((d) => ({ kind: 'doc', d }));
    } else {
      folders = lib.folders.filter((f) => f.parent === view.id);
      docs = lib.docs.filter((d) => !d.trashed && d.folder === view.id);
    }
    const { sort, dir } = prefs;
    const val = (x: Folder | DocMeta): string | number =>
      sort === 'name' ? x.name.toLowerCase() : sort === 'opened' ? ('opened' in x ? x.opened ?? 0 : 0) : sort === 'created' ? x.created : x.modified;
    const cmp = (a: Folder | DocMeta, b: Folder | DocMeta) => {
      const va = val(a), vb = val(b);
      const c = typeof va === 'string' ? va.localeCompare(vb as string, undefined, { numeric: true }) : va - (vb as number);
      return c * dir || a.name.localeCompare(b.name, undefined, { numeric: true });
    };
    return [
      ...folders.sort(sort === 'opened' ? (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }) : cmp).map((f): Item => ({ kind: 'folder', f })),
      ...docs.sort(cmp).map((d): Item => ({ kind: 'doc', d })),
    ];
  }, [lib, view, query, prefs]);

  const recent = useMemo(
    () => (lib ? lib.docs.filter((d) => !d.trashed && d.opened).sort((a, b) => b.opened! - a.opened!).slice(0, 8) : []),
    [lib],
  );

  // selection is cleared when the listing changes place
  useEffect(() => setSel(new Set()), [view, query]);

  const selectedItems = () => items.filter((it) => sel.has(keyOf(it)));

  // ---- actions ----
  const newDocument = () =>
    setDialog(
      <NameDialog
        title="New document"
        label="Document name"
        initial={uniqueName(lib, 'Untitled document')}
        ok="Create"
        onCancel={() => setDialog(null)}
        onOk={async (name) => {
          setDialog(null);
          const id = await createDoc(blankDocument(name), currentFolder);
          onOpen(id);
        }}
      />,
    );
  const newFolder = (parent = currentFolder) =>
    setDialog(
      <NameDialog
        title="New folder"
        label="Folder name"
        initial="New folder"
        ok="Create"
        onCancel={() => setDialog(null)}
        onOk={async (name) => {
          setDialog(null);
          const now = Date.now();
          const id = uid('fld');
          await updateLibrary((l) => void l.folders.push({ id, name, parent, created: now, modified: now }));
          if (parent) setExpanded((s) => new Set(s).add(parent));
          setSel(new Set([`f:${id}`]));
        }}
      />,
    );
  const rename = (it: Item) => {
    const busy = it.kind === 'doc' && otherLock(it.d.id);
    if (busy) return setDialog(<ConfirmDialog title={`"${it.d.name}" is being edited`} text={`${busy.you ? `You have it open on ${busy.label}` : `${busy.user} has it open`}. Rename it there, or once it is closed.`} ok="OK" onOk={() => setDialog(null)} />);
    setDialog(
      <NameDialog
        title={it.kind === 'folder' ? 'Rename folder' : 'Rename document'}
        label="Name"
        initial={it.kind === 'folder' ? it.f.name : it.d.name}
        ok="Rename"
        onCancel={() => setDialog(null)}
        onOk={async (name) => {
          setDialog(null);
          if (it.kind === 'doc') await renameDoc(it.d.id, name);
          else await updateLibrary((l) => {
            const f = l.folders.find((x) => x.id === it.f.id);
            if (f) Object.assign(f, { name, modified: Date.now() });
          });
        }}
      />,
    );
  };
  const moveItems = async (list: Item[], to: string | null) => {
    if (!lib) return;
    // a folder can't go inside itself
    const blocked = new Set<string>();
    for (const it of list) if (it.kind === 'folder') folderAndBelow(lib, it.f.id).forEach((x) => blocked.add(x));
    if (to && blocked.has(to)) return;
    const now = Date.now();
    await updateLibrary((l) => {
      for (const it of list) {
        if (it.kind === 'doc') {
          const d = l.docs.find((x) => x.id === it.d.id);
          if (d) d.folder = to;
        } else {
          const f = l.folders.find((x) => x.id === it.f.id);
          if (f) Object.assign(f, { parent: to, modified: now });
        }
      }
      const target = l.folders.find((f) => f.id === to);
      if (target) target.modified = now;
    });
  };
  const moveTo = (list: Item[]) =>
    lib &&
    setDialog(
      <MoveDialog
        lib={lib}
        items={list}
        onCancel={() => setDialog(null)}
        onOk={async (to) => {
          setDialog(null);
          await moveItems(list, to);
        }}
      />,
    );
  const trash = async (list: Item[]) => {
    if (!lib) return;
    const folders = new Set<string>();
    for (const it of list) if (it.kind === 'folder') folderAndBelow(lib, it.f.id).forEach((x) => folders.add(x));
    const docs = new Set(list.flatMap((it) => (it.kind === 'doc' ? [it.d.id] : [])));
    const now = Date.now();
    await updateLibrary((l) => {
      for (const d of l.docs) if (docs.has(d.id) || (d.folder && folders.has(d.folder) && !d.trashed)) d.trashed = now;
      l.folders = l.folders.filter((f) => !folders.has(f.id));
    });
    setSel(new Set());
  };
  const restore = async (list: Item[]) => {
    const ids = new Set(list.flatMap((it) => (it.kind === 'doc' ? [it.d.id] : [])));
    await updateLibrary((l) => {
      for (const d of l.docs) {
        if (!ids.has(d.id)) continue;
        delete d.trashed;
        if (d.folder && !l.folders.some((f) => f.id === d.folder)) d.folder = null;
      }
    });
    setSel(new Set());
  };
  const purge = (list: Item[]) => {
    const ids = list.flatMap((it) => (it.kind === 'doc' ? [it.d.id] : []));
    if (!ids.length) return;
    setDialog(
      <ConfirmDialog
        title={ids.length === 1 ? `Delete "${list[0].kind === 'doc' ? list[0].d.name : ''}" forever?` : `Delete ${ids.length} documents forever?`}
        text="This can't be undone. Imported STEP data only these documents use is removed too."
        ok="Delete forever"
        onCancel={() => setDialog(null)}
        onOk={async () => {
          setDialog(null);
          await deleteForever(ids);
          setSel(new Set());
        }}
      />,
    );
  };
  const duplicate = async (list: Item[]) => {
    for (const it of list) if (it.kind === 'doc') await duplicateDoc(it.d.id);
  };
  const openItem = (it: Item) => {
    if (it.kind === 'folder') {
      setQuery('');
      setView({ kind: 'folder', id: it.f.id });
    } else if (!it.d.trashed) onOpen(it.d.id);
  };

  const importFiles = async (files: File[]) => {
    const docs = files.filter((f) => isDocFile(f.name));
    const rest = files.filter((f) => !docs.includes(f));
    let last: string | null = null;
    for (const f of docs) {
      try {
        last = await openDocFile(f, currentFolder);
      } catch (err) {
        setDialog(<ConfirmDialog title={`Could not open ${f.name}`} text={String(err instanceof Error ? err.message : err)} ok="OK" onOk={() => setDialog(null)} />);
      }
    }
    if (rest.length) {
      const name = rest[0].name.replace(/\.robshape-onshape\.gz$|\.gz$|\.(step|stp)$/i, '');
      const id = await createDoc(blankDocument(name), currentFolder);
      onOpen(id, rest);
    } else if (last && docs.length === 1) onOpen(last);
  };

  // ---- keyboard: Delete, F2, Enter, Ctrl+A, / to search ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (dialog || t.closest('input, select, textarea')) return;
      const list = selectedItems();
      if (e.key === '/') { e.preventDefault(); searchRef.current?.focus(); }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); setSel(new Set(items.map(keyOf))); }
      else if (e.key === 'Escape') { setSel(new Set()); setMenu(null); }
      else if (!list.length) return;
      else if (e.key === 'Delete' || e.key === 'Backspace') (view.kind === 'trash' ? purge(list) : trash(list));
      else if (e.key === 'F2' && list.length === 1 && view.kind !== 'trash') rename(list[0]);
      else if (e.key === 'Enter' && list.length === 1) openItem(list[0]);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // close menus on any outside press
  useEffect(() => {
    if (!menu && !createMenu) return;
    const close = (e: MouseEvent) => {
      if ((e.target as HTMLElement).closest('.home-menu')) return;
      setMenu(null);
      setCreateMenu(false);
    };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [menu, createMenu]);

  // ---- selection and drag ----
  const clickItem = (e: RMouseEvent, it: Item) => {
    const k = keyOf(it);
    if (e.shiftKey && anchor) {
      const keys = items.map(keyOf);
      const [a, b] = [keys.indexOf(anchor), keys.indexOf(k)].sort((x, y) => x - y);
      setSel(new Set(keys.slice(a, b + 1)));
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      const s = new Set(sel);
      s.has(k) ? s.delete(k) : s.add(k);
      setSel(s);
    } else setSel(new Set([k]));
    setAnchor(k);
  };
  const contextItem = (e: RMouseEvent, it: Item) => {
    e.preventDefault();
    e.stopPropagation();
    const k = keyOf(it);
    const s = sel.has(k) ? sel : new Set([k]);
    setSel(s);
    setMenu({ x: e.clientX, y: e.clientY, items: items.filter((x) => s.has(keyOf(x))) });
  };
  const dragStart = (e: DragEvent, it: Item) => {
    const k = keyOf(it);
    const s = sel.has(k) ? sel : new Set([k]);
    setSel(s);
    e.dataTransfer.setData('application/x-robshape-items', JSON.stringify([...s]));
    e.dataTransfer.effectAllowed = 'move';
  };
  const dropProps = (target: string | null) => {
    const id = target ?? 'root';
    return {
      onDragOver: (e: DragEvent) => {
        if (!e.dataTransfer.types.includes('application/x-robshape-items')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        setDropOn(id);
      },
      onDragLeave: () => setDropOn((d) => (d === id ? null : d)),
      onDrop: (e: DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        setDropOn(null);
        const keys = new Set<string>(JSON.parse(e.dataTransfer.getData('application/x-robshape-items') || '[]'));
        if (!lib) return;
        const list: Item[] = [
          ...lib.folders.filter((f) => keys.has(`f:${f.id}`)).map((f): Item => ({ kind: 'folder', f })),
          ...lib.docs.filter((d) => keys.has(`d:${d.id}`)).map((d): Item => ({ kind: 'doc', d })),
        ].filter((it) => !(it.kind === 'folder' && it.f.id === target));
        moveItems(list, target);
      },
    };
  };

  if (!lib) return <div className="app-loading">Opening documents…</div>;

  const path = view.kind === 'folder' ? folderPath(lib, view.id) : [];
  const counts = { all: lib.docs.filter((d) => !d.trashed).length, trash: lib.docs.filter((d) => d.trashed).length };
  const title = query.trim() ? `Results for "${query.trim()}"` : view.kind === 'recent' ? 'Recently opened' : view.kind === 'trash' ? 'Trash' : null;
  const showRecentStrip = view.kind === 'folder' && view.id === null && !query.trim() && recent.length > 0;
  const sortBy = (k: SortKey) => setPrefs((p) => ({ ...p, sort: k, dir: p.sort === k ? (-p.dir as 1 | -1) : k === 'name' ? 1 : -1 }));
  const inTrash = view.kind === 'trash';

  const menuFor = (list: Item[]) => {
    const one = list.length === 1 ? list[0] : null;
    const docsOnly = list.every((it) => it.kind === 'doc');
    const act = (fn: () => void) => () => { setMenu(null); fn(); };
    if (inTrash)
      return (
        <>
          <button onClick={act(() => restore(list))}>{hi.restore} Restore</button>
          <div className="ctx-sep" />
          <button className="danger" onClick={act(() => purge(list))}>{hi.trash} Delete forever</button>
        </>
      );
    return (
      <>
        {one && <button onClick={act(() => openItem(one))}>{one.kind === 'folder' ? hi.folderOpen : hi.open} Open</button>}
        {one && <button onClick={act(() => rename(one))}>{icons.edit} Rename…<kbd>F2</kbd></button>}
        <button onClick={act(() => moveTo(list))}>{hi.move} Move to…</button>
        {docsOnly && <button onClick={act(() => duplicate(list))}>{hi.copy} Duplicate</button>}
        {one?.kind === 'folder' && <button onClick={act(() => newFolder(one.f.id))}>{hi.newFolder} New folder inside</button>}
        <div className="ctx-sep" />
        <button className="danger" onClick={act(() => trash(list))}>{hi.trash} Move to trash<kbd>Del</kbd></button>
      </>
    );
  };

  return (
    <div className="home">
      <header className="home-top">
        <div className="brand">
          {icons.logo}
          <span className="brand-name">
            Rob<b>Shape</b>
          </span>
        </div>
        <label className="home-search">
          {icons.filter}
          <input
            ref={searchRef}
            placeholder="Search documents and folders"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && (setQuery(''), (e.target as HTMLInputElement).blur())}
          />
          {query && <button title="Clear search" onClick={() => setQuery('')}>{icons.close}</button>}
        </label>
        <OnlineChip />
        <BackupChip />
        <div className="avatar" title={email ?? 'Robert'}>{(email ?? 'R')[0].toUpperCase()}</div>
      </header>

      <div className="home-body">
        <nav className="home-nav" aria-label="Documents">
          <div className="home-create home-menu">
            <button className="btn primary home-create-btn" onClick={() => setCreateMenu(!createMenu)}>
              {icons.plus} Create
            </button>
            {createMenu && (
              <div className="ctx-menu home-create-menu">
                <button onClick={() => { setCreateMenu(false); newDocument(); }}>{icons.newDoc} Document…</button>
                <button onClick={() => { setCreateMenu(false); newFolder(); }}>{hi.newFolder} Folder…</button>
                <div className="ctx-sep" />
                <button onClick={() => { setCreateMenu(false); importInput.current?.click(); }}>{icons.importStep} Import file…</button>
                <BringInButton onDone={() => setCreateMenu(false)} onMessage={(title, text) => setDialog(<ConfirmDialog title={title} text={text} ok="OK" onOk={() => setDialog(null)} />)} />
              </div>
            )}
          </div>
          <button className={'home-nav-item' + (view.kind === 'recent' ? ' on' : '')} onClick={() => { setQuery(''); setView({ kind: 'recent' }); }}>
            {hi.clock} Recently opened
          </button>
          <div
            className={'home-nav-item' + (view.kind === 'folder' && view.id === null ? ' on' : '') + (dropOn === 'root' ? ' drop' : '')}
            role="button"
            tabIndex={0}
            onClick={() => { setQuery(''); setView({ kind: 'folder', id: null }); }}
            {...dropProps(null)}
          >
            {hi.folderOpen} My documents <span className="home-count">{counts.all}</span>
          </div>
          <FolderTree
            lib={lib}
            parent={null}
            depth={1}
            active={view.kind === 'folder' ? view.id : undefined}
            expanded={expanded}
            setExpanded={setExpanded}
            dropOn={dropOn}
            dropProps={dropProps}
            onPick={(id) => { setQuery(''); setView({ kind: 'folder', id }); }}
            onContext={(e, f) => contextItem(e, { kind: 'folder', f })}
          />
          <button className={'home-nav-item' + (view.kind === 'trash' ? ' on' : '')} onClick={() => { setQuery(''); setView({ kind: 'trash' }); }}>
            {hi.trash} Trash {counts.trash > 0 && <span className="home-count">{counts.trash}</span>}
          </button>
        </nav>

        <main
          className="home-main"
          onMouseDown={(e) => { if (!(e.target as HTMLElement).closest('.home-item, .home-menu, .ctx-menu')) setSel(new Set()); }}
          onContextMenu={(e) => {
            if ((e.target as HTMLElement).closest('.home-item')) return;
            e.preventDefault();
            if (view.kind === 'folder') setMenu({ x: e.clientX, y: e.clientY, items: [] });
          }}
          onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }}
          onDrop={(e) => {
            if (!e.dataTransfer.files.length) return;
            e.preventDefault();
            importFiles(Array.from(e.dataTransfer.files));
          }}
        >
          <MoveOnlineBanner lib={lib} />
          {showRecentStrip && (
            <section className="home-recent" aria-label="Recently opened">
              <h2>Recently opened</h2>
              <div className="home-recent-row">
                {recent.map((d) => (
                  <button key={d.id} className="home-card" onClick={() => onOpen(d.id)} onContextMenu={(e) => contextItem(e, { kind: 'doc', d })} title={d.name}>
                    <Thumb d={d} />
                    <span className="home-card-name">{d.name}</span>
                    <span className="home-card-sub">Opened {ago(d.opened!)}</span>
                  </button>
                ))}
              </div>
            </section>
          )}

          <div className="home-head">
            <div className="home-crumbs">
              {title ? (
                <h1>{title}</h1>
              ) : (
                <>
                  <button className={'home-crumb' + (dropOn === 'root' ? ' drop' : '')} onClick={() => setView({ kind: 'folder', id: null })} {...dropProps(null)}>
                    My documents
                  </button>
                  {path.map((f) => (
                    <span key={f.id} className="home-crumb-wrap">
                      {icons.chevron}
                      <button className={'home-crumb' + (dropOn === f.id ? ' drop' : '')} onClick={() => setView({ kind: 'folder', id: f.id })} {...dropProps(f.id)}>
                        {f.name}
                      </button>
                    </span>
                  ))}
                </>
              )}
            </div>
            <div className="home-head-tools">
              {sel.size > 0 && (
                <span className="home-selcount">
                  {sel.size} selected
                  {inTrash ? (
                    <>
                      <button className="btn small" onClick={() => restore(selectedItems())}>{hi.restore} Restore</button>
                      <button className="btn small" onClick={() => purge(selectedItems())}>{hi.trash} Delete forever</button>
                    </>
                  ) : (
                    <>
                      <button className="btn small" onClick={() => moveTo(selectedItems())}>{hi.move} Move</button>
                      <button className="btn small" onClick={() => trash(selectedItems())}>{hi.trash} Trash</button>
                    </>
                  )}
                </span>
              )}
              {inTrash && counts.trash > 0 && sel.size === 0 && (
                <button className="btn small" onClick={() => purge(lib.docs.filter((d) => d.trashed).map((d) => ({ kind: 'doc', d })))}>Empty trash</button>
              )}
              {view.kind !== 'recent' && (
                <label className="home-sort">
                  Sort
                  <select value={prefs.sort} onChange={(e) => setPrefs((p) => ({ ...p, sort: e.target.value as SortKey, dir: e.target.value === 'name' ? 1 : -1 }))}>
                    <option value="name">Name</option>
                    <option value="modified">Last modified</option>
                    <option value="opened">Last opened</option>
                    <option value="created">Date created</option>
                  </select>
                  <button className="btn small icon" title={prefs.dir === 1 ? 'Ascending' : 'Descending'} onClick={() => setPrefs((p) => ({ ...p, dir: (-p.dir) as 1 | -1 }))}>
                    {prefs.dir === 1 ? hi.up : hi.down}
                  </button>
                </label>
              )}
              <div className="home-layout" role="group" aria-label="Layout">
                <button className={prefs.layout === 'list' ? 'on' : ''} title="List" onClick={() => setPrefs((p) => ({ ...p, layout: 'list' }))}>{hi.list}</button>
                <button className={prefs.layout === 'grid' ? 'on' : ''} title="Thumbnails" onClick={() => setPrefs((p) => ({ ...p, layout: 'grid' }))}>{hi.grid}</button>
              </div>
            </div>
          </div>

          {items.length === 0 ? (
            <div className="home-empty">
              {query.trim() ? (
                'Nothing matches that search.'
              ) : view.kind === 'trash' ? (
                'The trash is empty.'
              ) : view.kind === 'recent' ? (
                'Documents you open show up here.'
              ) : (
                <>
                  <p>This folder is empty.</p>
                  <div className="home-empty-actions">
                    <button className="btn primary" onClick={newDocument}>{icons.newDoc} New document</button>
                    <button className="btn" onClick={() => newFolder()}>{hi.newFolder} New folder</button>
                    <button className="btn" onClick={() => importInput.current?.click()}>{icons.upload} Import file</button>
                  </div>
                  <p className="home-hint">Or drop STEP files, Onshape exports or RobShape document files here.</p>
                </>
              )}
            </div>
          ) : prefs.layout === 'list' ? (
            <table className="home-table">
              <thead>
                <tr>
                  <SortTh k="name" label="Name" prefs={prefs} onSort={sortBy} disabled={view.kind === 'recent'} />
                  {(query.trim() || view.kind !== 'folder') && <th>Location</th>}
                  <SortTh k="modified" label="Modified" prefs={prefs} onSort={sortBy} disabled={view.kind === 'recent'} />
                  <SortTh k="opened" label="Last opened" prefs={prefs} onSort={sortBy} disabled={view.kind === 'recent'} />
                  {inTrash ? <th>Trashed</th> : <th>Contents</th>}
                </tr>
              </thead>
              <tbody>
                {items.map((it) => {
                  const k = keyOf(it);
                  const isF = it.kind === 'folder';
                  const where = it.kind === 'doc' ? it.d.folder : it.f.parent;
                  return (
                    <tr
                      key={k}
                      className={'home-item' + (sel.has(k) ? ' selected' : '') + (isF && dropOn === it.f.id ? ' drop' : '')}
                      draggable={!inTrash}
                      onDragStart={(e) => dragStart(e, it)}
                      onClick={(e) => clickItem(e, it)}
                      onDoubleClick={() => openItem(it)}
                      onContextMenu={(e) => contextItem(e, it)}
                      {...(isF ? dropProps(it.f.id) : {})}
                    >
                      <td className="home-name">
                        {isF ? <span className="home-ficon">{hi.folder}</span> : <Thumb d={it.d} small />}
                        <button className="home-name-btn" onClick={(e) => { if (!e.shiftKey && !e.ctrlKey && !e.metaKey) { e.stopPropagation(); openItem(it); } }}>
                          {isF ? it.f.name : it.d.name}
                        </button>
                        {!isF && <DocBadge id={it.d.id} lib={lib} />}
                      </td>
                      {(query.trim() || view.kind !== 'folder') && <td className="home-muted">{locationName(lib, where)}</td>}
                      <td className="home-muted">{ago(isF ? it.f.modified : it.d.modified)}</td>
                      <td className="home-muted">{isF ? '' : it.d.opened ? ago(it.d.opened) : 'Never'}</td>
                      <td className="home-muted">
                        {inTrash && !isF ? ago(it.d.trashed!) : isF ? folderSummary(lib, it.f.id) : docSummary(it.d)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <div className="home-grid">
              {items.map((it) => {
                const k = keyOf(it);
                const isF = it.kind === 'folder';
                return (
                  <div
                    key={k}
                    className={'home-item home-card' + (sel.has(k) ? ' selected' : '') + (isF && dropOn === it.f.id ? ' drop' : '')}
                    draggable={!inTrash}
                    onDragStart={(e) => dragStart(e, it)}
                    onClick={(e) => clickItem(e, it)}
                    onDoubleClick={() => openItem(it)}
                    onContextMenu={(e) => contextItem(e, it)}
                    title={isF ? it.f.name : it.d.name}
                    {...(isF ? dropProps(it.f.id) : {})}
                  >
                    {isF ? <div className="home-thumb folder">{hi.folderBig}</div> : <Thumb d={it.d} />}
                    <span className="home-card-name">{isF ? it.f.name : it.d.name}</span>
                    <span className="home-card-sub">{isF ? folderSummary(lib, it.f.id) : `Modified ${ago(it.d.modified)}`}</span>
                  </div>
                );
              })}
            </div>
          )}
        </main>
      </div>

      {menu && (
        <div className="ctx-menu home-menu" style={{ left: Math.min(menu.x, innerWidth - 200), top: Math.min(menu.y, innerHeight - 240) }} onContextMenu={(e) => e.preventDefault()}>
          {menu.items.length ? (
            menuFor(menu.items)
          ) : (
            <>
              <button onClick={() => { setMenu(null); newDocument(); }}>{icons.newDoc} New document…</button>
              <button onClick={() => { setMenu(null); newFolder(); }}>{hi.newFolder} New folder…</button>
              <button onClick={() => { setMenu(null); importInput.current?.click(); }}>{icons.upload} Import file…</button>
            </>
          )}
        </div>
      )}
      {dialog}
      <input
        ref={importInput}
        type="file"
        accept=".step,.stp,.gz,.json,.robshape"
        multiple
        hidden
        onChange={(e) => {
          const list = Array.from(e.target.files ?? []);
          e.target.value = '';
          if (list.length) importFiles(list);
        }}
      />
    </div>
  );
}

// ---- pieces ----

function SortTh({ k, label, prefs, onSort, disabled }: { k: SortKey; label: string; prefs: { sort: SortKey; dir: 1 | -1 }; onSort: (k: SortKey) => void; disabled?: boolean }) {
  const on = !disabled && prefs.sort === k;
  return (
    <th aria-sort={on ? (prefs.dir === 1 ? 'ascending' : 'descending') : undefined}>
      {disabled ? label : (
        <button className={'home-th' + (on ? ' on' : '')} onClick={() => onSort(k)}>
          {label}
          {on && (prefs.dir === 1 ? hi.up : hi.down)}
        </button>
      )}
    </th>
  );
}

function Thumb({ d, small }: { d: DocMeta; small?: boolean }) {
  return (
    <span className={'home-thumb' + (small ? ' small' : '')}>
      {d.thumb ? <img src={d.thumb} alt="" draggable={false} /> : <span className="home-thumb-blank">{icons.part}</span>}
    </span>
  );
}

function FolderTree(props: {
  lib: Library;
  parent: string | null;
  depth: number;
  active: string | null | undefined;
  expanded: Set<string>;
  setExpanded: (fn: (s: Set<string>) => Set<string>) => void;
  dropOn: string | null;
  dropProps: (id: string | null) => object;
  onPick: (id: string) => void;
  onContext: (e: RMouseEvent, f: Folder) => void;
}) {
  const { lib, parent, depth, active, expanded, setExpanded } = props;
  const kids = lib.folders.filter((f) => f.parent === parent).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  if (!kids.length) return null;
  return (
    <>
      {kids.map((f) => {
        const hasKids = lib.folders.some((x) => x.parent === f.id);
        // open the branch that holds the current folder
        const open = expanded.has(f.id) || (active != null && folderPath(lib, active).some((p) => p.id === f.id && p.id !== active));
        return (
          <div key={f.id}>
            <div
              className={'home-nav-item tree' + (active === f.id ? ' on' : '') + (props.dropOn === f.id ? ' drop' : '')}
              style={{ paddingLeft: 10 + depth * 14 }}
              role="button"
              tabIndex={0}
              onClick={() => props.onPick(f.id)}
              onContextMenu={(e) => props.onContext(e, f)}
              {...props.dropProps(f.id)}
            >
              <span
                className={'home-twisty' + (open ? ' open' : '') + (hasKids ? '' : ' none')}
                onClick={(e) => {
                  e.stopPropagation();
                  setExpanded((s) => {
                    const n = new Set(s);
                    open ? n.delete(f.id) : n.add(f.id);
                    return n;
                  });
                }}
              >
                {icons.chevron}
              </span>
              {hi.folder}
              <span className="home-nav-label">{f.name}</span>
            </div>
            {open && <FolderTree {...props} parent={f.id} depth={depth + 1} />}
          </div>
        );
      })}
    </>
  );
}

function NameDialog({ title, label, initial, ok, onOk, onCancel }: { title: string; label: string; initial: string; ok: string; onOk: (name: string) => void; onCancel: () => void }) {
  const [v, setV] = useState(initial);
  const name = v.trim();
  return (
    <div className="modal-scrim" onMouseDown={onCancel}>
      <form
        className="modal"
        role="dialog"
        aria-label={title}
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          if (name) onOk(name);
        }}
      >
        <h2>{title}</h2>
        <label className="home-field">
          {label}
          <input autoFocus value={v} onChange={(e) => setV(e.target.value)} onFocus={(e) => e.target.select()} onKeyDown={(e) => e.key === 'Escape' && onCancel()} />
        </label>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onCancel}>Cancel</button>
          <button type="submit" className="btn primary" disabled={!name}>{ok}</button>
        </div>
      </form>
    </div>
  );
}

function ConfirmDialog({ title, text, ok, onOk, onCancel }: { title: string; text: string; ok: string; onOk: () => void; onCancel?: () => void }) {
  return (
    <div className="modal-scrim" onMouseDown={onCancel ?? onOk}>
      <div className="modal" role="alertdialog" aria-label={title} onMouseDown={(e) => e.stopPropagation()}>
        <h2>{title}</h2>
        <p>{text}</p>
        <div className="modal-actions">
          {onCancel && <button className="btn" autoFocus onClick={onCancel}>Cancel</button>}
          <button className={'btn ' + (onCancel ? 'danger' : 'primary')} autoFocus={!onCancel} onClick={onOk}>{ok}</button>
        </div>
      </div>
    </div>
  );
}

function MoveDialog({ lib, items, onOk, onCancel }: { lib: Library; items: Item[]; onOk: (to: string | null) => void; onCancel: () => void }) {
  const [to, setTo] = useState<string | null>(null);
  const blocked = new Set<string>();
  for (const it of items) if (it.kind === 'folder') folderAndBelow(lib, it.f.id).forEach((x) => blocked.add(x));
  const rows: { f: Folder | null; depth: number }[] = [{ f: null, depth: 0 }];
  const walk = (parent: string | null, depth: number) => {
    for (const f of lib.folders.filter((x) => x.parent === parent).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))) {
      rows.push({ f, depth });
      walk(f.id, depth + 1);
    }
  };
  walk(null, 1);
  const what = items.length === 1 ? `"${items[0].kind === 'folder' ? items[0].f.name : items[0].d.name}"` : `${items.length} items`;
  return (
    <div className="modal-scrim" onMouseDown={onCancel}>
      <div className="modal" role="dialog" aria-label="Move to folder" onMouseDown={(e) => e.stopPropagation()}>
        <h2>Move {what} to…</h2>
        <div className="home-move-list" role="listbox">
          {rows.map(({ f, depth }) => {
            const id = f?.id ?? null;
            const off = id !== null && blocked.has(id);
            return (
              <button
                key={id ?? 'root'}
                role="option"
                aria-selected={to === id}
                disabled={off}
                className={to === id ? 'on' : ''}
                style={{ paddingLeft: 10 + depth * 16 }}
                onClick={() => setTo(id)}
                onDoubleClick={() => !off && onOk(id)}
              >
                {f ? hi.folder : hi.folderOpen} {f?.name ?? 'My documents'}
              </button>
            );
          })}
        </div>
        <div className="modal-actions">
          <button className="btn" onClick={onCancel}>Cancel</button>
          <button className="btn primary" onClick={() => onOk(to)}>Move</button>
        </div>
      </div>
    </div>
  );
}

// ---- text helpers ----

function uniqueName(lib: Library | null, base: string) {
  const names = new Set(lib?.docs.map((d) => d.name));
  if (!names.has(base)) return base;
  let n = 2;
  while (names.has(`${base} ${n}`)) n++;
  return `${base} ${n}`;
}

function locationName(lib: Library, folder: string | null) {
  const p = folderPath(lib, folder);
  return p.length ? p.map((f) => f.name).join(' / ') : 'My documents';
}

function folderSummary(lib: Library, id: string) {
  const docs = lib.docs.filter((d) => d.folder === id && !d.trashed).length;
  const folders = lib.folders.filter((f) => f.parent === id).length;
  const bits = [];
  if (folders) bits.push(`${folders} folder${folders > 1 ? 's' : ''}`);
  bits.push(`${docs} document${docs === 1 ? '' : 's'}`);
  return bits.join(', ');
}

function docSummary(d: DocMeta) {
  const bits = [];
  if (d.studios) bits.push(`${d.studios} Part Studio${d.studios > 1 ? 's' : ''}`);
  if (d.assemblies) bits.push(`${d.assemblies} Assembl${d.assemblies > 1 ? 'ies' : 'y'}`);
  return bits.join(', ');
}

export function ago(t: number) {
  const s = (Date.now() - t) / 1000;
  if (s < 60) return 'Just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  const d = new Date(t);
  const now = new Date();
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return `Today ${time}`;
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Yesterday ${time}`;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}
