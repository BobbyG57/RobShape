// The sketch being drawn, kept outside the document until it is finished, so a reload, a crash or a look at
// another tab does not lose it. One per Part Studio per document, in localStorage.
import type { Feature, PartStudio, SketchFeature } from '../model/document';

interface Saved {
  draft: SketchFeature;
  isNew: boolean;
  index: number;
  /** the finished sketch it started from (JSON), so an old draft never replaces a sketch that has changed since */
  from: string | null;
}

// a copied document has the same tab ids, so the document's id (in the address) is part of the key
const key = (psId: string) => `robshape.openSketch:${location.hash.replace(/^#\/d\//, '').split(/[/?]/)[0]}:${psId}`;

export function keepOpenSketch(ps: PartStudio, s: { draft: Feature; isNew: boolean; index: number }) {
  if (s.draft.type !== 'sketch') return;
  const orig = s.isNew ? null : ps.features.find((f) => f.id === s.draft.id);
  // nothing drawn yet, or nothing changed: nothing to lose
  if (s.isNew ? !s.draft.ents.length : JSON.stringify(orig) === JSON.stringify(s.draft)) return dropOpenSketch(ps.id);
  const saved: Saved = { draft: s.draft, isNew: s.isNew, index: s.index, from: orig ? JSON.stringify(orig) : null };
  try { localStorage.setItem(key(ps.id), JSON.stringify(saved)); } catch { /* storage full or blocked */ }
}

export function dropOpenSketch(psId: string) {
  try { localStorage.removeItem(key(psId)); } catch { /* blocked */ }
}

/** The unfinished sketch of this Part Studio, when it still fits the document. */
export function openSketchOf(ps: PartStudio): { draft: SketchFeature; isNew: boolean; index: number } | null {
  let s: Saved;
  try {
    s = JSON.parse(localStorage.getItem(key(ps.id)) ?? 'null');
  } catch { return null; }
  if (s?.draft?.type !== 'sketch') return null;
  const at = ps.features.findIndex((f) => f.id === s.draft.id);
  const fits = s.isNew ? at < 0 && s.index <= ps.features.length : at >= 0 && JSON.stringify(ps.features[at]) === s.from;
  if (!fits) { dropOpenSketch(ps.id); return null; }
  return { draft: s.draft, isNew: s.isNew, index: s.isNew ? s.index : at };
}
