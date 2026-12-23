import { useEffect, useRef, useState } from 'react';
import { icons } from './icons';
import { ONLINE } from '../model/hooks';
import { agoText, backupAll, chooseBackupFolder, resumeBackups, turnOffBackups, useBackupStatus } from '../model/backup';

/**
 * Backup status in the top bar, with a small menu: pick the folder, allow access again after a restart,
 * back up now, change folder, turn off.
 */
export function BackupChip() {
  const s = useBackupStatus();
  const [open, setOpen] = useState(false);
  const [, tick] = useState(0);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [open]);
  // keep "2 min ago" current
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 30000);
    return () => clearInterval(t);
  }, []);

  if (s.state === 'unsupported') {
    return (
      <span className="kernel-chip" title="Automatic backups to a folder need Chrome or Edge. Use Save to file in the document menu instead.">
        No backup folder
      </span>
    );
  }

  const chip =
    s.state === 'off' ? { cls: 'busy', text: 'Backups off', title: `${ONLINE ? 'Documents are saved online.' : 'Your documents live only in this browser.'} Click to back them up to a folder on this computer.` }
    : s.state === 'paused' ? { cls: 'busy', text: 'Backup paused', title: `Click to allow writing to "${s.folder}" again. Browsers ask after a restart.` }
    : s.state === 'error' ? { cls: 'bad', text: 'Backup failed', title: s.error }
    : { cls: 'ok', text: s.busy ? 'Backing up…' : 'Backed up', title: `Backing up to "${s.folder}", last ${agoText(s.last)}` };

  const click = () => {
    if (s.state === 'paused') void resumeBackups();
    else setOpen(!open);
  };

  return (
    <div className="backup-chip" ref={ref}>
      <button className={'kernel-chip ' + chip.cls} title={chip.title} onClick={click}>
        {chip.text}
      </button>
      {open && (
        <div className="tab-menu backup-menu">
          {s.state === 'off' ? (
            <>
              <p className="backup-note">
                {ONLINE ? 'Documents are saved online.' : 'Documents are kept only in this browser.'} Pick a folder on your computer and RobShape writes a .robshape file for each
                document whenever it changes, plus one copy per day in a History folder.
              </p>
              <button onClick={() => { setOpen(false); void chooseBackupFolder(); }}>{icons.download} Choose backup folder…</button>
            </>
          ) : (
            <>
              <p className="backup-note">
                Folder <b>{'folder' in s ? s.folder : ''}</b>
                <br />
                Last backup {agoText('last' in s ? s.last : undefined)}
                {s.state === 'error' && <><br />{s.error}</>}
              </p>
              <button onClick={() => { setOpen(false); void backupAll(); }}>{icons.download} Back up all documents now</button>
              <button onClick={() => { setOpen(false); void chooseBackupFolder(); }}>{icons.home} Change folder…</button>
              <hr />
              <button onClick={() => { setOpen(false); void turnOffBackups(); }}>{icons.close} Turn off backups</button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
