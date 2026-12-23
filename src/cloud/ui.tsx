import { useEffect, useRef, useState } from 'react';
import { icons } from '../components/icons';
import type { Library } from '../model/library';
import { ONLINE } from '../model/hooks';
import { bringIn } from './bringIn';
import { editHere, showLatest, useEditing } from './editing';
import { isBehind, moveOnline, otherLock, syncNow, useLocalOnly, useLocks, useOnlineStatus } from './sync';
import './cloud.css';

/** Everything online saving shows on the page. Each piece renders nothing when online saving is off. */

const gb = (n: number) => (n < 1e8 ? `${Math.max(1, Math.round(n / 1048576))} MB` : `${(n / 1073741824).toFixed(1)} GB`);

/** Save status in the top bar. */
export const OnlineChip = () => (ONLINE ? <Chip /> : null);
function Chip() {
  const s = useOnlineStatus();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [open]);

  const chip =
    s.state === 'signedOut' ? { cls: 'busy', text: 'Sign in again' }
    : s.state === 'offline' ? { cls: 'busy', text: s.waiting ? 'Offline, saved here' : 'Offline' }
    : s.state === 'full' ? { cls: 'bad', text: 'Online storage full' }
    : s.state === 'refused' ? { cls: 'bad', text: 'Not saved online' }
    : s.state === 'starting' ? { cls: '', text: 'Connecting…' }
    : s.state === 'busy' ? { cls: 'ok', text: 'Saving…' }
    : s.waiting ? { cls: 'ok', text: 'Saving…' }
    : { cls: 'ok', text: 'Saved online' };
  const waiting = s.waiting === 1 ? '1 document has' : `${s.waiting} documents have`;

  return (
    <div className="backup-chip" ref={ref}>
      <button className={'kernel-chip ' + chip.cls} title={s.doing ?? s.error ?? 'Online saving'} onClick={() => setOpen(!open)}>{chip.text}</button>
      {open && (
        <div className="tab-menu backup-menu">
          <p className="backup-note">
            {s.email && <>Signed in as <b>{s.email}</b><br /></>}
            {s.doing && <>{s.doing}<br /></>}
            {s.error && <>{s.error}<br /></>}
            {s.waiting > 0 && s.state !== 'busy' && <>{waiting} changes kept in this browser until they can be sent<br /></>}
            {!!s.limit && <>Using {gb(s.used!)} of {gb(s.limit)}</>}
          </p>
          {s.state === 'signedOut' ? (
            <button onClick={() => location.reload()}>{icons.rotate} Sign in again</button>
          ) : (
            <button onClick={() => { setOpen(false); void syncNow(); }}>{icons.rotate} Save and refresh now</button>
          )}
        </div>
      )}
    </div>
  );
}

/** On the documents page: documents made before online saving, with a button to move them. */
export const MoveOnlineBanner = ({ lib }: { lib: Library }) => (ONLINE ? <MoveBanner lib={lib} /> : null);
function MoveBanner({ lib }: { lib: Library }) {
  const local = useLocalOnly(lib).filter((d) => !d.trashed);
  const [busy, setBusy] = useState(false);
  const s = useOnlineStatus();
  if (busy) return <div className="online-banner">{s.doing ?? 'Moving documents online…'}</div>;
  if (!local.length) return null;
  const one = local.length === 1;
  return (
    <div className="online-banner">
      <span>
        <b>{one ? `"${local[0].name}" is` : `${local.length} documents are`} only in this browser.</b>{' '}
        Move {one ? 'it' : 'them'} online to open {one ? 'it' : 'them'} on any computer. Versions, folders and imported parts go along.
      </span>
      <button className="btn small primary" onClick={() => { setBusy(true); void moveOnline(local.map((d) => d.id)).finally(() => setBusy(false)); }}>
        {icons.upload} Move online
      </button>
    </div>
  );
}

/** Next to a document on the documents page: who is editing it, or that it is not online. */
export const DocBadge = ({ id, lib }: { id: string; lib: Library }) => (ONLINE ? <Badge id={id} lib={lib} /> : null);
function Badge({ id, lib }: { id: string; lib: Library }) {
  const l = useLocks().find((x) => x.doc === id);
  const local = useLocalOnly(lib).some((d) => d.id === id);
  if (l) return <span className="online-badge" title={l.label}>{l.you ? `Open on ${l.label}` : `${l.user} is editing`}</span>;
  return local ? <span className="online-badge muted">This browser only</span> : null;
}

/** Above the view when a document is view-only. */
export const ViewOnlyBanner = ({ onToast }: { onToast: (s: string) => void }) => (ONLINE ? <ViewOnly onToast={onToast} /> : null);
function ViewOnly({ onToast }: { onToast: (s: string) => void }) {
  const e = useEditing();
  useLocks();
  if (e?.mode !== 'view') return null;
  const by = otherLock(e.id);
  const you = by?.you;
  const who = !by ? 'This document is free to edit again.' : you ? `You have this open on ${by.label}.` : `${by.user} is editing this document.`;
  return (
    <div className="view-only" role="status">
      <span><b>View only.</b> {who}</span>
      {isBehind(e.id) && by && <button className="btn small" onClick={() => void showLatest()}>Show latest</button>}
      {(!by || you) && (
        <button className="btn small primary" onClick={() => void editHere().then((problem) => problem && onToast(problem))}>{icons.edit} Edit here</button>
      )}
    </div>
  );
}

/** In the Create menu: bring in every document from a RobShape backup folder, for moving here from another address. */
export const BringInButton = (p: BringInProps) => (ONLINE ? <BringIn {...p} /> : null);
interface BringInProps {
  onDone: () => void;
  onMessage: (title: string, text: string) => void;
}
function BringIn({ onDone, onMessage }: BringInProps) {
  const input = useRef<HTMLInputElement | null>(null);
  const [doing, setDoing] = useState<string | null>(null);
  const run = async (list: File[]) => {
    const r = await bringIn(list, setDoing);
    setDoing(null);
    onDone();
    const bits = [`${r.added} ${r.added === 1 ? 'document' : 'documents'} brought in${r.added ? ' and being saved online' : ''}.`];
    if (r.already) bits.push(`${r.already} already here.`);
    if (r.failed.length) bits.push(`Could not read: ${r.failed.join('; ')}`);
    onMessage(r.failed.length ? 'Some documents could not be read' : 'Backup folder brought in', bits.join(' '));
  };
  return (
    <>
      <button disabled={!!doing} onClick={() => input.current?.click()}>{icons.upload} {doing ?? 'Bring in a backup folder…'}</button>
      <input
        ref={(el) => { input.current = el; el?.setAttribute('webkitdirectory', ''); }}
        type="file"
        aria-label="Backup folder"
        hidden
        onChange={(e) => {
          const list = Array.from(e.target.files ?? []);
          e.target.value = '';
          if (list.length) void run(list);
        }}
      />
    </>
  );
}
