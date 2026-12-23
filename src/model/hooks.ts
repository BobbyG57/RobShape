import type { Library } from './library';

/**
 * Where online saving (src/cloud) listens in on the browser's own storage. The model code never depends on it:
 * with online saving off nothing is registered and every document stays in this browser, as before.
 */

/** Set by `npm run build:online`; off in every other build. */
export const ONLINE = !!import.meta.env?.VITE_ONLINE;

export const hooks: {
  /** the library changed here (not from the server) */
  libraryChanged?: (prev: Library, next: Library) => Promise<void>;
  /** the library was written, whoever changed it */
  librarySaved?: (next: Library) => void;
  docChanged?: (id: string) => Promise<void>;
  versionsChanged?: (id: string) => Promise<void>;
  /** about to read a document: get the server's copy first if it is newer */
  beforeRead?: (id: string) => Promise<void>;
} = {};
