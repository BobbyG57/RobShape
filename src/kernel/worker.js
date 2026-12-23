// Module worker: downloads OpenCascade once (reporting progress), then rebuilds Part Studios
// and imports STEP files on request. One worker serves every tab.
import opencascade from 'replicad-opencascadejs';
import wasmUrl from 'replicad-opencascadejs/wasm?url';
import { init, rebuild, meshBodies, meshCurves, meshStep, readStep, exportStepBytes } from './kernel.js';
import { idb } from '../model/idb.js';

async function fetchWasm(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('Kernel download failed (' + res.status + ')');
  const total = Number(res.headers.get('content-length')) || 0;
  if (!res.body) return res.arrayBuffer();
  const reader = res.body.getReader();
  const parts = [];
  let got = 0, last = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    if (got - last > 512 * 1024) { last = got; postMessage({ type: 'progress', got, total }); }
  }
  const buf = new Uint8Array(got);
  let o = 0;
  for (const p of parts) { buf.set(p, o); o += p.length; }
  return buf;
}

const ready = (async () => {
  const t = Date.now();
  const bytes = await fetchWasm(new URL(wasmUrl, self.location.href).href);
  postMessage({ type: 'progress', got: bytes.byteLength, total: bytes.byteLength, compiling: true });
  await init(opencascade, bytes);
  postMessage({ type: 'ready', ms: Date.now() - t });
})().catch((err) => postMessage({ type: 'fatal', error: String((err && err.message) || err) }));

const transferables = (meshes) => meshes.flatMap((m) => [m.vertices.buffer, m.normals.buffer, m.triangles.buffer, ...m.edges.map((e) => e.buffer)]);
const message = (err) => (err instanceof Error ? err.message : 'The geometry kernel failed');

// Solids of imported STEP files, for Part Studio Import features: file id -> readStep() result.
// Filled when a file is imported, or read back from IndexedDB after a reload.
const stepFiles = new Map();
function stepData(fileId) {
  let p = stepFiles.get(fileId);
  if (!p) {
    p = idb('steps', 'readonly', (s) => s.get(fileId))
      .then((bytes) => (bytes ? readStep(bytes) : null))
      .catch(() => null);
    stepFiles.set(fileId, p);
    p.then((d) => { if (!d) stepFiles.delete(fileId); });
  }
  return p;
}
async function importsFor(features, upTo) {
  const ids = new Set(features.slice(0, upTo).filter((f) => f.type === 'import' && !f.suppressed && f.file).map((f) => f.file));
  const out = new Map();
  for (const id of ids) {
    const d = await stepData(id);
    if (d) out.set(id, d);
  }
  return out;
}

// Only the newest rebuild per channel (one channel per Part Studio) is worth doing.
const latest = new Map();
// The model before the feature being edited (kernel.js rebuild, resume).
const before = {};
onmessage = async (ev) => {
  const msg = ev.data;
  if (msg.type === 'rebuild') {
    latest.set(msg.channel, msg.reqId);
    await ready;
    if (latest.get(msg.channel) !== msg.reqId) return postMessage({ type: 'superseded', reqId: msg.reqId });
    const t = Date.now();
    try {
      const imports = await importsFor(msg.features, msg.upTo);
      if (latest.get(msg.channel) !== msg.reqId) return postMessage({ type: 'superseded', reqId: msg.reqId });
      const { bodies, status, curves } = rebuild(msg.features, { upTo: msg.upTo, imports, quick: msg.live, resume: msg.at ? { at: msg.at, store: before } : undefined });
      const meshes = meshBodies(bodies);
      const lines = meshCurves(curves);
      for (const b of [...bodies, ...curves]) try { (b.shape || b.wire).delete(); } catch { /* freed */ }
      postMessage({ type: 'result', reqId: msg.reqId, status, bodies: meshes, curves: lines, ms: Date.now() - t }, [...transferables(meshes), ...lines.map((c) => c.lines.buffer)]);
    } catch (err) {
      postMessage({ type: 'result', reqId: msg.reqId, status: {}, bodies: [], curves: [], error: message(err), ms: Date.now() - t });
    }
  } else if (msg.type === 'exportStep') {
    await ready;
    let bodies = [];
    try {
      const imports = await importsFor(msg.features, msg.upTo);
      const r = rebuild(msg.features, { upTo: msg.upTo, imports });
      bodies = r.bodies;
      const pick = msg.parts && msg.parts.length ? bodies.filter((b) => msg.parts.includes(b.id)) : bodies;
      const bytes = await exportStepBytes(pick);
      postMessage({ type: 'stepFile', reqId: msg.reqId, bytes }, [bytes.buffer]);
    } catch (err) {
      postMessage({ type: 'stepFile', reqId: msg.reqId, error: message(err) || 'Could not write the STEP file' });
    } finally {
      for (const b of bodies) try { b.shape.delete(); } catch { /* freed */ }
    }
  } else if (msg.type === 'importStep') {
    await ready;
    const t = Date.now();
    try {
      const read = readStep(msg.bytes);
      const result = meshStep(read, msg.fileName);
      // keep the solids for Part Studio Import features
      if (msg.fileId) stepFiles.set(msg.fileId, Promise.resolve(read));
      else for (const s of read.solids.values()) try { s.shape.delete(); } catch { /* freed */ }
      postMessage({ type: 'stepResult', reqId: msg.reqId, result, ms: Date.now() - t }, transferables(result.parts));
    } catch (err) {
      postMessage({ type: 'stepResult', reqId: msg.reqId, error: message(err) || 'Could not read this STEP file' });
    }
  }
};
