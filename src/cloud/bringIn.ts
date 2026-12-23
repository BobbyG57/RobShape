import { keepDocFile, parseDocFile } from '../model/docFile';
import { uid } from '../model/document';
import { loadDoc, loadLibrary, updateLibrary } from '../model/library';

/**
 * Bring in a RobShape backup folder (model/backup.ts): the latest copy of every document, into the folders it
 * came from. A browser keeps each web address's documents apart, so this is how documents made at one address
 * (localhost, say) get to another. Safe to run twice: a document that is already here unchanged is skipped.
 */
export async function bringIn(files: File[], onProgress: (s: string) => void) {
  const latest = files.filter((f) => /\.robshape$/i.test(f.name) && !/(^|\/)History\//.test(f.webkitRelativePath));
  const out = { added: 0, already: 0, failed: [] as string[] };
  for (const [n, file] of latest.entries()) {
    onProgress(`Reading ${n + 1} of ${latest.length}…`);
    try {
      const f = await parseDocFile(file);
      const folder = await folderNamed(f.place ?? []);
      const twins = (await loadLibrary()).docs.filter((d) => d.name === f.doc.name && !d.trashed);
      const want = JSON.stringify(f.doc);
      let here = false;
      for (const t of twins) here ||= JSON.stringify(await loadDoc(t.id)) === want;
      if (here) out.already++;
      else {
        await keepDocFile(f, folder);
        out.added++;
      }
    } catch (err) {
      out.failed.push(`${file.name} (${err instanceof Error ? err.message : err})`);
    }
  }
  return out;
}

/** The folder at this path of names, made if needed. */
async function folderNamed(path: string[]): Promise<string | null> {
  let parent: string | null = null;
  for (const name of path) {
    const lib = await loadLibrary();
    const have = lib.folders.find((f) => f.parent === parent && f.name === name);
    if (have) {
      parent = have.id;
      continue;
    }
    const id = uid('fld');
    const now = Date.now();
    const p = parent;
    await updateLibrary((l) => void l.folders.push({ id, name, parent: p, created: now, modified: now }));
    parent = id;
  }
  return parent;
}
