import type { MeshPart } from '../kernel/types';
import { normalizeDocument, type RsDocument } from './document';
import { idb } from './idb.js';
import { storeImport } from './store';
import { createDoc } from './library';
import { listVersions, setVersions, type Version } from './versions';

/**
 * The .robshape document file: everything one document needs, so it opens in any browser.
 *
 *   gzip( JSON {
 *     format: 'robshape-document', version: 1, saved: ISO time,
 *     doc:   the RsDocument (features, tabs, mates; plain readable JSON),
 *     versions?: named versions, newest first ({ id, name, created, doc, ... }),
 *     place?: names of the folders it sat in on the documents page, outermost first,
 *     files: { <import id>: { meshes?: MeshPart[], step?: bytes } }   imported STEP data kept in IndexedDB
 *   })
 *
 * Typed arrays are written as {"$b64": "<type>", "d": "<base64>"} so the JSON stays plain text.
 * Older plain-JSON exports (.robshape.json, just the RsDocument) still open.
 */

export const DOC_FILE_EXT = '.robshape';
export const DOC_FILE_ACCEPT = '.robshape,.json,application/json';

export interface ImportData {
  meshes?: MeshPart[];
  step?: Uint8Array;
}

export interface DocFile {
  format: 'robshape-document';
  version: 1;
  saved: string;
  doc: RsDocument;
  versions?: Version[];
  /** folder names on the documents page, outermost first */
  place?: string[];
  files: Record<string, ImportData>;
}

const TYPED = { f32: Float32Array, f64: Float64Array, u32: Uint32Array, i32: Int32Array, u16: Uint16Array, u8: Uint8Array } as const;
type TypedName = keyof typeof TYPED;

function toB64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromB64(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function replacer(_k: string, v: unknown) {
  if (ArrayBuffer.isView(v) && !(v instanceof DataView)) {
    const name = (Object.keys(TYPED) as TypedName[]).find((n) => v instanceof TYPED[n]);
    if (name) return { $b64: name, d: toB64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
  }
  return v;
}
function reviver(_k: string, v: unknown) {
  if (v && typeof v === 'object' && '$b64' in v && 'd' in v) {
    const { $b64, d } = v as { $b64: TypedName; d: string };
    const T = TYPED[$b64];
    if (T) {
      const bytes = fromB64(d);
      return new T(bytes.buffer as ArrayBuffer, 0, bytes.byteLength / T.BYTES_PER_ELEMENT);
    }
  }
  return v;
}

/** Any value (typed arrays included) as gzipped JSON, and back. Online saving stores everything this way. */
export const pack = (v: unknown) => gzip(JSON.stringify(v, replacer));
export async function unpack<T>(blob: Blob): Promise<T> {
  return JSON.parse(await gunzip(blob), reviver) as T;
}

async function gzip(text: string): Promise<Blob> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Response(stream).blob();
}
async function gunzip(blob: Blob): Promise<string> {
  const stream = blob.stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}

/** The imported STEP data a document uses, read from this browser's IndexedDB. */
export function importIds(doc: RsDocument, into = new Set<string>()) {
  doc.imports.forEach((f) => into.add(f.id));
  // Part Studio Import features keep their own file ids too
  for (const t of doc.tabs) if (t.kind === 'partStudio') for (const f of t.features) if (f.type === 'import') into.add(f.file);
  return into;
}

async function collectImports(docs: RsDocument[]): Promise<Record<string, ImportData>> {
  const ids = new Set<string>();
  docs.forEach((d) => importIds(d, ids));
  const files: Record<string, ImportData> = {};
  for (const id of ids) {
    const data = await readImport(id);
    if (data) files[id] = data;
  }
  return files;
}

/** One imported file's data from this browser, or null when it isn't here. */
export async function readImport(id: string): Promise<ImportData | null> {
  const meshes = await idb<MeshPart[] | undefined>('imports', 'readonly', (s) => s.get(id)).catch(() => undefined);
  const step = await idb<ArrayBuffer | undefined>('steps', 'readonly', (s) => s.get(id)).catch(() => undefined);
  return meshes || step ? { meshes, step: step ? new Uint8Array(step) : undefined } : null;
}

/** Keep one imported file's data in this browser. */
export async function writeImport(id: string, data: ImportData) {
  if (data.step) {
    const bytes = data.step.slice().buffer;
    await idb('steps', 'readwrite', (s) => s.put(bytes, id)).catch(() => undefined);
  }
  if (data.meshes) await storeImport(id, data.meshes);
}

/** A document, its versions and its imported data as a .robshape file (gzipped JSON). */
export async function writeDocFile(doc: RsDocument, versions: Version[] = [], place?: string[]): Promise<Blob> {
  const files = await collectImports([doc, ...versions.map((v) => v.doc)]);
  return encodeDocFile({ format: 'robshape-document', version: 1, saved: new Date().toISOString(), doc, versions, place: place?.length ? place : undefined, files });
}

/** A DocFile as .robshape bytes (gzipped JSON). Also used by the CLI (scripts/rs.ts). */
export function encodeDocFile(file: DocFile): Promise<Blob> {
  return gzip(JSON.stringify(file, replacer));
}

/** Parse a .robshape file (or an older .robshape.json) without touching the browser's storage. */
export async function parseDocFile(blob: Blob): Promise<DocFile> {
  const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  const text = head[0] === 0x1f && head[1] === 0x8b ? await gunzip(blob) : await blob.text();
  const raw = JSON.parse(text, reviver) as Partial<DocFile> & Record<string, unknown>;
  if (raw.format === 'robshape-document') {
    const versions = (raw.versions ?? []).map((v) => ({ ...v, doc: normalizeDocument(v.doc) }));
    return { format: 'robshape-document', version: 1, saved: String(raw.saved ?? ''), doc: normalizeDocument(raw.doc), versions, place: raw.place, files: raw.files ?? {} };
  }
  if (Array.isArray(raw.tabs)) return { format: 'robshape-document', version: 1, saved: '', doc: normalizeDocument(raw), files: {} };
  throw new Error('not a RobShape document');
}

/** Read a document file into this browser: its imported STEP data, the document and its versions. Returns the new document's id. */
export async function openDocFile(blob: Blob, folder: string | null): Promise<string> {
  return keepDocFile(await parseDocFile(blob), folder);
}

/** The same for a file already parsed. */
export async function keepDocFile(f: DocFile, folder: string | null): Promise<string> {
  for (const [id, data] of Object.entries(f.files)) await writeImport(id, data);
  const id = await createDoc(f.doc, folder);
  if (f.versions?.length) await setVersions(id, f.versions);
  return id;
}

/** A file name for a document: its name with characters Windows and macOS refuse replaced. */
export function docFileName(name: string): string {
  return (name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/[. ]+$/, '').trim() || 'Untitled document') + DOC_FILE_EXT;
}

export function isDocFile(name: string) {
  return /\.robshape$|\.robshape\.json$/i.test(name) || (/\.json$/i.test(name) && !/robshape-onshape/i.test(name));
}

/** Save a document file to the computer through the browser's download. */
export async function downloadDocFile(docId: string, doc: RsDocument) {
  const blob = await writeDocFile(doc, await listVersions(docId));
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = docFileName(doc.name);
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
