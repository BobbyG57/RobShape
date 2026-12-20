// Reads the product structure of a STEP file as text, without OpenCascade:
// which solids exist, their names and colours, and where every copy of them sits.
//
//   PRODUCT ... PRODUCT_DEFINITION (pd)      a part or an (sub)assembly
//   SHAPE_DEFINITION_REPRESENTATION          pd -> its shape representation
//   SHAPE_REPRESENTATION_RELATIONSHIP        shape rep -> the B-rep representation holding the solids
//   NEXT_ASSEMBLY_USAGE_OCCURRENCE (nauo)    parent pd uses child pd, placed by
//   CONTEXT_DEPENDENT_SHAPE_REPRESENTATION   (REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION + ITEM_DEFINED_TRANSFORMATION)
//   MAPPED_ITEM                              the other way some exporters place a representation inside another
//   STYLED_ITEM -> ... -> COLOUR_RGB         the colour of a solid
//
// Onshape exports a Part Studio, and small assemblies, as one product holding many named solids
// (MANIFOLD_SOLID_BREP('Part name', ...)). Larger assemblies keep their tree with NAUOs.
// The result lists every solid item once (`solids`) and every placed copy of it (`occurrences`),
// with transforms in millimetres, column-major (three.js order).

/** Split the DATA section into raw entity records: id -> { type, args } (args parsed lazily). */
export function parseStepText(text) {
  const start = text.search(/\bDATA\s*;/);
  const body = start >= 0 ? text.slice(start).replace(/^DATA\s*;/, '') : text;
  const raw = new Map();
  let i = 0;
  const n = body.length;
  let rec = '';
  let inStr = false;
  while (i < n) {
    const c = body[i];
    if (inStr) {
      rec += c;
      if (c === "'") {
        if (body[i + 1] === "'") { rec += "'"; i += 2; continue; }
        inStr = false;
      }
      i++;
      continue;
    }
    if (c === "'") { inStr = true; rec += c; i++; continue; }
    if (c === '/' && body[i + 1] === '*') {
      const e = body.indexOf('*/', i + 2);
      i = e < 0 ? n : e + 2;
      continue;
    }
    if (c === ';') {
      const m = /^\s*#(\d+)\s*=\s*([\s\S]*)$/.exec(rec);
      if (m) raw.set(Number(m[1]), m[2].trim());
      else if (/^\s*ENDSEC\s*$/.test(rec)) break;
      rec = '';
      i++;
      continue;
    }
    rec += c;
    i++;
  }
  return new StepModel(raw);
}

/** Parse "TYPE(args)" or a complex "( A(args) B(args) )" record. */
function parseRecord(src) {
  const p = { s: src, i: 0 };
  ws(p);
  if (p.s[p.i] === '(') {
    // complex entity: a list of simple records
    p.i++;
    const parts = {};
    for (;;) {
      ws(p);
      if (p.s[p.i] === ')' || p.i >= p.s.length) break;
      const name = keyword(p);
      ws(p);
      const args = p.s[p.i] === '(' ? list(p) : [];
      parts[name] = args;
    }
    return { type: Object.keys(parts).join(' '), parts };
  }
  const type = keyword(p);
  ws(p);
  return { type, args: p.s[p.i] === '(' ? list(p) : [] };
}
function ws(p) { while (p.i < p.s.length && /\s/.test(p.s[p.i])) p.i++; }
function keyword(p) {
  const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(p.s.slice(p.i, p.i + 200));
  if (!m) throw new Error('Bad STEP record near: ' + p.s.slice(p.i, p.i + 40));
  p.i += m[0].length;
  return m[0].toUpperCase();
}
function list(p) {
  p.i++; // (
  const out = [];
  for (;;) {
    ws(p);
    const c = p.s[p.i];
    if (c === ')') { p.i++; return out; }
    if (c === ',') { p.i++; continue; }
    if (p.i >= p.s.length) return out;
    out.push(value(p));
  }
}
function value(p) {
  ws(p);
  const c = p.s[p.i];
  if (c === "'") {
    let s = '';
    p.i++;
    for (;;) {
      const ch = p.s[p.i];
      if (ch === undefined) break;
      if (ch === "'") {
        if (p.s[p.i + 1] === "'") { s += "'"; p.i += 2; continue; }
        p.i++;
        break;
      }
      s += ch;
      p.i++;
    }
    return { str: decodeStepString(s) };
  }
  if (c === '#') {
    const m = /^#(\d+)/.exec(p.s.slice(p.i, p.i + 20));
    p.i += m[0].length;
    return { ref: Number(m[1]) };
  }
  if (c === '(') return list(p);
  if (c === '.') {
    const e = p.s.indexOf('.', p.i + 1);
    const v = p.s.slice(p.i + 1, e);
    p.i = e + 1;
    return { enum: v };
  }
  if (c === '$' || c === '*') { p.i++; return null; }
  if (/[-+0-9.]/.test(c)) {
    const m = /^[-+]?[0-9]*\.?[0-9]*(?:[eE][-+]?[0-9]+)?/.exec(p.s.slice(p.i, p.i + 40));
    p.i += m[0].length || 1;
    return Number(m[0]);
  }
  if (c === '"') { // binary
    const e = p.s.indexOf('"', p.i + 1);
    p.i = e + 1;
    return null;
  }
  // typed parameter, e.g. LENGTH_MEASURE(1.0)
  const name = keyword(p);
  ws(p);
  const args = p.s[p.i] === '(' ? list(p) : [];
  return { typed: name, args };
}

/** STEP strings escape non-ASCII as \X2\hhhh...\X0\ (UTF-16) or \X\hh (Latin-1). */
function decodeStepString(s) {
  return s
    .replace(/\\X2\\([0-9A-Fa-f]+)\\X0\\/g, (_, h) => h.match(/.{4}/g).map((x) => String.fromCharCode(parseInt(x, 16))).join(''))
    .replace(/\\X\\([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\S\\(.)/g, (_, ch) => String.fromCharCode(ch.charCodeAt(0) + 128));
}

class StepModel {
  constructor(raw) {
    this.raw = raw;
    this.cache = new Map();
    this.byType = null;
  }
  get(id) {
    if (id == null) return null;
    let e = this.cache.get(id);
    if (e === undefined) {
      const src = this.raw.get(id);
      e = src ? { id, ...parseRecord(src) } : null;
      this.cache.set(id, e);
    }
    return e;
  }
  /** Ids of entities whose (simple or complex) type includes `type`, found without parsing everything. */
  ofType(type) {
    if (!this.byType) {
      this.byType = new Map();
      for (const [id, src] of this.raw) {
        const names = src.startsWith('(') ? [...src.matchAll(/([A-Z_][A-Z0-9_]*)\s*\(/gi)].map((m) => m[1].toUpperCase()) : [(/^[A-Z_][A-Z0-9_]*/i.exec(src) || [''])[0].toUpperCase()];
        for (const t of new Set(names)) {
          if (!this.byType.has(t)) this.byType.set(t, []);
          this.byType.get(t).push(id);
        }
      }
    }
    return this.byType.get(type) || [];
  }
  /** Arguments of a simple entity, or of one part of a complex one. */
  args(e, part) {
    if (!e) return [];
    if (e.parts) return e.parts[part || ''] || (part ? [] : Object.values(e.parts)[0]);
    return e.args;
  }
}

const ref = (v) => (v && typeof v === 'object' && 'ref' in v ? v.ref : null);
const str = (v) => (v && typeof v === 'object' && 'str' in v ? v.str : '');

// ---------- small matrix helpers (column-major 4x4, like three.js) ----------
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
function mul(a, b) {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = s;
  }
  return o;
}
function invRigid(m) {
  // rotation transpose, -R^T t
  const r = [m[0], m[4], m[8], 0, m[1], m[5], m[9], 0, m[2], m[6], m[10], 0, 0, 0, 0, 1];
  const t = [m[12], m[13], m[14]];
  r[12] = -(r[0] * t[0] + r[4] * t[1] + r[8] * t[2]);
  r[13] = -(r[1] * t[0] + r[5] * t[1] + r[9] * t[2]);
  r[14] = -(r[2] * t[0] + r[6] * t[1] + r[10] * t[2]);
  return r;
}
const norm = (v) => { const l = Math.hypot(...v) || 1; return v.map((x) => x / l); };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Length unit of the file, in mm per file unit (first length unit found; mm if none). */
function lengthUnit(model) {
  for (const id of model.ofType('LENGTH_UNIT')) {
    const e = model.get(id);
    if (!e?.parts) continue;
    if (e.parts.SI_UNIT) {
      const prefix = e.parts.SI_UNIT[0]?.enum;
      return { MILLI: 1, CENTI: 10, DECI: 100, KILO: 1e6, MICRO: 1e-3 }[prefix] ?? 1000;
    }
    if (e.parts.CONVERSION_BASED_UNIT) {
      const measure = model.get(ref(e.parts.CONVERSION_BASED_UNIT[1]));
      const a = model.args(measure, 'LENGTH_MEASURE_WITH_UNIT').length ? model.args(measure, 'LENGTH_MEASURE_WITH_UNIT') : model.args(measure);
      const factor = a[0]?.args?.[0];
      const base = model.get(ref(a[1]));
      const baseMm = base?.parts?.SI_UNIT ? ({ MILLI: 1, CENTI: 10 }[base.parts.SI_UNIT[0]?.enum] ?? 1000) : 1;
      if (typeof factor === 'number') return factor * baseMm;
      const name = str(e.parts.CONVERSION_BASED_UNIT[0]).toUpperCase();
      if (name.startsWith('INCH')) return 25.4;
      if (name.startsWith('FOOT')) return 304.8;
    }
  }
  return 1;
}

/** AXIS2_PLACEMENT_3D -> column-major matrix (translation scaled to mm). */
function placement(model, id, unit) {
  const e = model.get(id);
  if (!e || e.type !== 'AXIS2_PLACEMENT_3D') return IDENTITY.slice();
  const [, loc, axis, refDir] = e.args;
  const point = (r) => model.args(model.get(r))[1] || [0, 0, 0];
  const dir = (r, d) => (r == null ? d : norm(model.args(model.get(r))[1] || d));
  const o = point(ref(loc)).map((v) => v * unit);
  const z = dir(ref(axis), [0, 0, 1]);
  let x = dir(ref(refDir), Math.abs(z[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]);
  x = norm(x.map((v, i) => v - dot(x, z) * z[i]));
  const y = cross(z, x);
  return [x[0], x[1], x[2], 0, y[0], y[1], y[2], 0, z[0], z[1], z[2], 0, o[0], o[1], o[2], 1];
}

const SOLID_TYPES = new Set(['MANIFOLD_SOLID_BREP', 'BREP_WITH_VOIDS', 'FACETED_BREP']);

/**
 * The structure of a STEP file:
 *   solids: [{ id (entity number), name, product, color: [r,g,b] | null }]
 *   occurrences: [{ solid (entity number), T (mm, column-major), path: [names of the assemblies above] }]
 *   assembly: true if the file has an assembly tree (NAUOs or mapped items)
 */
export function stepStructure(text) {
  const model = parseStepText(text);
  const unit = lengthUnit(model);

  // product definitions -> product names
  const pdName = new Map();
  for (const id of model.ofType('PRODUCT_DEFINITION')) {
    const e = model.get(id);
    if (e?.type !== 'PRODUCT_DEFINITION') continue;
    const pdf = model.get(ref(e.args[2]));
    const product = model.get(ref(model.args(pdf)[2]));
    const a = model.args(product);
    pdName.set(id, str(a[1]) || str(a[0]) || 'Part');
  }

  // shape representation of each product definition (via PRODUCT_DEFINITION_SHAPE)
  const pdReps = new Map(); // pd -> Set(rep)
  for (const id of model.ofType('SHAPE_DEFINITION_REPRESENTATION')) {
    const e = model.get(id);
    const [defn, rep] = model.args(e);
    const pds = model.get(ref(defn));
    const pd = ref(model.args(pds)[2]);
    if (pd == null || !pdName.has(pd)) continue;
    if (!pdReps.has(pd)) pdReps.set(pd, new Set());
    pdReps.get(pd).add(ref(rep));
  }
  // plain representation relationships (no transform) join a shape rep to its B-rep rep(s)
  const repLinks = new Map();
  const link = (a, b) => {
    if (!repLinks.has(a)) repLinks.set(a, new Set());
    repLinks.get(a).add(b);
  };
  for (const t of ['SHAPE_REPRESENTATION_RELATIONSHIP', 'REPRESENTATION_RELATIONSHIP']) {
    for (const id of model.ofType(t)) {
      const e = model.get(id);
      if (e.parts && e.parts.REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION) continue;
      const a = model.args(e, e.parts ? 'REPRESENTATION_RELATIONSHIP' : undefined);
      const r1 = ref(a[2]), r2 = ref(a[3]);
      if (r1 != null && r2 != null) { link(r1, r2); link(r2, r1); }
    }
  }
  const repsOf = (pd) => {
    const out = new Set();
    const stack = [...(pdReps.get(pd) || [])];
    while (stack.length) {
      const r = stack.pop();
      if (out.has(r)) continue;
      out.add(r);
      for (const x of repLinks.get(r) || []) stack.push(x);
    }
    return out;
  };
  const repOwner = new Map(); // rep -> pd
  const pdAllReps = new Map();
  for (const pd of pdName.keys()) {
    const rs = repsOf(pd);
    pdAllReps.set(pd, rs);
    for (const r of rs) if (!repOwner.has(r)) repOwner.set(r, pd);
  }

  // representation items: solids directly, and mapped items (rep placed inside rep)
  const repItems = (r) => {
    const e = model.get(r);
    const a = model.args(e, e?.parts ? Object.keys(e.parts).find((k) => k.endsWith('REPRESENTATION') && model.args(e, k).length >= 2) : undefined);
    return (a[1] || []).map(ref).filter((x) => x != null);
  };

  // assembly children: pd -> [{ child pd, T (child in parent), name }]
  const children = new Map();
  const isChild = new Set();
  const nauoT = new Map();
  for (const id of model.ofType('CONTEXT_DEPENDENT_SHAPE_REPRESENTATION')) {
    const e = model.get(id);
    const [relRef, pdsRef] = model.args(e);
    const rel = model.get(ref(relRef));
    const pds = model.get(ref(pdsRef));
    const nauo = ref(model.args(pds)[2]);
    if (!rel?.parts || nauo == null) continue;
    const rr = model.args(rel, 'REPRESENTATION_RELATIONSHIP');
    const tr = model.get(ref(model.args(rel, 'REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION')[0]));
    if (!tr || tr.type !== 'ITEM_DEFINED_TRANSFORMATION') continue;
    nauoT.set(nauo, { rep1: ref(rr[2]), rep2: ref(rr[3]), i1: ref(tr.args[2]), i2: ref(tr.args[3]) });
  }
  for (const id of model.ofType('NEXT_ASSEMBLY_USAGE_OCCURRENCE')) {
    const e = model.get(id);
    const a = model.args(e);
    const parent = ref(a[3]), child = ref(a[4]);
    if (parent == null || child == null) continue;
    let T = IDENTITY.slice();
    const t = nauoT.get(id);
    if (t) {
      // the item in the child's representation maps onto the item in the parent's
      const childFirst = pdAllReps.get(child)?.has(t.rep1) || pdAllReps.get(parent)?.has(t.rep2);
      const [ic, ip] = childFirst ? [t.i1, t.i2] : [t.i2, t.i1];
      T = mul(placement(model, ip, unit), invRigid(placement(model, ic, unit)));
    }
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push({ pd: child, T, name: str(a[1]) || pdName.get(child) });
    isChild.add(child);
  }

  // colours of styled items (solid -> rgb)
  const colorOf = new Map();
  const findColour = (start) => {
    const seen = new Set();
    const stack = [start];
    while (stack.length) {
      const v = stack.pop();
      if (v == null) continue;
      if (Array.isArray(v)) { stack.push(...v); continue; }
      const r = ref(v);
      if (r == null || seen.has(r) || seen.size > 60) continue;
      seen.add(r);
      const e = model.get(r);
      if (!e) continue;
      if (e.type === 'COLOUR_RGB') return e.args.slice(1, 4).map(Number);
      if (e.type === 'DRAUGHTING_PRE_DEFINED_COLOUR') return PREDEFINED[str(e.args[0]).toLowerCase()] ?? null;
      stack.push(...(e.parts ? Object.values(e.parts).flat() : e.args));
    }
    return null;
  };
  for (const t of ['STYLED_ITEM', 'OVER_RIDING_STYLED_ITEM']) {
    for (const id of model.ofType(t)) {
      const e = model.get(id);
      const a = model.args(e, e?.parts ? t : undefined);
      const item = ref(a[2]);
      if (item == null || colorOf.has(item)) continue;
      const c = findColour(a[1]);
      if (c) colorOf.set(item, c);
    }
  }
  // a solid with no colour of its own takes its shell's, or the colour most of its faces have
  const solidColour = (sid) => {
    if (colorOf.has(sid)) return colorOf.get(sid);
    const shells = model.args(model.get(sid)).slice(1).flat().map(ref).filter((x) => x != null);
    const count = new Map();
    for (const sh of shells) {
      if (colorOf.has(sh)) return colorOf.get(sh);
      for (const f of (model.args(model.get(sh))[1] || []).map(ref)) {
        const c = colorOf.get(f);
        if (c) { const k = c.join(); count.set(k, (count.get(k) || 0) + 1); }
      }
    }
    if (!count.size) return null;
    return [...count.entries()].sort((a, b) => b[1] - a[1])[0][0].split(',').map(Number);
  };

  // walk the tree from the roots
  const solids = new Map(); // entity -> {id, name, product, color}
  const occurrences = [];
  const solidName = (sid, pd, index, count) => {
    const e = model.get(sid);
    const own = str(model.args(e)[0]).trim();
    const prod = pdName.get(pd) || 'Part';
    if (own && !/^(solid|body|part)?\s*\d*$/i.test(own) && own !== prod) return own;
    return count > 1 ? `${prod} ${index + 1}` : prod;
  };
  let mapped = false;
  const visitRep = (r, pd, T, path, depth, seen) => {
    if (depth > 30 || seen.has(r)) return;
    seen.add(r);
    const items = repItems(r);
    const solidItems = items.filter((i) => SOLID_TYPES.has(model.get(i)?.type));
    solidItems.forEach((sid, k) => {
      if (!solids.has(sid)) solids.set(sid, { id: sid, name: solidName(sid, pd, k, solidItems.length), product: pdName.get(pd) || '', color: solidColour(sid) });
      occurrences.push({ solid: sid, T, path });
    });
    for (const i of items) {
      const e = model.get(i);
      if (e?.type !== 'MAPPED_ITEM') continue;
      const map = model.get(ref(e.args[1]));
      const origin = ref(model.args(map)[0]);
      const sub = ref(model.args(map)[1]);
      const target = ref(e.args[2]);
      if (sub == null) continue;
      mapped = true;
      const Tm = mul(T, mul(placement(model, target, unit), invRigid(placement(model, origin, unit))));
      const subPd = repOwner.get(sub) ?? pd;
      visitRep(sub, subPd, Tm, subPd !== pd ? [...path, pdName.get(subPd)] : path, depth + 1, new Set(seen));
    }
  };
  const visitPd = (pd, T, path, depth) => {
    if (depth > 30) return;
    const seen = new Set();
    for (const r of pdAllReps.get(pd) || []) visitRep(r, pd, T, path, depth, seen);
    for (const c of children.get(pd) || []) visitPd(c.pd, mul(T, c.T), [...path, c.name], depth + 1);
  };
  const roots = [...pdName.keys()].filter((pd) => !isChild.has(pd));
  for (const pd of roots) visitPd(pd, IDENTITY.slice(), [], 0);

  // solids not reached through products (unusual files): keep them, unplaced
  for (const id of [...SOLID_TYPES].flatMap((t) => model.ofType(t))) {
    if (solids.has(id)) continue;
    if (model.get(id)?.type !== model.raw.get(id)?.match(/^[A-Z_]+/)?.[0]) continue;
    solids.set(id, { id, name: str(model.args(model.get(id))[0]) || `Solid ${solids.size + 1}`, product: '', color: solidColour(id) });
    occurrences.push({ solid: id, T: IDENTITY.slice(), path: [] });
  }

  return {
    unit,
    assembly: children.size > 0 || mapped,
    rootName: roots.length === 1 ? pdName.get(roots[0]) : null,
    solids: [...solids.values()],
    occurrences,
  };
}

const PREDEFINED = {
  red: [1, 0, 0], green: [0, 1, 0], blue: [0, 0, 1], yellow: [1, 1, 0], magenta: [1, 0, 1], cyan: [0, 1, 1],
  black: [0, 0, 0], white: [1, 1, 1],
};
