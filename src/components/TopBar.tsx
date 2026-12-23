import { useEffect, useRef, useState, type ReactNode } from 'react';
import { icons } from './icons';
import { keyFor } from '../commands/shortcuts';
import { BackupChip } from './BackupChip';
import { useOnlineStatus } from '../cloud/sync';
import { OnlineChip } from '../cloud/ui';
import type { KernelState } from '../kernel/types';
import { LENGTH_UNITS, type LengthUnit } from '../model/units';

interface Props {
  docName: string;
  onRename: (name: string) => void;
  units: LengthUnit;
  onUnits: (u: LengthUnit) => void;
  kernel: KernelState;
  /** back to the documents page */
  onHome: () => void;
  onNew: () => void;
  onOpen: () => void;
  onDownload: () => void;
  onImport: () => void;
  onOnshape: () => void;
  onShortcuts: () => void;
  /** the version chip ("Main") and its menu */
  versions: ReactNode;
}

export function TopBar({ docName, onRename, units, onUnits, kernel, onHome, onNew, onOpen, onDownload, onImport, onOnshape, onShortcuts, versions }: Props) {
  const { email } = useOnlineStatus();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(docName);
  const [menu, setMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => !menuRef.current?.contains(e.target as Node) && setMenu(false);
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [menu]);

  const commit = () => {
    setEditing(false);
    const n = draft.trim();
    if (n) onRename(n);
    else setDraft(docName);
  };

  const mb = (n: number) => (n / 1048576).toFixed(0);
  const kstat =
    kernel.phase === 'ready' ? { cls: 'ok', text: 'Kernel ready', title: `Geometry kernel started in ${(kernel.ms / 1000).toFixed(1)} s` }
    : kernel.phase === 'failed' ? { cls: 'bad', text: 'Kernel failed', title: kernel.error }
    : { cls: 'busy', text: kernel.compiling ? 'Starting kernel…' : `Loading kernel ${mb(kernel.got)}${kernel.total ? '/' + mb(kernel.total) : ''} MB`, title: 'OpenCascade geometry kernel, about 22 MB, cached after the first visit' };

  return (
    <header className="topbar">
      <div className="docbar">
        <button className="brand brand-home" title="Documents" onClick={onHome}>
          {icons.logo}
          <span className="brand-name">
            Rob<b>Shape</b>
          </span>
        </button>
        <div className="doc-menu" ref={menuRef}>
          <button className="doc-menu-btn" title="Document menu" onClick={() => setMenu(!menu)}>{icons.menu}</button>
          {menu && (
            <div className="tab-menu doc-menu-list">
              <button onClick={() => { setMenu(false); onHome(); }}>{icons.home} Documents</button>
              <button onClick={() => { setMenu(false); onNew(); }}>{icons.newDoc} New document</button>
              <button onClick={() => { setMenu(false); onOpen(); }}>{icons.upload} Open document file…</button>
              <button onClick={() => { setMenu(false); onDownload(); }}>{icons.download} Save to file (.robshape)<span className="menu-key">Ctrl+S</span></button>
              <hr />
              <button onClick={() => { setMenu(false); onImport(); }}>{icons.importStep} Import STEP or Onshape export…</button>
              <button onClick={() => { setMenu(false); onOnshape(); }}>{icons.onshape} Import from Onshape…</button>
              <hr />
              <button onClick={() => { setMenu(false); onShortcuts(); }}>{icons.keyboard} Keyboard shortcuts<span className="menu-key">{keyFor('doc.shortcuts')}</span></button>
            </div>
          )}
        </div>
        <div className="doc-title">
          {editing ? (
            <input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commit}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commit();
                if (e.key === 'Escape') { setDraft(docName); setEditing(false); }
              }}
            />
          ) : (
            <button className="doc-name" title="Rename document" onClick={() => { setDraft(docName); setEditing(true); }}>
              {docName}
            </button>
          )}
          {versions}
        </div>
        <div className="docbar-right">
          <OnlineChip />
          <BackupChip />
          <span className={'kernel-chip ' + kstat.cls} title={kstat.title}>{kstat.text}</span>
          <select
            className="unit-chip"
            title={'Document units: what you type and read. A bare number is in this unit; you can always type another, e.g. 3\' 6", 1/2" or 25 mm.'}
            aria-label="Document units"
            value={units}
            onChange={(e) => onUnits(e.target.value as LengthUnit)}
          >
            {LENGTH_UNITS.map(([u, name]) => <option key={u} value={u} title={name}>{u}</option>)}
          </select>
          <div className="avatar" title={email ?? 'Robert'}>{(email ?? 'R')[0].toUpperCase()}</div>
        </div>
      </div>
    </header>
  );
}
