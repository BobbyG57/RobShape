import { useEffect, useMemo, useState } from 'react';
import { kernel } from '../kernel/client';
import type { MeshPart, RebuildResult } from '../kernel/types';
import { endIndex, sourceKey, type ImportedFile, type PartSource, type PartStudio } from './document';
import { importedMeshes, onImportsChanged } from './store';

const buildKey = (s: PartStudio) => JSON.stringify([endIndex(s), s.features]);

/** Final (rolled-forward) build of each Part Studio, keyed by tab id, with what it was built from. Shares the kernel cache with the editors. */
export function useStudioResults(studios: PartStudio[]) {
  const [results, setResults] = useState<Map<string, { built: RebuildResult; from: string }>>(new Map());
  const key = JSON.stringify(studios.map((s) => [s.id, endIndex(s), s.features]));
  useEffect(() => {
    let live = true;
    for (const s of studios) {
      const from = buildKey(s);
      kernel.rebuild(s.id + ':final', s.features, endIndex(s)).then((r) => {
        if (live && r) setResults((m) => new Map(m).set(s.id, { built: r, from }));
      }, () => undefined);
    }
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return results;
}

/** Re-render when imported meshes finish loading from storage. */
export function useImportsVersion() {
  const [v, setV] = useState(0);
  useEffect(() => onImportsChanged(() => setV((x) => x + 1)), []);
  return v;
}

export interface PartInfo {
  source: PartSource;
  name: string;
  mesh: MeshPart | null;
  /** see PartNow in assembly/mateRefs.ts (Part Studio parts only) */
  current?: boolean;
  complete?: boolean;
}

/** Every part that can be inserted into an assembly: Part Studio parts and imported STEP parts. */
export function useInsertableParts(studios: PartStudio[], imports: ImportedFile[]) {
  const results = useStudioResults(studios);
  const v = useImportsVersion();
  return useMemo(() => {
    const byKey = new Map<string, PartInfo>();
    const groups: { id: string; label: string; kind: 'studio' | 'import'; parts: PartInfo[]; loading: boolean }[] = [];
    for (const s of studios) {
      const res = results.get(s.id);
      const r = res?.built;
      const current = !!res && !r?.error && res.from === buildKey(s);
      const complete = current && endIndex(s) >= s.features.length && s.features.every((f) => r!.status[f.id]?.ok && !f.suppressed);
      const parts = (r?.bodies ?? []).map((b): PartInfo => ({ source: { kind: 'studio', tab: s.id, part: b.id }, name: b.name, mesh: b, current, complete }));
      groups.push({ id: s.id, label: s.name, kind: 'studio', parts, loading: !r });
      for (const p of parts) byKey.set(sourceKey(p.source), p);
    }
    for (const f of imports) {
      const meshes = importedMeshes(f.id);
      const parts = f.parts.map((p): PartInfo => ({
        source: { kind: 'import', file: f.id, part: p.id },
        name: p.name,
        mesh: meshes?.find((m) => m.id === p.id) ?? null,
      }));
      groups.push({ id: f.id, label: f.name, kind: 'import', parts, loading: !meshes });
      for (const p of parts) byKey.set(sourceKey(p.source), p);
    }
    return { byKey, groups };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [studios, imports, results, v]);
}
