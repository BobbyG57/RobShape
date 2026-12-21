// Converted (Use, U) sketch entities stay linked to the model edge they came from. The kernel
// re-projects them on every rebuild (status.projected); this writes the fresh geometry back into the
// sketches and re-solves them, so lines snapped or dimensioned to a converted edge follow it too.
import type { Feature, SketchEntity } from '../model/document';
import type { FeatureStatus } from '../kernel/types';
import { solve } from './solver';

const GEOM = ['p', 'c', 'r', 'pts'] as const;

function sameGeom(e: SketchEntity, g: NonNullable<NonNullable<FeatureStatus['projected']>[string]>) {
  if (e.t !== g.t) return false;
  const flat = (x: unknown): number[] => (Array.isArray(x) ? x.flatMap(flat) : typeof x === 'number' ? [x] : []);
  for (const k of GEOM) {
    const a = flat(e[k]), b = flat(g[k]);
    if (a.length !== b.length || a.some((v, i) => Math.abs(v - b[i]) > 1e-6)) return false;
  }
  return true;
}

/**
 * Features whose face/edge references the kernel re-found on the current model (new indices or first
 * signatures, see kernel/refs.js), or null when every reference still matched as stored.
 */
export function applyRefFixes(features: Feature[], status: Record<string, FeatureStatus>): Feature[] | null {
  let changed = false;
  const out = features.map((f) => {
    const fx = status[f.id]?.fixed;
    if (!fx || fx.type !== f.type || JSON.stringify(fx) === JSON.stringify(f)) return f;
    changed = true;
    return fx;
  });
  return changed ? out : null;
}

/** Features with linked entities updated to the model, or null when nothing moved. */
export function applyProjections(features: Feature[], status: Record<string, FeatureStatus>): Feature[] | null {
  let changed = false;
  const out = features.map((f) => {
    const proj = f.type === 'sketch' ? status[f.id]?.projected : undefined;
    if (f.type !== 'sketch' || !proj) return f;
    if (!f.ents.some((e) => proj[e.id] && !sameGeom(e, proj[e.id]!))) return f;
    changed = true;
    const ents: SketchEntity[] = structuredClone(f.ents).map((e) => {
      const g = proj[e.id];
      if (!g || sameGeom(e, g)) return e;
      const next: SketchEntity = { id: e.id, t: g.t, fixed: true, ...(e.src ? { src: e.src } : {}), ...(e.construction ? { construction: true } : {}) };
      for (const k of GEOM) if (g[k] !== undefined) (next as unknown as Record<string, unknown>)[k] = structuredClone(g[k]);
      return next;
    });
    const cons = structuredClone(f.cons ?? []);
    solve(ents, cons);
    return { ...f, ents, cons };
  });
  return changed ? out : null;
}
