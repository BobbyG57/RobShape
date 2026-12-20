// Turns an Onshape export (made by exporter.js in an Onshape tab) into RobShape tabs:
//   - each Part Studio becomes a Part Studio tab with one Import feature holding its parts
//   - parts assemblies take from other documents, versions or configurations become imported files
//   - each Assembly becomes an Assembly tab: every part placed where Onshape had it, fixed / hidden kept,
//     subassemblies as rigid groups, Group mates as groups, and Fastened / Revolute / Slider / Planar
//     mates rebuilt on mate connectors at Onshape's own mate frames
// Feature history (sketches, extrudes...) cannot come across: Onshape only exports the resulting geometry.
import * as THREE from 'three';
import { kernel } from '../kernel/client';
import type { MeshPart, StepImport } from '../kernel/types';
import {
  emptyAssembly,
  emptyPartStudio,
  nextName,
  uid,
  type Assembly,
  type Group,
  type ImportedFile,
  type Instance,
  type Mate,
  type MateConnector,
  type MateType,
  type PartSource,
  type PartStudio,
  type RsDocument,
  type Tab,
} from '../model/document';
import { storeImport, storeStepBytes } from '../model/store';
import { connFrame } from '../assembly/solver';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

export interface OnshapeBundle {
  format: 'robshape-onshape';
  version: number;
  document: { id: string; name: string };
  partStudios: { elementId: string; name: string; parts: { partId: string; name: string; box?: number[] }[]; step: string | null }[];
  assemblies: { elementId: string; name: string; definition: Json }[];
  /** one STEP per source Part Studio; `parts` says which assembly parts (by key) it holds */
  external: { parts: { key: string; partId: string; name: string; partName?: string; box?: number[] }[]; step: string | null }[];
  problems: string[];
}

export const isOnshapeBundle = (x: unknown): x is OnshapeBundle => !!x && (x as OnshapeBundle).format === 'robshape-onshape';

/** Reads an exported file: gzip (from the exporter) or plain JSON. */
export async function readBundleFile(file: File): Promise<OnshapeBundle> {
  const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  const gz = head[0] === 0x1f && head[1] === 0x8b;
  const text = gz ? await new Response(file.stream().pipeThrough(new DecompressionStream('gzip'))).text() : await file.text();
  const data = JSON.parse(text);
  if (!isOnshapeBundle(data)) throw new Error('Not an Onshape export from RobShape');
  return data;
}

const MATE_TYPES: Record<string, MateType> = { FASTENED: 'fastened', REVOLUTE: 'revolute', SLIDER: 'slider', PLANAR: 'planar' };
const MATE_NAMES: Record<string, string> = {
  CYLINDRICAL: 'Cylindrical', PIN_SLOT: 'Pin slot', BALL: 'Ball', PARALLEL: 'Parallel', TANGENT: 'Tangent', WIDTH: 'Width',
};

/** Onshape transform: row-major 4x4 in metres -> column-major in mm. */
function toT(t: number[]): number[] {
  const m = new THREE.Matrix4().set(
    t[0], t[1], t[2], t[3] * 1000,
    t[4], t[5], t[6], t[7] * 1000,
    t[8], t[9], t[10], t[11] * 1000,
    0, 0, 0, 1,
  );
  return m.toArray();
}
const mm = (v: number[]): [number, number, number] => [v[0] * 1000, v[1] * 1000, v[2] * 1000];
const unit = (v: number[]): [number, number, number] => {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
};
const stepBytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;

export interface BundleImport {
  apply: (d: RsDocument) => RsDocument;
  firstTab: string | null;
  summary: string;
  problems: string[];
}

/**
 * Reads every STEP in the bundle with the kernel and builds the new tabs.
 * `onProgress` gets short status lines while the kernel works.
 */
export async function importOnshapeBundle(b: OnshapeBundle, existing: RsDocument, onProgress: (s: string) => void): Promise<BundleImport> {
  const problems = [...(b.problems ?? [])];
  const tabs: Tab[] = [];
  const imports: ImportedFile[] = [];
  const names = existing.tabs.map((t) => t.name);
  const tabName = (n: string) => {
    const name = names.includes(n) ? nextName(n, names) : n;
    names.push(name);
    return name;
  };

  // ---- Part Studios ----
  const local = new Map<string, { tab: string; byPart: Map<string, string> }>(); // elementId -> tab + partId -> body id
  for (const [k, ps] of b.partStudios.entries()) {
    const tab: PartStudio = emptyPartStudio(tabName(ps.name));
    tabs.push(tab);
    if (!ps.step) continue;
    onProgress(`Reading ${ps.name} (${k + 1} of ${b.partStudios.length})…`);
    const fileId = uid('stp');
    const bytes = stepBytes(ps.step);
    let res: StepImport;
    try {
      res = await kernel.importStep(bytes, ps.name + '.step', fileId);
    } catch (err) {
      problems.push(`Part Studio ${ps.name}: ${err instanceof Error ? err.message : err}`);
      continue;
    }
    await storeStepBytes(fileId, bytes);
    const featId = uid('f');
    tab.features = [{ id: featId, type: 'import', name: 'Onshape parts', file: fileId, fileName: ps.name + '.step' }];
    // Onshape part ids -> the import feature's body ids
    const byPart = new Map<string, string>();
    for (const [part, hit] of matchSolids(ps.parts, res.parts)) byPart.set(part.partId, `${featId}:${hit.id}`);
    local.set(ps.elementId, { tab: tab.id, byPart });
  }

  // ---- parts from other documents, versions or configurations ----
  const external = new Map<string, PartSource>();
  for (const [k, x] of b.external.entries()) {
    if (!x.step || !x.parts?.length) continue;
    const label = x.parts.map((p) => p.partName || p.name).join(', ');
    const fileName = (x.parts.length === 1 ? label : `${x.parts[0].partName || x.parts[0].name} and ${x.parts.length - 1} more`) + '.step';
    onProgress(`Reading linked parts: ${label} (${k + 1} of ${b.external.length})…`);
    try {
      const res = await kernel.importStep(stepBytes(x.step), fileName);
      if (!res.parts.length) throw new Error('no solid');
      const id = uid('imp');
      await storeImport(id, res.parts);
      imports.push({ id, name: fileName.replace(/\.step$/, ''), fileName, parts: res.parts.map((p) => ({ id: p.id, name: p.name })), occurrences: res.occurrences });
      for (const [want, hit] of matchSolids(x.parts.map((p) => ({ ...p, name: p.partName || p.name })), res.parts)) {
        external.set(want.key, { kind: 'import', file: id, part: hit.id });
      }
    } catch (err) {
      problems.push(`Linked parts ${label}: ${err instanceof Error ? err.message : err}`);
    }
  }

  // ---- Assemblies ----
  let mateCount = 0;
  const skippedMates = new Map<string, number>();
  for (const a of b.assemblies) {
    onProgress(`Building ${a.name}…`);
    const built = buildAssembly(a.name, a.definition, local, external, problems, skippedMates);
    built.asm.name = tabName(a.name);
    mateCount += built.asm.mates.length;
    tabs.push(built.asm);
  }
  if (skippedMates.size) {
    problems.push(
      'Mates RobShape does not have yet (parts stay where Onshape put them): ' +
        [...skippedMates].map(([t, n]) => `${n} ${MATE_NAMES[t] ?? t.toLowerCase()}`).join(', '),
    );
  }

  const nParts = tabs.filter((t) => t.kind === 'partStudio').length;
  const nAsm = tabs.length - nParts;
  const summary =
    `Imported ${b.document.name}: ${nParts} Part Studio${nParts === 1 ? '' : 's'}, ${nAsm} assembl${nAsm === 1 ? 'y' : 'ies'}` +
    (external.size ? `, ${external.size} linked part${external.size === 1 ? '' : 's'}` : '') +
    (mateCount ? `, ${mateCount} mate${mateCount === 1 ? '' : 's'}` : '');
  return {
    apply: (d) => ({
      ...d,
      name: d.name === 'Untitled document' ? b.document.name : d.name,
      tabs: [...d.tabs, ...tabs],
      imports: [...d.imports, ...imports],
    }),
    firstTab: (tabs.find((t) => t.kind === 'assembly') ?? tabs[0])?.id ?? null,
    summary,
    problems,
  };
}

/**
 * Onshape parts -> the solids of their STEP export. STEP solids carry the part names; parts that share a
 * name are told apart by the bounding box the exporter fetched (Part Studio coordinates, mm).
 */
function matchSolids<T extends { name: string; box?: number[] }>(wanted: T[], solids: MeshPart[]): [T, MeshPart][] {
  const unused = new Set(solids);
  const boxOf = (m: MeshPart) => {
    const b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    const v = m.vertices;
    for (let i = 0; i < v.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        if (v[i + k] < b[k]) b[k] = v[i + k];
        if (v[i + k] > b[k + 3]) b[k + 3] = v[i + k];
      }
    }
    return b;
  };
  const out: [T, MeshPart][] = [];
  // parts with a box first, so a box-less namesake cannot take their solid
  const order = [...wanted].sort((a, b) => Number(!!b.box) - Number(!!a.box));
  for (const w of order) {
    const named = [...unused].filter((s) => s.name === w.name);
    let hit = named[0];
    if (named.length > 1 && w.box) {
      const dist = (s: MeshPart) => boxOf(s).reduce((sum, v, k) => sum + Math.abs(v - w.box![k]), 0);
      hit = named.reduce((best, s) => (dist(s) < dist(best) ? s : best));
    }
    hit ??= [...unused][0];
    if (!hit) continue;
    unused.delete(hit);
    out.push([w, hit]);
  }
  return out;
}

function buildAssembly(
  name: string,
  def: Json,
  local: Map<string, { tab: string; byPart: Map<string, string> }>,
  external: Map<string, PartSource>,
  problems: string[],
  skippedMates: Map<string, number>,
): { asm: Assembly } {
  const asm = emptyAssembly(name);
  const root = def.rootAssembly;
  const subs: Json[] = def.subAssemblies ?? [];
  const subKey = (x: Json) => [x.documentId, x.elementId, x.documentMicroversion, x.fullConfiguration ?? x.configuration].join('|');
  const subByKey = new Map(subs.map((s) => [subKey(s), s]));

  // occurrence path -> Onshape instance
  const resolve = (path: string[]) => {
    let list: Json[] = root.instances;
    let inst: Json = null;
    for (let k = 0; k < path.length; k++) {
      inst = list.find((i) => i.id === path[k]);
      if (!inst) return null;
      if (k < path.length - 1) {
        const sub = subByKey.get(subKey(inst));
        if (!sub) return null;
        list = sub.instances;
      }
    }
    return inst;
  };

  const notes = new Map<string, number>();
  const count = (m: Map<string, number>, what: string) => m.set(what, (m.get(what) ?? 0) + 1);
  const byPath = new Map<string, Instance>();
  const pathKey = (p: string[]) => p.join('/');
  const missing = new Set<string>();
  for (const occ of root.occurrences ?? []) {
    const inst = resolve(occ.path);
    if (!inst || inst.type !== 'Part' || inst.suppressed) continue;
    let source: PartSource | undefined;
    if (inst.robshapeSource === 'local') {
      const ps = local.get(inst.elementId);
      const body = ps?.byPart.get(inst.partId);
      if (ps && body) source = { kind: 'studio', tab: ps.tab, part: body };
    } else if (inst.robshapeSource) source = external.get(inst.robshapeSource);
    if (!source) {
      missing.add(String(inst.name).replace(/\s*<\d+>$/, ''));
      continue;
    }
    const top = occ.path.length === 1;
    const i: Instance = { id: uid('i'), name: inst.name, source, fixed: top && !!occ.fixed, T: toT(occ.transform), ...(occ.hidden ? { hidden: true } : {}) };
    asm.instances.push(i);
    byPath.set(pathKey(occ.path), i);
  }
  if (missing.size) problems.push(`${name}: no geometry for ${[...missing].slice(0, 8).join(', ')}${missing.size > 8 ? '…' : ''}`);

  // every part under an occurrence path (a part itself, or all parts of a subassembly)
  const partsUnder = (path: string[]) => {
    const k = pathKey(path);
    return [...byPath.entries()].filter(([p]) => p === k || p.startsWith(k + '/')).map(([, i]) => i);
  };
  const groupOf = (gname: string, members: Instance[]): Group | null => {
    const uniq = [...new Set(members)];
    if (uniq.length < 2) return null;
    const W0inv = new THREE.Matrix4().fromArray(uniq[0].T).invert();
    const rel: Record<string, number[]> = {};
    for (const m of uniq.slice(1)) rel[m.id] = W0inv.clone().multiply(new THREE.Matrix4().fromArray(m.T)).toArray();
    return { id: uid('g'), name: gname, members: uniq.map((m) => m.id), rel };
  };

  // subassemblies are rigid in their parent (Onshape's default); a fixed subassembly fixes its parts
  for (const occ of root.occurrences ?? []) {
    if (occ.path.length !== 1) continue;
    const inst = resolve(occ.path);
    if (!inst || inst.type !== 'Assembly' || inst.suppressed) continue;
    const members = partsUnder(occ.path);
    if (occ.fixed) for (const m of members) m.fixed = true;
    const g = groupOf(inst.name, members);
    if (g) asm.groups.push(g);
  }

  for (const f of root.features ?? []) {
    const fd = f.featureData ?? {};
    if (f.featureType === 'mateGroup') {
      const members = (fd.occurrences ?? []).flatMap((o: Json) => partsUnder(o.occurrence ?? []));
      const g = groupOf(fd.name || 'Group', members);
      if (g) asm.groups.push({ ...g, ...(f.suppressed ? { suppressed: true } : {}) });
      continue;
    }
    if (f.featureType !== 'mate') continue;
    const type = MATE_TYPES[fd.mateType];
    if (!type) {
      skippedMates.set(fd.mateType, (skippedMates.get(fd.mateType) ?? 0) + 1);
      continue;
    }
    const ents: Json[] = fd.matedEntities ?? [];
    // a mate on a subassembly's part refers to it by its full path
    const instAt = (path: string[] = []) => byPath.get(pathKey(path)) ?? partsUnder(path)[0];
    if (ents.length === 1) {
      // mated to the assembly origin: Fastened holds the part where it is; others leave it free
      const inst = instAt(ents[0].matedOccurrence);
      if (inst && type === 'fastened' && !f.suppressed) inst.fixed = true;
      else if (inst) count(notes, 'mates to the assembly origin (the part is left free where it was)');
      continue;
    }
    if (ents.length !== 2) continue;
    const ends = ents.map((e) => {
      const inst = instAt(e.matedOccurrence);
      const cs = e.matedCS;
      if (!inst || !cs) return null;
      const mc: MateConnector = {
        id: uid('mc'), name: `${fd.name} (${inst.name})`, inst: inst.id, base: 'origin',
        offset: [0, 0, 0], angle: 0, flip: false, rot90: 0,
        frame: { origin: mm(cs.origin), z: unit(cs.zAxis), x: unit(cs.xAxis) },
      };
      return { inst, mc };
    });
    if (!ends[0] || !ends[1]) {
      count(notes, 'mates on parts that did not come across (surfaces, meshes or missing geometry)');
      continue;
    }
    if (ends[0].inst === ends[1].inst) continue;
    const [A, B] = ends as { inst: Instance; mc: MateConnector }[];
    asm.connectors.push(A.mc, B.mc);
    const mate: Mate = {
      id: uid('m'), name: fd.name || 'Mate', type,
      a: { inst: A.inst.id, conn: 'mc:' + A.mc.id }, b: { inst: B.inst.id, conn: 'mc:' + B.mc.id },
      // Onshape mates line the two frames up (same Z), which is RobShape's Flip
      flip: true, rot90: 0, value: 0,
      ...(f.suppressed ? { suppressed: true } : {}),
    };
    if (!setMateValues(mate, A, B)) {
      // Onshape had this mate unsolved (its frames do not line up); keep it, switched off
      mate.suppressed = true;
      count(notes, 'mates that were not solved in Onshape (brought in suppressed)');
    }
    asm.mates.push(mate);
  }
  for (const [what, n] of notes) problems.push(`${name}: ${n} ${what}`);

  // like Onshape, something has to hold the assembly in place
  if (asm.instances.length && !asm.instances.some((i) => i.fixed)) asm.instances[0].fixed = true;
  return { asm };
}

/**
 * The mate's motion and offset that reproduce where Onshape put the parts:
 * with Flip, W(b) = W(a)·Fa·[trans(offset)·rotZ(offset angle)·motion]·Fb⁻¹.
 */
function setMateValues(m: Mate, A: { inst: Instance; mc: MateConnector }, B: { inst: Instance; mc: MateConnector }): boolean {
  const frame = (mc: MateConnector) => connFrame({ id: '', name: '', ...mc.frame! });
  const Wa = new THREE.Matrix4().fromArray(A.inst.T), Wb = new THREE.Matrix4().fromArray(B.inst.T);
  const rel = frame(A.mc).invert().multiply(Wa.invert()).multiply(Wb).multiply(frame(B.mc));
  const e = rel.elements;
  // every supported mate keeps the two Z axes together; anything else was an unsolved mate
  if (Math.hypot(e[8], e[9], e[10] - 1) > 1e-4) return false;
  const [x, y, z] = [e[12], e[13], e[14]];
  const angle = (Math.atan2(e[1], e[0]) * 180) / Math.PI;
  const clean = (v: number) => (Math.abs(v) < 1e-6 ? 0 : +v.toFixed(6));
  if (m.type === 'fastened') {
    if (Math.hypot(x, y, z) > 1e-6 || Math.abs(angle) > 1e-6) m.offset = { x: clean(x), y: clean(y), z: clean(z), angle: clean(angle) };
  } else if (m.type === 'revolute') {
    m.value = clean(angle);
    if (Math.hypot(x, y, z) > 1e-6) m.offset = { x: clean(x), y: clean(y), z: clean(z), angle: 0 };
  } else if (m.type === 'slider') {
    m.value = clean(z);
    if (Math.hypot(x, y) > 1e-6 || Math.abs(angle) > 1e-6) m.offset = { x: clean(x), y: clean(y), z: 0, angle: clean(angle) };
  } else if (m.type === 'planar') {
    m.u = clean(x);
    m.v = clean(y);
    m.value = clean(angle);
    if (Math.abs(z) > 1e-6) m.offset = { x: 0, y: 0, z: clean(z), angle: 0 };
  }
  return true;
}

/**
 * A STEP file as new tabs: a Part Studio with an Import feature (every part where the file put it), plus an
 * Assembly with one instance per part when the file has an assembly tree. Onshape exports become this way too
 * when they are plain STEP files.
 */
export async function importStepAsTabs(file: File, existing: RsDocument): Promise<BundleImport> {
  const bytes = await file.arrayBuffer();
  const fileId = uid('stp');
  const base = file.name.replace(/\.(step|stp)$/i, '');
  const res = await kernel.importStep(bytes, file.name, fileId);
  await storeStepBytes(fileId, bytes);
  const names = existing.tabs.map((t) => t.name);
  const psName = names.includes(base) ? nextName(base, names) : base;
  names.push(psName);
  const ps = emptyPartStudio(psName);
  const featId = uid('f');
  ps.features = [{ id: featId, type: 'import', name: base, file: fileId, fileName: file.name }];
  const tabs: Tab[] = [ps];
  if (res.assembly) {
    // the Import feature already places every copy; the assembly takes each one where it sits
    const asm = emptyAssembly(nextName(base + ' assembly', names).replace(/ 1$/, ''));
    const count = new Map<string, number>();
    const partName = new Map(res.parts.map((p) => [p.id, p.name]));
    const I = new THREE.Matrix4().toArray();
    for (const o of res.occurrences) {
      const k = (count.get(o.part) ?? 0) + 1;
      count.set(o.part, k);
      asm.instances.push({
        id: uid('i'),
        name: `${partName.get(o.part) ?? 'Part'} <${k}>`,
        source: { kind: 'studio', tab: ps.id, part: `${featId}:${o.part}${k > 1 ? '#' + k : ''}` },
        fixed: asm.instances.length === 0,
        T: I,
      });
    }
    tabs.push(asm);
  }
  const n = res.occurrences.length;
  return {
    apply: (d) => ({ ...d, tabs: [...d.tabs, ...tabs] }),
    firstTab: tabs[tabs.length - 1].id,
    summary: `Imported ${file.name}: ${n} part${n === 1 ? '' : 's'}${res.assembly ? ' and an assembly' : ''}`,
    problems: [],
  };
}
