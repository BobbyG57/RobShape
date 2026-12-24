import { useCallback, useEffect, useRef, useState } from 'react';
import { kernel } from '../kernel/client';
import type { RebuildResult } from '../kernel/types';
import type { Feature } from '../model/document';

export interface Build {
  features: Feature[];
  upTo: number;
  /** index of the feature being edited: the model before it is kept, so only what follows is replayed */
  at?: number;
  /** a size is being dragged: every result is shown as it comes, and failures skip the search for their cause */
  live?: boolean;
}

/**
 * Builds in the kernel, one at a time: while one runs only the newest change waits, so a drag shows a model
 * as often as the kernel can make one instead of when the pointer stops. The last result stays until the next.
 */
export function useBuild(channel: string, build: Build | null, delay: number) {
  const [result, setResult] = useState<RebuildResult | null>(null);
  const [building, setBuilding] = useState(!!build);
  const want = useRef(build);
  const running = useRef(false);
  const mounted = useRef(true);
  const run = useCallback(() => {
    const b = want.current;
    if (running.current || !b) return;
    running.current = true;
    const done = (r: RebuildResult | null) => {
      running.current = false;
      if (!mounted.current) return;
      const newest = want.current === b;
      if (r && (newest || (b.live && want.current?.live))) setResult(r);
      if (newest) setBuilding(false);
      else run();
    };
    kernel.rebuild(channel, b.features, b.upTo, { at: b.at, live: b.live }).then(done, () => done(null));
  }, [channel]);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    want.current = build;
    if (!build) { setResult(null); setBuilding(false); return; }
    setBuilding(true);
    if (build.live) { run(); return; }
    const t = setTimeout(run, delay);
    return () => clearTimeout(t);
  }, [build, delay, run]);
  return { result, building };
}
