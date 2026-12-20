// The Onshape exporter. It runs inside an Onshape document tab (as a bookmarklet), using the
// signed-in browser session, which Onshape does not count against API call limits. It saves one file,
// "<document>.robshape-onshape.gz", that RobShape imports in one go:
//   partStudios  every Part Studio of the document as one STEP (all its parts) + part names and ids
//   assemblies   every Assembly's definition: instances, placements, fixed / hidden, mates and mate groups
//   external     STEPs of the parts assemblies take from other documents, versions or configurations,
//                one per source Part Studio (all the parts needed from it), with the part each solid is
//
// This function must stay self-contained (no imports, no outside names): it is turned into a
// javascript: link with Function.prototype.toString().
export function onshapeExporter() {
  const m = /\/documents\/([0-9a-f]{24})\/(w|v)\/([0-9a-f]{24})/.exec(location.pathname);
  if (!/onshape\.com$/.test(location.hostname) || !m) {
    alert('RobShape export: open the Onshape document you want to export, then click the bookmark again.');
    return;
  }
  if (window.__robshapeExporting) return;
  window.__robshapeExporting = true;
  const did = m[1], wv = m[2], wvid = m[3];

  // ---- progress box ----
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;top:56px;right:16px;z-index:2147483647;width:340px;background:#fff;border:1px solid #2b6fdb;' +
    'border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.18);font:13px/1.45 system-ui,sans-serif;color:#1d2a3a;padding:12px 14px';
  const title = document.createElement('div');
  title.style.cssText = 'font-weight:600;color:#2b6fdb;margin-bottom:6px';
  title.textContent = 'RobShape export';
  const line = document.createElement('div');
  const bar = document.createElement('div');
  bar.style.cssText = 'height:4px;background:#e3ebf8;border-radius:2px;margin-top:8px;overflow:hidden';
  const fill = document.createElement('div');
  fill.style.cssText = 'height:100%;width:0;background:#2b6fdb;transition:width .3s';
  bar.appendChild(fill);
  const close = document.createElement('button');
  close.textContent = 'Close';
  close.style.cssText = 'display:none;margin-top:10px;border:1px solid #2b6fdb;background:#2b6fdb;color:#fff;border-radius:4px;padding:3px 12px;cursor:pointer';
  close.onclick = () => box.remove();
  box.append(title, line, bar, close);
  document.body.appendChild(box);
  const say = (t, frac) => {
    line.textContent = t;
    if (frac != null) fill.style.width = Math.round(frac * 100) + '%';
  };
  const done = (t) => {
    say(t, 1);
    close.style.display = 'inline-block';
    window.__robshapeExporting = false;
  };

  // ---- API helpers (same-origin, session cookies) ----
  const xsrf = decodeURIComponent((/XSRF-TOKEN=([^;]+)/.exec(document.cookie) || [])[1] || '');
  const headers = { Accept: 'application/json', 'Content-Type': 'application/json', 'X-XSRF-TOKEN': xsrf };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function call(path, opts, asText) {
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(path.startsWith('/api/') ? path : '/api/v6' + path, Object.assign({ headers, credentials: 'include' }, opts || {}));
      // Onshape throttles bursts of exports: wait as long as it asks (or longer each time), then try again
      if ((r.status === 429 || r.status >= 500) && attempt < 10) {
        const after = Number(r.headers.get('Retry-After'));
        say(`Onshape asked to slow down; waiting…`);
        await sleep(after > 0 ? after * 1000 + 500 : Math.min(60000, 3000 * 2 ** attempt));
        continue;
      }
      if (!r.ok) throw new Error(r.status + ' on ' + path.split('?')[0]);
      return asText ? r.text() : r.json();
    }
  }
  async function translate(d, wvm, wvmid, eid, body) {
    const start = await call(`/partstudios/d/${d}/${wvm}/${wvmid}/e/${eid}/translations`, {
      method: 'POST',
      body: JSON.stringify(Object.assign({ formatName: 'STEP', storeInDocument: false }, body)),
    });
    let t = start;
    for (let i = 0; i < 400 && t.requestState === 'ACTIVE'; i++) {
      await sleep(i < 6 ? 700 : 1500);
      t = await call('/translations/' + start.id);
    }
    if (t.requestState !== 'DONE' || !t.resultExternalDataIds || !t.resultExternalDataIds.length) throw new Error(t.failureReason || 'STEP export failed');
    return call(`/documents/d/${t.documentId}/externaldata/${t.resultExternalDataIds[0]}`, { headers: { 'X-XSRF-TOKEN': xsrf } }, true);
  }
  async function pool(items, n, fn) {
    let next = 0;
    const run = async () => { while (next < items.length) { const i = next++; await fn(items[i], i); } };
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, run));
  }
  const isDefaultConfig = (c) => !c || c === 'default';
  // Parts that share a name (common with imported vendor parts) are told apart by their bounding box (mm).
  async function addBoxes(parts, d, wvm, wvmid, eid, configuration) {
    const nameOf = (p) => p.partName || p.name;
    const count = new Map();
    for (const p of parts) count.set(nameOf(p), (count.get(nameOf(p)) || 0) + 1);
    const q = configuration ? '?configuration=' + encodeURIComponent(configuration) : '';
    for (const p of parts) {
      if (count.get(nameOf(p)) < 2) continue;
      try {
        const b = await call(`/parts/d/${d}/${wvm}/${wvmid}/e/${eid}/partid/${encodeURIComponent(p.partId)}/boundingboxes${q}`);
        p.box = [b.lowX, b.lowY, b.lowZ, b.highX, b.highY, b.highZ].map((v) => v * 1000);
      } catch (err) { /* matched in order instead */ }
    }
  }

  (async () => {
    say('Reading the document…', 0.02);
    const doc = await call(`/documents/${did}`);
    const elements = await call(`/documents/d/${did}/${wv}/${wvid}/elements`);
    const studios = elements.filter((e) => e.elementType === 'PARTSTUDIO');
    const asms = elements.filter((e) => e.elementType === 'ASSEMBLY');
    const bundle = {
      format: 'robshape-onshape', version: 1, exportedAt: new Date().toISOString(),
      document: { id: did, name: doc.name, wvm: wv, wvmId: wvid },
      partStudios: [], assemblies: [], external: [], problems: [],
    };
    const studioIds = new Set(studios.map((e) => e.id));

    // assembly definitions first: they say which outside parts are needed
    for (const e of asms) {
      say(`Assembly ${e.name}…`, 0.05);
      try {
        const definition = await call(`/assemblies/d/${did}/${wv}/${wvid}/e/${e.id}?includeMateFeatures=true&includeMateConnectors=true&includeNonSolids=false`);
        bundle.assemblies.push({ elementId: e.id, name: e.name, definition });
      } catch (err) {
        bundle.problems.push(`Assembly ${e.name}: ${err.message}`);
      }
    }
    const external = new Map();
    const subKey = (x) => [x.documentId, x.elementId, x.documentMicroversion].join('|');
    for (const a of bundle.assemblies) {
      const d = a.definition;
      // parts inside a subassembly taken from another document's version come from that version too
      const subVersion = new Map();
      for (const i of [...d.rootAssembly.instances, ...(d.subAssemblies || []).flatMap((s) => s.instances)]) {
        if (i.type === 'Assembly' && i.documentVersion) subVersion.set(subKey(i), { doc: i.documentId, v: i.documentVersion });
      }
      const all = [
        ...d.rootAssembly.instances.map((i) => [i, null]),
        ...(d.subAssemblies || []).flatMap((s) => s.instances.map((i) => [i, subVersion.get(subKey(s)) || null])),
      ];
      for (const [i, inherited] of all) {
        if (i.type !== 'Part' || i.suppressed) continue;
        const version = i.documentVersion || (inherited && inherited.doc === i.documentId ? inherited.v : '');
        const local = i.documentId === did && !version && isDefaultConfig(i.configuration) && studioIds.has(i.elementId);
        // tell the importer where each part instance's geometry is: 'local' (a Part Studio here) or an external key
        i.robshapeSource = local ? 'local' : [i.documentId, version, i.elementId, i.configuration || '', i.partId].join('|');
        if (local) continue;
        const key = i.robshapeSource;
        // one export per source Part Studio (and configuration), holding every part needed from it
        const where = version ? ['v', version] : i.documentId === did ? [wv, wvid] : null;
        const groupKey = [i.documentId, version, i.elementId, i.configuration || ''].join('|');
        let g = external.get(groupKey);
        if (!g) {
          g = { documentId: i.documentId, wvm: where && where[0], wvmId: where && where[1], elementId: i.elementId,
            configuration: i.configuration || '', parts: [], step: null };
          external.set(groupKey, g);
        }
        if (!g.parts.some((p) => p.key === key)) g.parts.push({ key, partId: i.partId, name: String(i.name || 'Part').replace(/\s*<\d+>$/, ''), standard: !!i.isStandardContent });
      }
    }

    const jobs = studios.map((e) => ({ kind: 'studio', e })).concat([...external.values()].map((x) => ({ kind: 'part', x })));
    const nLinked = [...external.values()].reduce((s, g) => s + g.parts.length, 0);
    let finished = 0;
    say(`Exporting ${studios.length} Part Studio${studios.length === 1 ? '' : 's'} and ${nLinked} linked part${nLinked === 1 ? '' : 's'}…`, 0.1);
    await pool(jobs, 2, async (job) => {
      try {
        if (job.kind === 'studio') {
          const e = job.e;
          const parts = await call(`/parts/d/${did}/${wv}/${wvid}/e/${e.id}`);
          const solids = parts.filter((p) => p.bodyType === 'solid' && !p.isMesh);
          const entry = { elementId: e.id, name: e.name, parts: solids.map((p) => ({ partId: p.partId, name: p.name })), step: null };
          await addBoxes(entry.parts, did, wv, wvid, e.id, '');
          if (solids.length) entry.step = await translate(did, wv, wvid, e.id, {});
          bundle.partStudios.push(entry);
        } else {
          const x = job.x;
          if (!x.wvm) throw new Error('no version to export from');
          // the parts' own names (instances can be renamed), to tell the exported solids apart
          try {
            const q = x.configuration ? '?configuration=' + encodeURIComponent(x.configuration) : '';
            const list = await call(`/parts/d/${x.documentId}/${x.wvm}/${x.wvmId}/e/${x.elementId}${q}`);
            for (const p of x.parts) p.partName = (list.find((l) => l.partId === p.partId) || {}).name;
          } catch (err) { /* instance names will do */ }
          await addBoxes(x.parts, x.documentId, x.wvm, x.wvmId, x.elementId, x.configuration);
          x.step = await translate(x.documentId, x.wvm, x.wvmId, x.elementId, { partIds: x.parts.map((p) => p.partId).join(','), configuration: x.configuration || undefined });
          bundle.external.push(x);
        }
      } catch (err) {
        const what = job.kind === 'studio' ? 'Part Studio ' + job.e.name : 'Linked part' + (job.x.parts.length > 1 ? 's ' : ' ') + job.x.parts.map((p) => p.name).join(', ');
        bundle.problems.push(`${what}: ${err.message}`);
        if (job.kind === 'part') bundle.external.push(job.x);
      }
      finished++;
      say(`Exported ${finished} of ${jobs.length}…`, 0.1 + 0.85 * (finished / Math.max(1, jobs.length)));
    });
    // keep the document's tab order
    const order = new Map(elements.map((e, i) => [e.id, i]));
    bundle.partStudios.sort((a, b) => order.get(a.elementId) - order.get(b.elementId));

    if (window.__robshapeKeepBundle) { window.__robshapeBundle = bundle; return done('Kept the export in the page (test mode).'); }
    say('Saving the file…', 0.97);
    const json = new Blob([JSON.stringify(bundle)], { type: 'application/json' });
    const gz = await new Response(json.stream().pipeThrough(new CompressionStream('gzip'))).blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(gz);
    a.download = `${String(doc.name).replace(/[\\/:*?"<>|]+/g, '_')}.robshape-onshape.gz`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    const n = bundle.problems.length;
    done(`Saved ${a.download}. Open it in RobShape with Document menu > Import.` + (n ? ` ${n} item${n === 1 ? '' : 's'} could not be exported; RobShape lists them after import.` : ''));
  })().catch((err) => done('Export failed: ' + (err && err.message ? err.message : err)));
}

/** The bookmarklet link for the exporter. */
export const exporterBookmarklet = () => 'javascript:' + encodeURIComponent('(' + onshapeExporter.toString() + ')();void 0');
