import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { TopBar } from './components/TopBar';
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
  normalizeDocument,
  starterDocument,
  type PartStudio,
  type RsDocument,
  type Tab,
} from './model/document';
import { useHistory } from './model/history';
import { loadDocument, saveDocument } from './model/store';
import { useInsertableParts } from './model/useParts';
import { PartStudioEditor } from './partstudio/PartStudioEditor';
import { AssemblyEditor } from './assembly/AssemblyEditor';
import { importOnshapeBundle, importStepAsTabs, readBundleFile, type BundleImport } from './onshape/importBundle';
import { BusyDialog, OnshapeDialog, ProblemsDialog } from './onshape/ImportDialogs';

export default function App() {
  const [loaded, setLoaded] = useState<RsDocument | null>(null);
  useEffect(() => {
    loadDocument().then((d) => setLoaded(d ?? starterDocument()));
  }, []);
  if (!loaded) return <div className="app-loading">Opening document…</div>;
  return <Workspace initial={loaded} />;
}

function Workspace({ initial }: { initial: RsDocument }) {
  const h = useHistory<RsDocument>(initial);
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

  // autosave to IndexedDB
  useEffect(() => {
    const t = setTimeout(() => saveDocument(doc), 400);
    return () => clearTimeout(t);
  }, [doc]);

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

  const { commit, mutate, checkpoint, undo, redo, reset } = h;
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
  const download = () => {
    const blob = new Blob([JSON.stringify(doc, null, 1)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${doc.name.replace(/[^\w\- ]+/g, '_') || 'document'}.robshape.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    if (doc.imports.length) showToast('Imported STEP geometry stays in this browser. Re-import the STEP files to open this file elsewhere.');
  };
  const open = async (file: File) => {
    try {
      const d = normalizeDocument(JSON.parse(await file.text()));
      reset(d);
      setActiveId(d.tabs[0].id);
    } catch (err) {
      showToast(`Could not open ${file.name}: ${err instanceof Error ? err.message : err}`);
    }
  };
  // ---- importing: STEP files and Onshape exports become new tabs ----
  const docRef = useRef(doc);
  docRef.current = doc;
  const importFiles = async (files: File[]) => {
    setOnshapeHelp(false);
    for (const file of files) {
      try {
        let r: BundleImport;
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
        commit(r.apply);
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

  const newDocument = () => {
    const d = starterDocument();
    commit(() => d);
    setActiveId(d.tabs[0].id);
  };

  // undo / redo
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('input, select, textarea')) return;
      if (!(e.ctrlKey || e.metaKey)) return;
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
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
        kernel={kstate}
        onNew={newDocument}
        onOpen={() => openInput.current?.click()}
        onDownload={download}
        onImport={() => importInput.current?.click()}
        onOnshape={() => setOnshapeHelp(true)}
      />
      <div className="toolbar" role="toolbar" aria-label={active.kind === 'partStudio' ? 'Part Studio tools' : 'Assembly tools'}>
        <button className="tool-btn icon-only" title="Undo (Ctrl+Z)" disabled={!h.canUndo} onClick={undo}>{icons.undo}</button>
        <button className="tool-btn icon-only" title="Redo (Ctrl+Y)" disabled={!h.canRedo} onClick={redo}>{icons.redo}</button>
        <div className="tool-slot" ref={setToolbarEl} />
      </div>
      <main className="workspace">
        <aside className="left" ref={setPanelEl} />
        <div className="viewport-wrap">
          <Viewport onReady={setViewer} />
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
        accept=".json,application/json"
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
        accept=".step,.stp,.gz,.json"
        multiple
        hidden
        onChange={(e) => {
          const list = Array.from(e.target.files ?? []);
          e.target.value = '';
          if (list.length) importFiles(list);
        }}
      />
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
