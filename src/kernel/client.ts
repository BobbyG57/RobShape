import type { Feature } from '../model/document';
import type { KernelState, RebuildResult, StepImport } from './types';

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

/**
 * Talks to the one kernel worker. Rebuild results are cached by feature JSON, so switching tabs
 * or inserting a Part Studio's parts into an assembly does not rebuild again.
 */
class KernelClient {
  private worker: Worker | null = null;
  private reqId = 0;
  private pending = new Map<number, Pending>();
  private cache = new Map<string, Promise<RebuildResult | null>>();
  private listeners = new Set<(s: KernelState) => void>();
  state: KernelState = { phase: 'loading', got: 0, total: 0 };

  private ensure() {
    if (this.worker) return this.worker;
    const w = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    w.onmessage = (ev) => {
      const m = ev.data;
      if (m.type === 'progress') this.setState({ phase: 'loading', got: m.got, total: m.total, compiling: m.compiling });
      else if (m.type === 'ready') this.setState({ phase: 'ready', ms: m.ms });
      else if (m.type === 'fatal') {
        this.setState({ phase: 'failed', error: m.error });
        for (const p of this.pending.values()) p.reject(new Error(m.error));
        this.pending.clear();
      } else {
        const p = this.pending.get(m.reqId);
        if (!p) return;
        this.pending.delete(m.reqId);
        if (m.type === 'superseded') p.resolve(null);
        else if (m.type === 'result') p.resolve({ status: m.status, bodies: m.bodies, curves: m.curves ?? [], error: m.error, ms: m.ms });
        else if (m.type === 'stepResult') (m.error ? p.reject(new Error(m.error)) : p.resolve(m.result));
        else if (m.type === 'stepFile') (m.error ? p.reject(new Error(m.error)) : p.resolve(m.bytes));
      }
    };
    w.onerror = (e) => this.setState({ phase: 'failed', error: e.message || 'Kernel worker failed to start' });
    this.worker = w;
    return w;
  }

  private setState(s: KernelState) {
    this.state = s;
    for (const l of this.listeners) l(s);
  }

  subscribe(fn: (s: KernelState) => void) {
    this.ensure();
    this.listeners.add(fn);
    fn(this.state);
    return () => void this.listeners.delete(fn);
  }

  private send<T>(msg: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> {
    const w = this.ensure();
    const reqId = ++this.reqId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(reqId, { resolve, reject });
      w.postMessage({ ...msg, reqId }, transfer);
    });
  }

  /**
   * Rebuild a Part Studio. `channel` lets a newer request for the same tab cancel an older one; null = superseded.
   * at: index of the feature being edited, so the model before it can be kept. live: a size being dragged; failures
   * come back without their cause, and results are not cached.
   */
  rebuild(channel: string, features: Feature[], upTo: number, { at, live }: { at?: number; live?: boolean } = {}): Promise<RebuildResult | null> {
    // later features change nothing, except planes, which can be used from anywhere
    const key = JSON.stringify([upTo, features.slice(0, upTo), features.slice(upTo).filter((f) => f.type === 'plane')]);
    const hit = this.cache.get(key);
    if (hit) return hit;
    const msg = { type: 'rebuild', channel, features, upTo, at, live };
    if (live) return this.send<RebuildResult | null>(msg);
    const p = this.send<RebuildResult | null>(msg).then((r) => {
      if (!r) this.cache.delete(key);
      return r;
    });
    this.cache.set(key, p);
    if (this.cache.size > 60) this.cache.delete(this.cache.keys().next().value!);
    return p;
  }

  /** Write a Part Studio's parts (all, or the given part ids) as one STEP file in mm. */
  exportStep(features: Feature[], upTo: number, parts?: string[]): Promise<Uint8Array> {
    return this.send<Uint8Array>({ type: 'exportStep', features, upTo, parts });
  }

  /** Read a STEP file. With a file id, the worker keeps its solids for Part Studio Import features. */
  importStep(bytes: ArrayBuffer, fileName: string, fileId?: string): Promise<StepImport> {
    return this.send<StepImport>({ type: 'importStep', bytes, fileName, fileId });
  }
}

export const kernel = new KernelClient();
