// rs: RobShape from the command line, without the browser. Reads and writes .robshape files, runs the
// same commands as the app (src/commands/commands.ts) and rebuilds with the same geometry kernel, so a
// change can be checked before anyone opens the file. This is how Claude reads and edits documents.
//
//   npm run rs -- help                                   every command and its inputs
//   npm run rs -- new part.robshape "Bracket"            a new empty document
//   npm run rs -- inspect part.robshape [--geometry] [--tab "Part Studio 1"] [--part ex1]
//                                                        tabs, features (built or the error), parts; with
//                                                        --geometry every face and edge with its number
//   npm run rs -- run part.robshape part.extrude '{"depth": 25}' [--out other.robshape]
//                                                        apply a command, rebuild, report, save
//   npm run rs -- step part.robshape out.step [--tab "Part Studio 1"]   export the parts as STEP
//
// Lengths are mm unless a unit is given ("1/2 in"). Faces and edges are {part, face|edge} with the
// numbers inspect --geometry prints; the kernel turns them into stable references on save.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import opencascade from 'replicad-opencascadejs';
// @ts-expect-error plain JS kernel
import { init, rebuild, readStep, meshBodies, exportStepBytes } from '../src/kernel/kernel.js';
// @ts-expect-error plain JS kernel
import { edgeSig, faceSig } from '../src/kernel/refs.js';
import { describeCommands, findTab, runCommand, CommandError, type PartName } from '../src/commands/commands';
import { encodeDocFile, parseDocFile, type DocFile } from '../src/model/docFile';
import { blankDocument } from '../src/model/library';
import { findConnector, updateMateRefs, type PartNow } from '../src/assembly/mateRefs';
import type { MeshPart } from '../src/kernel/types';
import type { Assembly, Feature, MateRef, PartStudio, RsDocument } from '../src/model/document';

const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : 'true';
  argv.splice(i, v === 'true' ? 1 : 2);
  return v;
};
const out = (s: string) => process.stdout.write(s + '\n');
const die = (s: string): never => { process.stderr.write(s + '\n'); process.exit(1); };

let kernelReady: Promise<void> | null = null;
function kernel() {
  kernelReady ??= (async () => {
    const require = createRequire(import.meta.url);
    await init(opencascade, readFileSync(require.resolve('replicad-opencascadejs/wasm')));
  })();
  return kernelReady;
}

async function load(path: string): Promise<DocFile> {
  if (!existsSync(path)) die(`No file ${path}`);
  return parseDocFile(new Blob([readFileSync(path)]));
}
async function save(path: string, f: DocFile) {
  const blob = await encodeDocFile({ ...f, saved: new Date().toISOString() });
  writeFileSync(path, Buffer.from(await blob.arrayBuffer()));
}

/** Rebuild a Part Studio like the app: imports from the file's STEP bytes, up to the rollback bar. */
async function build(f: DocFile, ps: PartStudio) {
  await kernel();
  const imports = new Map();
  for (const ft of ps.features) {
    if (ft.type === 'import' && !imports.has(ft.file)) {
      const step = f.files[ft.file]?.step;
      if (step) imports.set(ft.file, readStep(step));
    }
  }
  const upTo = ps.rollback ?? ps.features.length;
  return rebuild(ps.features, { upTo, imports });
}

/** Adopt the kernel's re-found references (signatures), like the editor does, so the saved file is stable. */
function adoptFixes(ps: PartStudio, status: Record<string, { fixed?: Feature }>): PartStudio {
  const features = ps.features.map((ft) => status[ft.id]?.fixed ?? ft);
  return features.some((x, i) => x !== ps.features[i]) ? { ...ps, features } : ps;
}

type Meshes = Map<string, PartNow>;
/** Parts of the given Part Studios as an assembly sees them, by "tab part". */
async function partsNow(f: DocFile, doc: RsDocument, tabs: Set<string>): Promise<Meshes> {
  const out: Meshes = new Map();
  for (const ps of doc.tabs) {
    if (ps.kind !== 'partStudio' || !tabs.has(ps.id)) continue;
    const r = await build({ ...f, doc }, ps);
    const complete = ps.rollback == null && ps.features.every((ft) => r.status[ft.id]?.ok && !ft.suppressed);
    for (const mesh of meshBodies(r.bodies) as MeshPart[]) out.set(`${ps.id} ${mesh.id}`, { mesh, current: true, complete });
    for (const b of r.bodies) try { b.shape.delete(); } catch { /* freed */ }
  }
  return out;
}
const assemblies = (doc: RsDocument) => doc.tabs.filter((t): t is Assembly => t.kind === 'assembly' && t.mates.length + t.connectors.length > 0);
/** Part Studios whose parts the assemblies with mates use. */
const matedStudios = (doc: RsDocument) => new Set(assemblies(doc).flatMap((t) => t.instances.flatMap((i) => (i.source.kind === 'studio' ? [i.source.tab] : []))));
const lookup = (parts: Meshes) => (i: { source: Assembly['instances'][number]['source'] }) => (i.source.kind === 'studio' ? parts.get(`${i.source.tab} ${i.source.part}`) : undefined);
/** Some mate reference has no signature yet (older files, or mates made by a command). */
const unsigned = (doc: RsDocument) => assemblies(doc).some((t) => t.mates.some((m) => [m.a, m.b].some((r) => !r.s && /^[ef]\d/.test(r.conn))) || t.connectors.some((c) => (c.frame ? !c.anchor : !c.s && /^[ef]\d/.test(c.base))));

/** Mates whose face or edge is gone, one line each. */
function lostMates(doc: RsDocument, parts: Meshes) {
  const lines: string[] = [];
  for (const t of assemblies(doc)) {
    const isLost = (r: MateRef) => {
      const inst = t.instances.find((i) => i.id === r.inst);
      const mc = r.conn.startsWith('mc:') ? t.connectors.find((c) => c.id === r.conn.slice(3)) : undefined;
      const mesh = inst && lookup(parts)(inst)?.mesh;
      if (!mesh || mc?.frame) return false;
      return !(mc ? findConnector(mesh, mc.base, mc.s) : findConnector(mesh, r.conn, r.s));
    };
    for (const m of t.mates) if (isLost(m.a) || isLost(m.b)) lines.push(`  mate ${m.name} in ${t.name}: Missing item, its face or edge is gone. Mate it again.`);
  }
  return lines;
}

const fmt = (a?: number[]) => (a ? `(${a.map((v) => +v.toFixed(3)).join(', ')})` : '');

function statusLine(ft: Feature, st?: { ok: boolean; error?: string; warning?: string; suppressed?: boolean }) {
  const mark = !st ? 'rolled back' : st.suppressed ? 'suppressed' : st.ok ? (st.warning ? `ok, warning: ${st.warning}` : 'ok') : `FAILED: ${st.error}`;
  return `  ${ft.name.padEnd(22)} ${ft.type.padEnd(9)} ${ft.id.padEnd(16)} ${mark}`;
}

const kind = (k: string) => (k === 'CYLINDRE' ? 'CYLINDER' : k).padEnd(9);

async function inspect(path: string) {
  const geometry = flag('--geometry') === 'true';
  const onlyTab = flag('--tab');
  const onlyPart = flag('--part');
  const f = await load(path);
  const doc = f.doc;
  out(`${doc.name}  (units ${doc.units ?? 'mm'}, saved ${f.saved || 'unknown'}, ${f.versions?.length ?? 0} versions)`);
  if (doc.variables?.length) out(`\nVariables:\n${doc.variables.map((v) => `  #${v.name.padEnd(20)} ${v.value}${v.kind === 'length' ? ' mm' : ''}${v.expr ? `  = ${v.expr}` : ''}`).join('\n')}`);
  for (const tab of doc.tabs) {
    if (onlyTab && tab.id !== onlyTab && tab.name.toLowerCase() !== onlyTab.toLowerCase()) continue;
    if (tab.kind === 'assembly') {
      out(`\nAssembly "${tab.name}" (${tab.id}): ${tab.instances.length} instances, ${tab.mates.length} mates, ${tab.groups.length} groups`);
      for (const i of tab.instances) out(`  ${i.name.padEnd(24)} ${i.id.padEnd(18)} ${i.fixed ? 'fixed ' : ''}from ${i.source.kind === 'studio' ? `${doc.tabs.find((t) => t.id === (i.source as { tab: string }).tab)?.name ?? '?'} / ${i.source.part}` : `import ${i.source.file} / ${i.source.part}`}`);
      for (const m of tab.mates) out(`  mate ${m.name}: ${m.type} ${m.a.inst}.${m.a.conn} -> ${m.b.inst}.${m.b.conn}${m.type === 'fastened' ? '' : `, value ${m.value}`}${Object.entries(m.exprs ?? {}).map(([k, x]) => `, ${k} = ${x}`).join('')}${m.suppressed ? ' (suppressed)' : ''}`);
      continue;
    }
    const r = await build(f, tab);
    out(`\nPart Studio "${tab.name}" (${tab.id})${tab.rollback != null ? `, rolled back to feature ${tab.rollback}` : ''}`);
    tab.features.forEach((ft) => out(statusLine(ft, r.status[ft.id])));
    out(`  parts:`);
    const meshes = geometry ? meshBodies(r.bodies) : [];
    r.bodies.forEach((b: { id: string; name: string; shape: { boundingBox: { bounds: number[][] }; faces: unknown[]; edges: unknown[] } }, bi: number) => {
      const [lo, hi] = b.shape.boundingBox.bounds;
      out(`    ${b.name}  part id ${b.id}  box ${fmt(lo)} to ${fmt(hi)}  ${b.shape.faces.length} faces, ${b.shape.edges.length} edges`);
      if (!geometry || (onlyPart && b.id !== onlyPart && b.name !== onlyPart)) return;
      b.shape.faces.forEach((_x, i) => {
        const s = faceSig(b.shape, i);
        out(`      face ${String(i).padStart(3)}  ${kind(s.k)} centre ${fmt(s.p)}${s.n ? ` normal ${fmt(s.n)}` : ''}${s.d ? ` axis ${fmt(s.d)}` : ''}${s.r ? ` r ${+s.r.toFixed(3)}` : ''}${s.a ? ` area ${+s.a.toFixed(2)}` : ''}`);
      });
      b.shape.edges.forEach((_x, i) => {
        const s = edgeSig(b.shape, i);
        out(`      edge ${String(i).padStart(3)}  ${kind(s.k)} mid ${fmt(s.p)}${s.d ? ` dir ${fmt(s.d)}` : ''}${s.r ? ` r ${+s.r.toFixed(3)}` : ''} length ${+s.l.toFixed(3)}${meshes[bi]?.edgeSmooth?.[i] ? ' (smooth, not filletable)' : ''}`);
      });
      const conns = (meshes[bi]?.connectors ?? []) as { id: string; name: string }[];
      if (conns.length) out(`      mate connectors: ${conns.slice(0, 60).map((c) => `${c.id} (${c.name})`).join('; ')}${conns.length > 60 ? ` ... ${conns.length - 60} more` : ''}`);
    });
    for (const b of r.bodies) try { b.shape.delete(); } catch { /* freed */ }
  }
}

async function run(path: string, id: string, json: string | undefined) {
  const target = flag('--out') ?? path;
  const f = await load(path);
  let args: Record<string, unknown> = {};
  if (json) {
    try { args = JSON.parse(json); } catch { die(`Inputs must be JSON, e.g. '{"depth": 25}' (got ${json})`); }
  }
  // names like "Part 1" only exist after a build, so build first when the inputs name parts
  const parts: PartName[] = [];
  if (/"(part|b|targets|tools|scope)"\s*:/.test(json ?? '')) {
    for (const ps of f.doc.tabs.filter((t): t is PartStudio => t.kind === 'partStudio')) {
      const r = await build(f, ps);
      for (const b of r.bodies) {
        parts.push({ tab: ps.id, id: b.id, name: b.name });
        try { b.shape.delete(); } catch { /* freed */ }
      }
    }
  }
  // sign mates made before signatures existed on the parts as they were, so they survive this command
  if (unsigned(f.doc)) f.doc = updateMateRefs(f.doc, lookup(await partsNow(f, f.doc, matedStudios(f.doc)))) ?? f.doc;
  let res;
  try {
    res = runCommand(f.doc, id, args, parts);
  } catch (err) {
    die(err instanceof CommandError ? `${id}: ${err.message}` : String(err));
  }
  let doc = res!.doc;
  // rebuild the Part Studio the command touched (or every one), report, and keep the kernel's stable refs
  const studios = doc.tabs.filter((t): t is PartStudio => t.kind === 'partStudio');
  const touched = studios.filter((t) => JSON.stringify(t) !== JSON.stringify(f.doc.tabs.find((o) => o.id === t.id)));
  let failed = false;
  for (const ps of touched) {
    const r = await build({ ...f, doc }, ps);
    const fixed = adoptFixes(ps, r.status);
    doc = { ...doc, tabs: doc.tabs.map((t) => (t.id === ps.id ? fixed : t)) };
    out(`Part Studio "${ps.name}":`);
    ps.features.forEach((ft) => out(statusLine(ft, r.status[ft.id])));
    out(`  ${r.bodies.length} part${r.bodies.length === 1 ? '' : 's'}: ${r.bodies.map((b: { name: string; id: string }) => `${b.name} (${b.id})`).join(', ')}`);
    if (Object.values(r.status).some((s) => !(s as { ok: boolean }).ok)) failed = true;
    for (const b of r.bodies) try { b.shape.delete(); } catch { /* freed */ }
  }
  const mated = matedStudios(doc);
  if (mated.size && (touched.some((t) => mated.has(t.id)) || unsigned(doc))) {
    const now = await partsNow(f, doc, mated);
    doc = updateMateRefs(doc, lookup(now)) ?? doc;
    const lost = lostMates(doc, now);
    lost.forEach(out);
    if (lost.length) failed = true;
  }
  await save(target, { ...f, doc });
  if (res!.created) out(`created ${res!.created.kind} "${res!.created.name}" (${res!.created.id})`);
  out(`saved ${target}${failed ? ' (something failed: see above)' : ''}`);
}

async function main() {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case 'help':
    case undefined:
      out(describeCommands());
      break;
    case 'new': {
      const [path, name] = rest;
      if (!path) die('rs new <file.robshape> [name]');
      if (existsSync(path)) die(`${path} already exists`);
      await save(path, { format: 'robshape-document', version: 1, saved: '', doc: blankDocument(name ?? 'Untitled document'), files: {} });
      out(`saved ${path}`);
      break;
    }
    case 'inspect':
      await inspect(rest[0] ?? die('rs inspect <file.robshape>'));
      break;
    case 'run':
      await run(rest[0] ?? die('rs run <file> <command> [json]'), rest[1] ?? die('Which command? (rs help lists them)'), rest[2]);
      break;
    case 'step': {
      const tabName = flag('--tab');
      const [path, target] = rest;
      if (!path || !target) die('rs step <file.robshape> <out.step> [--tab name]');
      const f = await load(path);
      const ps = findTab(f.doc, tabName, 'partStudio');
      const r = await build(f, ps);
      writeFileSync(target, Buffer.from(await exportStepBytes(r.bodies)));
      out(`wrote ${r.bodies.length} parts to ${target}`);
      break;
    }
    default:
      die(`Unknown: ${cmd}. Use help, new, inspect, run or step.`);
  }
}

main().then(() => process.exit(0), (err) => die(err instanceof Error ? err.stack ?? err.message : String(err)));
