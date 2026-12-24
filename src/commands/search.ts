/**
 * What the command search (S or Ctrl+K, src/ui/CommandSearch.tsx) can run right now. Whatever is on
 * screen publishes its actions here with useSearchActions: the shared Toolbar publishes the active
 * editor's tools, the viewport its views, the app its document commands. The search reads them when it
 * draws, so it always offers what the buttons would do at this moment.
 */
import { useEffect, type ReactNode } from 'react';
import { searchRank } from './commands';

export interface SearchAction {
  /** unique across everything published; remembered for the recent list */
  id: string;
  title: string;
  icon?: ReactNode;
  /** a fixed key (Ctrl+Z); keys people can change come from shortcuts.ts by id */
  shortcut?: string;
  /** other words people use for it ("bevel" for chamfer) */
  aliases?: string[];
  /** muted text after the name: what kind of thing it is, or what else happens */
  note?: string;
  /** why it cannot run now; shown greyed */
  disabled?: string;
  /** only listed once something is typed (views, tabs, features to edit) */
  quiet?: boolean;
  /** pushes it below other matches of the same quality */
  after?: boolean;
  run: () => void;
}

/** Other words for toolbar buttons that are not commands themselves, by toolbar id. */
export const TOOL_ALIASES: Record<string, string[]> = {
  // sketch
  select: ['pointer', 'cursor'],
  line: ['segment'],
  midLine: ['centre line', 'center line', 'symmetric line'],
  rect: ['square', 'box'],
  circle: ['round', 'hole'],
  arc: ['curve', 'three point arc'],
  tarc: ['curve'],
  spline: ['curve', 'freeform'],
  polygon: ['hexagon', 'octagon', 'triangle'],
  construction: ['reference geometry', 'dashed', 'centre line', 'center line'],
  use: ['project', 'convert', 'convert entities'],
  sketchFillet: ['fillet', 'round', 'corner', 'radius'],
  trim: ['cut', 'erase'],
  offset: ['parallel copy'],
  mirror: ['symmetric', 'reflect'],
  linearPattern: ['array', 'repeat', 'copy'],
  dim: ['measure', 'size', 'length', 'angle', 'smart dimension'],
  coincident: ['join', 'connect', 'merge points'],
  equal: ['same length', 'same size'],
  horizontal: ['level'],
  vertical: ['plumb'],
  midpoint: ['centre', 'center', 'middle'],
  tangent: ['smooth'],
  slot: ['oblong', 'obround', 'long hole', 'groove'],
  concentric: ['same centre', 'same center', 'coaxial'],
  parallel: ['same direction'],
  perpendicular: ['square', 'right angle', '90 degrees', 'normal'],
  fixSketch: ['lock', 'ground', 'pin', 'anchor', 'unfix'],
  finish: ['done', 'exit sketch', 'accept'],
  // assembly
  insert: ['add part', 'place'],
  import: ['open step', 'stp', 'load'],
  mateConnector: ['connector', 'coordinate system'],
  fastened: ['rigid', 'weld', 'lock', 'mate'],
  slider: ['linear', 'slide', 'rail', 'mate'],
  planar: ['flat', 'mate'],
  fix: ['ground', 'anchor', 'lock', 'pin'],
  group: ['rigid group', 'lock together'],
};

const sources = new Map<string, SearchAction[]>();

/** Publish actions for as long as the component is mounted. Call it on every render, like the UI itself. */
export function useSearchActions(source: string, actions: SearchAction[]) {
  useEffect(() => {
    sources.set(source, actions);
    return () => {
      if (sources.get(source) === actions) sources.delete(source);
    };
  });
}

/** Everything published now, the active editor's tools first. */
export function currentActions(): SearchAction[] {
  const order = ['tools', 'editor', 'view', 'document'];
  const at = (s: string) => (order.includes(s) ? order.indexOf(s) : order.length);
  return [...sources].sort((a, b) => at(a[0]) - at(b[0])).flatMap(([, list]) => list);
}

const RECENT_KEY = 'rs-recent-commands';
export function recentIds(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}
export function rememberRecent(id: string) {
  if (/^(feature|open)\./.test(id)) return; // features and tabs belong to one document
  try { localStorage.setItem(RECENT_KEY, JSON.stringify([id, ...recentIds().filter((x) => x !== id)].slice(0, 12))); } catch { /* private mode */ }
}

/**
 * Actions for what is typed, best first. With nothing typed: recently used ones, then the rest.
 * Ones that can run come before greyed ones of the same quality.
 */
export function findActions(q: string, actions: SearchAction[], recent: string[] = []): SearchAction[] {
  if (!q.trim()) {
    const shown = actions.filter((a) => !a.quiet && !a.after);
    const used = recent.slice(0, 5).map((id) => actions.find((a) => a.id === id && !a.disabled)).filter((a): a is SearchAction => !!a);
    return [...used, ...shown.filter((a) => !used.includes(a))];
  }
  return actions
    .map((a, i) => {
      const rank = searchRank(q, a.title, a.aliases, a.note);
      return { a, i, score: rank + (a.after ? 2.5 : 0) + (a.disabled ? 0.5 : 0) - (recent.includes(a.id) ? 0.25 : 0), hit: isFinite(rank) };
    })
    .filter((x) => x.hit)
    .sort((x, y) => x.score - y.score || x.i - y.i)
    .map((x) => x.a);
}
