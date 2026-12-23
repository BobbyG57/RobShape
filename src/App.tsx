import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { TopBar } from './components/TopBar';
import { VersionsButton } from './components/Versions';
import { Viewport } from './components/Viewport';
import { TabBar } from './components/TabBar';
import { icons } from './components/icons';
import type { Viewer } from './viewer/Viewer';
import { kernel } from './kernel/client';
import type { KernelState } from './kernel/types';
import {
  emptyAssembly,
  emptyPartStudio,
  nextName,
  sourceKey,
  type PartStudio,
  type RsDocument,
  type Tab,
} from './model/document';
import { useHistory } from './model/history';
import { DOC_FILE_ACCEPT, downloadDocFile, openDocFile } from './model/docFile';
import { scheduleBackup } from './model/backup';
import { COMMANDS, describeCommands, runCommand, searchCommands } from './commands/commands';
import { currentActions, useSearchActions, type SearchAction } from './commands/search';
import { actionsFor, keyFor, keyPressed, useShortcuts, withKey } from './commands/shortcuts';
import { ShortcutsDialog } from './ui/ShortcutsDialog';
import { CommandSearch } from './ui/CommandSearch';
import { blankDocument, createDoc, loadDoc, loadLibrary, markOpened, saveDoc, setThumb } from './model/library';
import { ONLINE } from './model/hooks';
import { closeOnline, openOnline, useEditing } from './cloud/editing';
import { startOnline } from './cloud/sync';
import { ViewOnlyBanner } from './cloud/ui';
import { Home } from './home/Home';
import { LENGTH_UNITS, rememberUnits, setUnits, setVarScope, type LengthUnit } from './model/units';
import { evaluateVariables, refreshVariables } from './model/variables';
import { VariablesPanel } from './ui/VariablesPanel';
import { VariableSuggest } from './ui/VariableSuggest';
import { useInsertableParts } from './model/useParts';
import { PartStudioEditor } from './partstudio/PartStudioEditor';
import { AssemblyEditor } from './assembly/AssemblyEditor';
import { updateMateRefs } from './assembly/mateRefs';
import { importOnshapeBundle, importStepAsTabs, readBundleFile, type BundleImport } from './onshape/importBundle';
import { BusyDialog, OnshapeDialog, ProblemsDialog } from './onshape/ImportDialogs';

/** Address routing: #/documents (home, optionally ?folder=) or #/d/<document id>. */
const docIdFromHash = () => /^#\/d\/([\w-]+)/.exec(location.hash)?.[1] ?? null;
/** Files to import into a document once it opens (from the home page's Import). */
const pendingImports = new Map<string, File[]>();

if (ONLINE) void startOnline();

export default function App() {
  const [docId, setDocId] = useState(docIdFromHash);
  const [loaded, setLoaded] = useState<{ id: string; doc: RsDocument } | null>(null);
  const [missing, setMissing] = useState<string | null>(null);
  const [opening, setOpening] = useState('Opening document…');
  /** online saving: a note to show in the document opened next, and a counter that shows the document again from storage */
  const note = useRef<string | null>(null);
  const [shown, setShown] = useState(0);
  useEffect(() => {
    const on = () => setDocId(docIdFromHash());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  useEffect(() => {
    setLoaded(null);
    setMissing(null);
    setOpening('Opening document…');
    if (!docId) return;
    let live = true;
    const show = async () => {
      const doc = await loadDoc(docId);
      if (!live) return;
      if (doc) {
        setLoaded({ id: docId, doc });
        setShown((n) => n + 1);
      } else setMissing(ONLINE ? "That document isn't online or in this browser. It may have been deleted." : "That document isn't in this browser.");
    };
    loadLibrary()
      .then(() => (ONLINE ? openOnline(docId, {
        onReload: () => void show(),
        onMoved: (_from, to) => {
          note.current = 'This document was changed on another computer. Your changes are kept here, in a copy.';
          location.hash = `#/d/${to}`;
        },
      }, (s) => live && setOpening(s)) : undefined))
      .then(show)
      .catch((err) => live && setMissing(`Could not open the document: ${err instanceof Error ? err.message : err}`));
    return () => {
      live = false;
      if (ONLINE) void closeOnline(docId);
    };
  }, [docId]);

  const openDoc = useCallback((id: string, files?: File[]) => {
    if (files?.length) pendingImports.set(id, files);
    location.hash = `#/d/${id}`;
  }, []);
  const goHome = useCallback(() => {
    // back to the folder the documents page was showing, when there is one in history
    location.hash = sessionStorage.getItem('robshape.homeHash') ?? '#/documents';
  }, []);

  if (!docId) return <Home onOpen={(id, files) => { sessionStorage.setItem('robshape.homeHash', location.hash || '#/documents'); openDoc(id, files); }} />;
  if (missing)
    return (
      <div className="app-loading">
        <p>{missing}</p>
        <button className="btn primary" onClick={goHome}>Go to documents</button>
      </div>
    );
  if (!loaded || loaded.id !== docId) return <div className="app-loading">{opening}</div>;
  return <Workspace key={`${loaded.id}:${shown}`} note={note} docId={loaded.id} initial={loaded.doc} onHome={goHome} onOpenDoc={openDoc} />;
}

interface WorkspaceProps {
  docId: string;
  initial: RsDocument;
  onHome: () => void;
  onOpenDoc: (id: string) => void;
  /** a message to show once, on opening */
  note: { current: string | null };
}

function Workspace({ docId, initial, onHome, onOpenDoc, note }: WorkspaceProps) {
  // someone else is editing (online saving only): the document can be looked at but not changed
  const viewOnly = useRef(false);
  viewOnly.current = useEditing()?.mode === 'view';
  const h = useHistory<RsDocument>(initial, viewOnly);
  const { doc } = h;
  const [activeId, setActiveId] = useState(doc.tabs[0].id);
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const [toolbarEl, setToolbarEl] = useState<HTMLDivElement | null>(null);
  const [panelEl, setPanelEl] = useState<HTMLElement | null>(null);
  const [hint, setHint] = useState('');
  const [toast, setToast] = useState<string | null>(null);
  const [kstate, setKstate] = useState<KernelState>(kernel.state);
  const [pendingDelete, setPendingDelete] = useState<Tab | null>(null);
  const openInput = useRef<HTMLInputElement>(null);
  const importInput = useRef<HTMLInputElement>(null);
  const [onshapeHelp, setOnshapeHelp] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [problems, setProblems] = useState<{ title: string; list: string[] } | null>(null);

  useEffect(() => kernel.subscribe(setKstate), []);

  // autosave to IndexedDB, with a thumbnail of the view for the documents page
  const viewerRef = useRef<Viewer | null>(null);
  viewerRef.current = viewer;
  const savedJson = useRef(JSON.stringify(initial));
  useEffect(() => {
    if (doc === initial) return;
    const t = setTimeout(() => {
      // editors re-sync derived data on open; only a real change counts as modified
      const json = JSON.stringify(doc);
      if (json === savedJson.current) return;
      savedJson.current = json;
      saveDoc(docId, doc, { thumb: viewerRef.current?.snapshot() ?? undefined }).then(() => scheduleBackup(docId));
    }, 400);
    return () => clearTimeout(t);
  }, [doc, docId, initial]);
  useEffect(() => {
    markOpened(docId);
    document.title = `${initial.name} - RobShape`;
    // a fresh thumbnail once the model has had time to build, and again when leaving
    const t = setTimeout(() => { if (viewOnly.current) return; const s = viewerRef.current?.snapshot(); if (s) setThumb(docId, s); }, 4000);
    return () => {
      clearTimeout(t);
      if (viewOnly.current) return;
      const s = viewerRef.current?.snapshot();
      if (s) setThumb(docId, s);
      document.title = 'RobShape';
    };
  }, [docId, initial.name]);

  const active = doc.tabs.find((t) => t.id === activeId) ?? doc.tabs[0];
  const studiosKey = JSON.stringify(doc.tabs.filter((t) => t.kind === 'partStudio'));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const studios = useMemo(() => doc.tabs.filter((t): t is PartStudio => t.kind === 'partStudio'), [studiosKey]);
  const parts = useInsertableParts(studios, doc.imports);

  const toastTimer = useRef(0);
  const showToast = useCallback((s: string) => {
    setToast(s);
    clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3600);
  }, []);

  useEffect(() => {
    if (note.current) showToast(note.current);
    note.current = null;
  }, [note, showToast]);

  const { mutate, checkpoint, undo, redo } = h;
  // every change goes through here, so numbers with formulas always match the variables
  const commitRaw = h.commit;
  const commit = useCallback((fn: (d: RsDocument) => RsDocument) => commitRaw((d) => refreshVariables(fn(d))), [commitRaw]);
  const [showVars, setShowVars] = useState(false);
  useLayoutEffect(() => setVarScope(evaluateVariables(doc.variables ?? []).scope), [doc.variables]);
  // Mates follow their parts: after a Part Studio rebuild, find every mate's connector again and keep its new
  // id and signature (no undo step). Runs in every tab, so mates are up to date before their assembly is opened.
  useEffect(() => {
    const next = updateMateRefs(doc, (i) => parts.byKey.get(sourceKey(i.source)));
    if (next) mutate((d) => (d === doc ? next : d));
  }, [doc, parts, mutate]);
  // the document's length unit drives every input and label (src/model/units.ts)
  useLayoutEffect(() => setUnits(doc.units), [doc.units]);
  const commitStudio = useMemo(() => {
    const id = active.id;
    return (fn: (t: PartStudio) => PartStudio) =>
      commit((d) => ({ ...d, tabs: d.tabs.map((t) => (t.id === id && t.kind === 'partStudio' ? fn(t) : t)) }));
  }, [commit, active.id]);
  const syncStudio = useMemo(() => {
    const id = active.id;
    return (fn: (t: PartStudio) => PartStudio) =>
      mutate((d) => ({ ...d, tabs: d.tabs.map((t) => (t.id === id && t.kind === 'partStudio' ? fn(t) : t)) }));
  }, [mutate, active.id]);

  // ---- tabs ----
  const addTab = (kind: 'partStudio' | 'assembly') => {
    const names = doc.tabs.map((t) => t.name);
    const tab = kind === 'partStudio' ? emptyPartStudio(nextName('Part Studio', names)) : emptyAssembly(nextName('Assembly', names));
    commit((d) => ({ ...d, tabs: [...d.tabs, tab] }));
    setActiveId(tab.id);
  };
  const deleteTab = (id: string) => {
    setPendingDelete(null);
    commit((d) => ({
      ...d,
      tabs: d.tabs
        .filter((t) => t.id !== id)
        .map((t) => {
          if (t.kind !== 'assembly') return t;
          // Drop instances of a deleted Part Studio and the mates and groups that used them.
          const instances = t.instances.filter((i) => !(i.source.kind === 'studio' && i.source.tab === id));
          const keep = new Set(instances.map((i) => i.id));
          return {
            ...t,
            instances,
            mates: t.mates.filter((m) => keep.has(m.a.inst) && keep.has(m.b.inst)),
            groups: t.groups.map((g) => ({ ...g, members: g.members.filter((x) => keep.has(x)) })).filter((g) => g.members.length > 1),
          };
        }),
    }));
    if (id === active.id) setActiveId(doc.tabs.find((t) => t.id !== id)!.id);
  };
  const duplicateTab = (id: string) => {
    const src = doc.tabs.find((t) => t.id === id);
    if (!src) return;
    const fresh = src.kind === 'partStudio' ? emptyPartStudio('') : emptyAssembly('');
    const names = doc.tabs.map((t) => t.name);
    const base = `${src.name} copy`;
    const copy: Tab = { ...structuredClone(src), id: fresh.id, name: names.includes(base) ? nextName(base, names) : base };
    commit((d) => {
      const tabs = [...d.tabs];
      tabs.splice(tabs.findIndex((t) => t.id === id) + 1, 0, copy);
      return { ...d, tabs };
    });
    setActiveId(copy.id);
  };
  const moveTab = (id: string, to: number) =>
    commit((d) => {
      const tabs = [...d.tabs];
      const from = tabs.findIndex((t) => t.id === id);
      const [t] = tabs.splice(from, 1);
      tabs.splice(to > from ? to - 1 : to, 0, t);
      return { ...d, tabs };
    });

  // ---- document file ----
  const download = async () => {
    try {
      await downloadDocFile(docId, docRef.current);
    } catch (err) {
      showToast(`Could not save the file: ${err instanceof Error ? err.message : err}`);
    }
  };
  const open = async (file: File) => {
    try {
      onOpenDoc(await openDocFile(file, await currentFolder()));
    } catch (err) {
      showToast(`Could not open ${file.name}: ${err instanceof Error ? err.message : err}`);
    }
  };
  // ---- importing: STEP files and Onshape exports become new tabs ----
  const docRef = useRef(doc);
  docRef.current = doc;
  const partsRef = useRef(parts);
  partsRef.current = parts;

  // The command layer in the browser console, for scripting and for Claude driving the app:
  //   robshape.help()  robshape.search('bevel')  robshape.run('part.extrude', {depth: 25})  robshape.doc()
  // Each run is one undo step. Commands chain without waiting for a render (`latest`).
  const latest = useRef<RsDocument | null>(null);
  useEffect(() => { latest.current = null; }, [doc]);
  useEffect(() => {
    const api = {
      help: () => describeCommands(),
      commands: () => COMMANDS.map(({ run: _run, ...c }) => c),
      search: (q: string) => searchCommands(q).map((c) => `${c.id}  ${c.title}`),
      doc: () => structuredClone(latest.current ?? docRef.current),
      run: (id: string, args: Record<string, unknown> = {}) => {
        if (viewOnly.current) throw new Error('This document is view only: someone else is editing it');
        const names = [...partsRef.current.byKey.values()].flatMap((p) => (p.source.kind === 'studio' ? [{ tab: p.source.tab, id: p.source.part, name: p.name }] : []));
        const res = runCommand(latest.current ?? docRef.current, id, args, names);
        latest.current = res.doc;
        commit(() => res.doc);
        return res.created ?? { ok: true };
      },
    };
    (window as unknown as { robshape?: typeof api }).robshape = api;
    return () => { delete (window as unknown as { robshape?: typeof api }).robshape; };
  }, [commit]);
  const importFiles = async (files: File[], dropBlankTabs = false) => {
    setOnshapeHelp(false);
    for (const file of files) {
      try {
        let r: BundleImport;
        if (/\.robshape$/i.test(file.name)) {
          await open(file);
          continue;
        }
        if (/\.(step|stp)$/i.test(file.name)) {
          setBusy(`Reading ${file.name}…`);
          r = await importStepAsTabs(file, docRef.current);
        } else if (/\.(gz|json)$/i.test(file.name)) {
          setBusy(`Reading ${file.name}…`);
          const bundle = await readBundleFile(file);
          r = await importOnshapeBundle(bundle, docRef.current, setBusy);
        } else {
          showToast(`${file.name}: choose a STEP file or an Onshape export (.robshape-onshape.gz)`);
          continue;
        }
        if (dropBlankTabs) {
          // a new document made for this import: drop its empty starting tabs
          const blank = new Set(docRef.current.tabs.filter(isEmptyTab).map((t) => t.id));
          commit((d) => {
            const next = r.apply(d);
            const tabs = next.tabs.filter((t) => !(blank.has(t.id) && isEmptyTab(t)));
            return tabs.length ? { ...next, tabs } : next;
          });
          dropBlankTabs = false;
        } else commit(r.apply);
        if (r.firstTab) setActiveId(r.firstTab);
        showToast(r.summary);
        if (r.problems.length) setProblems({ title: r.summary, list: r.problems });
      } catch (err) {
        showToast(`Could not import ${file.name}: ${err instanceof Error ? err.message : err}`);
      } finally {
        setBusy(null);
      }
    }
  };

  const currentFolder = async () => (await loadLibrary()).docs.find((m) => m.id === docId)?.folder ?? null;
  const newDocument = async () => onOpenDoc(await createDoc(blankDocument('Untitled document'), await currentFolder()));

  // files chosen on the documents page's Import, once the kernel is up
  const pendingDone = useRef(false);
  useEffect(() => {
    if (pendingDone.current || kstate.phase !== 'ready') return;
    pendingDone.current = true;
    const files = pendingImports.get(docId);
    pendingImports.delete(docId);
    if (files?.length) importFiles(files, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kstate.phase, docId]);

  // ---- command search (S or Ctrl+K) and the other shortcuts (src/commands/shortcuts.ts) ----
  useShortcuts();
  const [showKeys, setShowKeys] = useState(false);
  const closeKeys = useCallback(() => setShowKeys(false), []);
  const [searching, setSearching] = useState(false);
  const closeSearch = useCallback(() => setSearching(false), []);
  const changeUnits = (units: LengthUnit) => { rememberUnits(units); commit((d) => ({ ...d, units })); };
  useSearchActions('document', [
    { id: 'doc.variables', title: 'Variables', icon: icons.variable, aliases: ['parameters', 'equations', 'formulas'], run: () => setShowVars(true) },
    { id: 'doc.shortcuts', title: 'Keyboard shortcuts', icon: icons.keyboard, aliases: ['hotkeys', 'keys', 'key bindings', 'customize'], quiet: true, run: () => setShowKeys(true) },
    { id: 'edit.undo', title: 'Undo', icon: icons.undo, shortcut: 'Ctrl+Z', quiet: true, disabled: h.canUndo ? undefined : 'Nothing to undo', run: undo },
    { id: 'edit.redo', title: 'Redo', icon: icons.redo, shortcut: 'Ctrl+Y', quiet: true, disabled: h.canRedo ? undefined : 'Nothing to redo', run: redo },
    { id: 'tab.partStudio', title: 'Create Part Studio', icon: icons.partStudioTab, aliases: ['new part studio', 'add tab'], quiet: true, run: () => addTab('partStudio') },
    { id: 'tab.assembly', title: 'Create Assembly', icon: icons.assemblyTab, aliases: ['new assembly', 'add tab'], quiet: true, run: () => addTab('assembly') },
    ...doc.tabs.filter((t) => t.id !== active.id).map((t): SearchAction => ({ id: 'open.' + t.id, title: t.name, icon: t.kind === 'partStudio' ? icons.partStudioTab : icons.assemblyTab, aliases: [`go to ${t.name}`, `open ${t.name}`], note: 'open tab', quiet: true, run: () => setActiveId(t.id) })),
    { id: 'doc.save', title: 'Save to file (.robshape)', icon: icons.download, shortcut: 'Ctrl+S', aliases: ['download', 'export document'], quiet: true, run: () => void download() },
    { id: 'doc.open', title: 'Open document file', icon: icons.upload, aliases: ['load'], quiet: true, run: () => openInput.current?.click() },
    { id: 'doc.new', title: 'New document', icon: icons.newDoc, quiet: true, run: () => void newDocument() },
    { id: 'doc.home', title: 'Documents', icon: icons.home, aliases: ['home', 'all documents'], quiet: true, run: onHome },
    { id: 'doc.import', title: 'Import STEP or Onshape export as tabs', icon: icons.importStep, aliases: ['stp'], quiet: true, run: () => importInput.current?.click() },
    ...LENGTH_UNITS.map(([u, name]): SearchAction => ({ id: 'units.' + u, title: `Use ${name.toLowerCase()} units (${u})`, aliases: [u, 'units', u === 'mm' ? 'metric' : 'imperial'], quiet: true, disabled: (doc.units ?? 'mm') === u ? 'Already the document unit' : undefined, run: () => changeUnits(u) })),
  ]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector('.modal-scrim')) return;
      if (e.key.toLowerCase() === 'k' && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        setSearching(true);
        return;
      }
      if (e.repeat || (e.target as HTMLElement).closest('input, select, textarea')) return;
      const key = keyPressed(e);
      const ids = key ? actionsFor(key) : [];
      if (!ids.length) return;
      if (ids.includes('app.search')) { e.preventDefault(); setSearching(true); return; }
      // the one on offer now; `after` ones (a part tool listed while sketching) are for the search only
      const action = currentActions().find((a) => ids.includes(a.id) && !a.disabled && !a.after);
      if (!action) return;
      e.preventDefault();
      action.run();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // undo / redo
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('input, select, textarea')) return;
      if (!(e.ctrlKey || e.metaKey)) return;
      const k = e.key.toLowerCase();
      if (k === 's') { e.preventDefault(); void download(); }
      else if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
      else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); redo(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [undo, redo]);

  return (
    <div className="app">
      <TopBar
        docName={doc.name}
        onRename={(name) => commit((d) => ({ ...d, name }))}
        units={doc.units ?? 'mm'}
        onUnits={changeUnits}
        kernel={kstate}
        onHome={onHome}
        onNew={newDocument}
        onOpen={() => openInput.current?.click()}
        onDownload={download}
        onImport={() => importInput.current?.click()}
        onOnshape={() => setOnshapeHelp(true)}
        onShortcuts={() => setShowKeys(true)}
        versions={
          <VersionsButton
            docId={docId}
            doc={doc}
            viewOnly={viewOnly.current}
            snapshot={() => viewerRef.current?.snapshot() ?? undefined}
            onRestore={(v) => {
              commit((d) => ({ ...structuredClone(v.doc), name: d.name }));
              showToast(`Restored ${v.name}. What you had is kept as a version, and Ctrl+Z undoes the restore.`);
            }}
            onOpenCopy={async (v) => onOpenDoc(await createDoc({ ...structuredClone(v.doc), name: `${doc.name} - ${v.name}` }, await currentFolder()))}
          />
        }
      />
      <div className="toolbar" role="toolbar" aria-label={active.kind === 'partStudio' ? 'Part Studio tools' : 'Assembly tools'}>
        <button className="tool-btn icon-only" title="Undo (Ctrl+Z)" disabled={!h.canUndo} onClick={undo}>{icons.undo}</button>
        <button className="tool-btn icon-only" title="Redo (Ctrl+Y)" disabled={!h.canRedo} onClick={redo}>{icons.redo}</button>
        <div className="tool-slot" ref={setToolbarEl} />
        <button className={'tool-btn icon-only' + (showVars ? ' active' : '')} title={withKey('Variables', 'doc.variables')} aria-pressed={showVars} onClick={() => setShowVars(!showVars)}>{icons.variable}</button>
        <button className="tool-btn search-btn" title={`Search tools and commands (${[keyFor('app.search'), 'Ctrl+K'].filter(Boolean).join(' or ')})`} onClick={() => setSearching(true)}>
          {icons.filter}<span>Search tools</span><kbd>{keyFor('app.search') ?? 'Ctrl+K'}</kbd>
        </button>
      </div>
      <main className="workspace">
        <aside className="left" ref={setPanelEl} />
        <div className="viewport-wrap">
          <Viewport onReady={setViewer} scope={active.id} />
          <ViewOnlyBanner onToast={showToast} />
          {showVars && <VariablesPanel doc={doc} commit={commit} onClose={() => setShowVars(false)} />}
          {hint && <div className="vp-hint">{hint}</div>}
          {toast && <div className="toast" role="status">{toast}</div>}
          {kstate.phase !== 'ready' && (
            <div className={'kernel-banner' + (kstate.phase === 'failed' ? ' bad' : '')}>
              {kstate.phase === 'failed'
                ? `The geometry kernel could not start: ${kstate.error}`
                : 'Loading the geometry kernel (OpenCascade, about 22 MB, cached after the first visit)…'}
              {kstate.phase === 'loading' && (
                <div className="bar"><div style={{ width: kstate.total ? `${(100 * kstate.got) / kstate.total}%` : '30%' }} /></div>
              )}
            </div>
          )}
        </div>
      </main>
      <TabBar
        tabs={doc.tabs}
        activeId={active.id}
        onActivate={setActiveId}
        onAdd={addTab}
        onRename={(id, name) => commit((d) => ({ ...d, tabs: d.tabs.map((t) => (t.id === id ? { ...t, name } : t)) }))}
        onDelete={(id) => setPendingDelete(doc.tabs.find((t) => t.id === id) ?? null)}
        onMove={moveTab}
        onDuplicate={duplicateTab}
      />
      {viewer && active.kind === 'partStudio' && (
        <PartStudioEditor key={active.id} ps={active} viewer={viewer} toolbarEl={toolbarEl} panelEl={panelEl} commit={commitStudio} sync={syncStudio} onHint={setHint} onToast={showToast} />
      )}
      {viewer && active.kind === 'assembly' && (
        <AssemblyEditor
          key={active.id}
          asm={active}
          doc={doc}
          parts={parts}
          viewer={viewer}
          toolbarEl={toolbarEl}
          panelEl={panelEl}
          commitDoc={commit}
          mutateDoc={mutate}
          checkpoint={checkpoint}
          onHint={setHint}
          onToast={showToast}
          onOpenTab={setActiveId}
        />
      )}
      <input
        ref={openInput}
        type="file"
        accept={DOC_FILE_ACCEPT}
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) open(f);
          e.target.value = '';
        }}
      />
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
      <VariableSuggest />
      {searching && <CommandSearch onClose={closeSearch} />}
      {showKeys && <ShortcutsDialog onClose={closeKeys} />}
      {onshapeHelp && <OnshapeDialog onClose={() => setOnshapeHelp(false)} onChoose={() => importInput.current?.click()} />}
      {busy && <BusyDialog text={busy} />}
      {problems && <ProblemsDialog title={problems.title} problems={problems.list} onClose={() => setProblems(null)} />}
      {pendingDelete && (
        <div className="modal-scrim" onMouseDown={() => setPendingDelete(null)}>
          <div className="modal" role="alertdialog" aria-label="Delete tab" onMouseDown={(e) => e.stopPropagation()}>
            <h2>Delete "{pendingDelete.name}"?</h2>
            <p>
              {pendingDelete.kind === 'partStudio'
                ? 'Its features are removed, along with any assembly instances made from it. You can undo this.'
                : 'Its instances and mates are removed. You can undo this.'}
            </p>
            <div className="modal-actions">
              <button className="btn" autoFocus onClick={() => setPendingDelete(null)}>Cancel</button>
              <button className="btn danger" onClick={() => deleteTab(pendingDelete.id)}>Delete</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function isEmptyTab(t: Tab) {
  return t.kind === 'partStudio' ? t.features.length === 0 : t.instances.length === 0;
}
