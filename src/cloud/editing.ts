import { useEffect, useState } from 'react';
import { localDoc } from '../model/library';
import { ApiError, call, callJson, type LockInfo } from './api';
import { deviceId, docSync, events, isBehind, isOnlineDoc, noteServerRev, pullDoc, SESSION, startOnline, syncNow } from './sync';

/**
 * One editor at a time. Opening an online document takes its lock; a heartbeat keeps it while the page is open.
 * If someone else has it, the document opens view-only. After 15 minutes without a click or key the lock is
 * given up, so a page left open at the office doesn't block anyone, and taken again at the next click.
 * With no connection you can still edit; if someone else saved meanwhile, your changes become a copy (sync.ts).
 */

export interface Editing {
  id: string;
  mode: 'edit' | 'view';
  /** view-only: who is editing */
  by?: LockInfo;
}

interface Opts {
  /** show the document again from storage (it changed on the server) */
  onReload: (id: string) => void;
  /** our unsent changes were kept as another document */
  onMoved: (from: string, to: string) => void;
}

const BEAT = 45_000;
const IDLE = 15 * 60_000;

let cur: Editing | null = null;
let opts: Opts | null = null;
let paused = false;
let lastInput = Date.now();
const listeners = new Set<() => void>();
function set(e: Editing | null) {
  cur = e;
  listeners.forEach((l) => l());
}

function deviceLabel() {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Windows/.test(ua) ? 'Windows' : /Mac/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'another device';
  return `${browser} on ${os}`;
}

type LockReply = { held: boolean; by?: LockInfo; rev: number; vrev: number };
async function lock(id: string, how: { opening?: boolean; takeOver?: boolean } = {}): Promise<LockReply> {
  const r = await callJson<LockReply>('POST', `/docs/${id}/lock`, { session: SESSION, device: deviceId(), label: deviceLabel(), ...how });
  noteServerRev(id, r);
  return r;
}

/** Get a document ready to show: lock it, and bring this browser's copy up to date. */
export async function openOnline(id: string, o: Opts, onProgress: (s: string) => void): Promise<void> {
  opts = o;
  begin();
  await startOnline();
  if (!isOnlineDoc(id)) return set({ id, mode: 'edit' });
  set({ id, mode: 'edit' });
  paused = false;
  lastInput = Date.now();
  try {
    const r = await lock(id, { opening: true });
    if (cur?.id !== id) return void unlock(id);
    if (!r.held) set({ id, mode: 'view', by: r.by });
    // edits made here without a connection: send them, or keep them as a copy, before showing anything newer
    if (docSync(id)?.dirty && isBehind(id)) await syncNow();
    await pullDoc(id, onProgress);
  } catch (err) {
    if (err instanceof ApiError && err.trouble === 'refused' && err.status !== 410) throw err;
    if (!(await localDoc(id)) && err instanceof ApiError && err.status !== 410) throw err; // nothing to fall back on
  }
}

/** Leaving a document: finish sending, then let others edit. */
export async function closeOnline(id: string) {
  const mine = cur?.id === id && cur.mode === 'edit';
  if (cur?.id === id) set(null);
  if (!mine || !isOnlineDoc(id)) return;
  await syncNow();
  if (cur?.id !== id) await unlock(id);
}
const unlock = (id: string, keepalive = false) => call('POST', `/docs/${id}/unlock`, { session: SESSION }, { keepalive }).catch(() => undefined);

/** View-only: start editing here. Your own lock on another computer moves here; someone else's has to be free. */
export async function editHere(): Promise<string | null> {
  if (!cur) return null;
  const { id } = cur;
  try {
    const r = await lock(id, { takeOver: true });
    if (cur?.id !== id) return null;
    if (!r.held) {
      set({ id, mode: 'view', by: r.by });
      return `${r.by?.user ?? 'Someone else'} is still editing`;
    }
    await pullDoc(id);
    paused = false;
    lastInput = Date.now();
    set({ id, mode: 'edit' });
    opts?.onReload(id);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** View-only: show what the other person has saved since. */
export async function showLatest() {
  if (!cur) return;
  const { id } = cur;
  await pullDoc(id).catch(() => undefined);
  opts?.onReload(id);
}

async function beat() {
  if (!cur || cur.mode !== 'edit' || !isOnlineDoc(cur.id)) return;
  const { id } = cur;
  if (!paused && Date.now() - lastInput > IDLE) {
    await syncNow();
    if (docSync(id)?.dirty) return; // couldn't send: hold on to it
    paused = true;
    await unlock(id);
    return;
  }
  if (paused) return;
  await hold(id);
}

async function hold(id: string) {
  try {
    const r = await lock(id);
    if (cur?.id !== id || cur.mode !== 'edit') return;
    if (!r.held) return set({ id, mode: 'view', by: r.by });
    // asleep or offline for a while, and it changed elsewhere meanwhile
    if (isBehind(id)) {
      if (docSync(id)?.dirty) await syncNow();
      else {
        await pullDoc(id);
        opts?.onReload(id);
      }
    }
  } catch {
    /* no connection: carry on here, sync.ts shows it */
  }
}

let begun = false;
function begin() {
  if (begun) return;
  begun = true;
  events.refused = (id, by) => {
    if (cur?.id === id && cur.mode === 'edit') set({ id, mode: 'view', by });
  };
  events.moved = (from, to) => {
    if (cur?.id === from) opts?.onMoved(from, to);
  };

  setInterval(() => void beat(), BEAT);
  for (const e of ['pointerdown', 'keydown', 'wheel'] as const) {
    window.addEventListener(
      e,
      () => {
        lastInput = Date.now();
        if (paused && cur) {
          paused = false;
          void hold(cur.id);
        }
      },
      { capture: true, passive: true },
    );
  }
  window.addEventListener('focus', () => !paused && void beat());
  window.addEventListener('pagehide', () => {
    // unsent work: keep the lock until it runs out, so it can still go up when this browser is back
    if (cur?.mode === 'edit' && isOnlineDoc(cur.id) && !docSync(cur.id)?.dirty) void unlock(cur.id, true);
  });
  window.addEventListener('pageshow', (e) => e.persisted && void beat());
}

export function useEditing(): Editing | null {
  const [, bump] = useState(0);
  useEffect(() => {
    const l = () => bump((n) => n + 1);
    listeners.add(l);
    l();
    return () => void listeners.delete(l);
  }, []);
  return cur;
}
