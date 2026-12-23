import { useEffect, useRef, useState } from 'react';
import { icons } from './icons';
import type { RsDocument } from '../model/document';
import { addVersion, deleteVersion, nextVersionName, useVersions, type Version } from '../model/versions';
import { scheduleBackup } from '../model/backup';

interface Props {
  docId: string;
  doc: RsDocument;
  /** someone else is editing: versions can be opened as a new document, not added, restored or deleted */
  viewOnly?: boolean;
  /** small picture of the current view for the version list */
  snapshot: () => string | undefined;
  /** put a version's content back as the document (undoable) */
  onRestore: (v: Version) => void;
  /** open a version as a new document */
  onOpenCopy: (v: Version) => void;
}

const when = (t: number) =>
  new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });

/**
 * The "Main" chip in the top bar opens the version list: create a named version of the document as it is now,
 * restore one (the current state is kept as a version first, and Ctrl+Z undoes the restore), open one as a new
 * document, or delete one.
 */
export function VersionsButton({ docId, doc, viewOnly, snapshot, onRestore, onOpenCopy }: Props) {
  const versions = useVersions(docId) ?? [];
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const [armed, setArmed] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', esc);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', esc);
    };
  }, [open]);

  const startCreate = () => {
    setName(nextVersionName(versions));
    setDesc('');
    setCreating(true);
  };
  const create = async () => {
    const n = name.trim() || nextVersionName(versions);
    await addVersion(docId, n, doc, { description: desc.trim() || undefined, thumb: snapshot() });
    scheduleBackup(docId);
    setCreating(false);
  };
  const restore = async (v: Version) => {
    setOpen(false);
    if (JSON.stringify({ ...v.doc, name: doc.name }) !== JSON.stringify(doc)) {
      await addVersion(docId, `Before restoring ${v.name}`, doc, { thumb: snapshot(), auto: true });
    }
    onRestore(v);
    scheduleBackup(docId);
  };

  return (
    <div className="versions" ref={ref}>
      <button
        className={'doc-branch' + (open ? ' on' : '')}
        title="Versions: save a named copy of this document and go back to it"
        onClick={() => { setOpen(!open); setCreating(false); setArmed(null); }}
      >
        Main{versions.length > 0 && <span className="ver-count">{versions.length}</span>}
      </button>
      {open && (
        <div className="versions-panel" role="dialog" aria-label="Versions">
          <div className="versions-head">
            <h3>Versions</h3>
            {!creating && !viewOnly && <button className="btn small primary" onClick={startCreate}>{icons.plus} Create version</button>}
          </div>
          {creating && (
            <form className="versions-form" onSubmit={(e) => { e.preventDefault(); void create(); }}>
              <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" aria-label="Version name" />
              <input value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="Description (optional)" aria-label="Description" />
              <div className="versions-form-actions">
                <button type="button" className="btn small" onClick={() => setCreating(false)}>Cancel</button>
                <button type="submit" className="btn small primary">Create</button>
              </div>
            </form>
          )}
          <div className="versions-list">
            <div className="version current">
              <span className="version-dot" />
              <div className="version-text">
                <b>Main</b>
                <span>Where you are working now</span>
              </div>
            </div>
            {versions.length === 0 && (
              <p className="versions-empty">No versions yet. A version freezes the document as it is now, so you can always come back to it.</p>
            )}
            {versions.map((v) => (
              <div key={v.id} className={'version' + (v.auto ? ' auto' : '')}>
                {v.thumb ? <img className="version-thumb" src={v.thumb} alt="" /> : <span className="version-thumb" />}
                <div className="version-text">
                  <b title={v.name}>{v.name}</b>
                  <span>{when(v.created)}</span>
                  {v.description && <span className="version-desc">{v.description}</span>}
                </div>
                <div className="version-actions">
                  {!viewOnly && <button className="tool-btn icon-only" title="Restore this version into Main (Ctrl+Z undoes it)" onClick={() => void restore(v)}>{icons.restoreVersion}</button>}
                  <button className="tool-btn icon-only" title="Open as a new document" onClick={() => { setOpen(false); onOpenCopy(v); }}>{icons.newDoc}</button>
                  {viewOnly ? null : armed === v.id ? (
                    <button className="btn small danger" onClick={() => { setArmed(null); void deleteVersion(docId, v.id).then(() => scheduleBackup(docId)); }}>Delete</button>
                  ) : (
                    <button className="tool-btn icon-only" title="Delete version" onClick={() => setArmed(v.id)}>{icons.trash}</button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
