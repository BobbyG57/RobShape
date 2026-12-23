// Smoke test for the modeling kernel in Node: rebuilds a sample part, exports it as STEP,
// and imports that STEP back. Run with `npm run test:kernel`.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as R from 'replicad';
import opencascade from 'replicad-opencascadejs';
import { init, rebuild, meshBodies, meshCurves, importStep, readStep, exportStepBytes, isValidShape, smoothEdges } from '../src/kernel/kernel.js';
import { stepStructure } from '../src/kernel/stepStructure.js';

const require = createRequire(import.meta.url);
const wasm = readFileSync(require.resolve('replicad-opencascadejs/wasm'));
await init(opencascade, wasm);

let failed = 0;
const check = (ok, msg) => { console.log((ok ? 'ok   ' : 'FAIL ') + msg); if (!ok) failed++; };
const vol = (sh) => R.measureVolume(sh);
const near = (a, b, tol = 0.5) => Math.abs(a - b) < tol;

const features = [
  { id: 'pl', type: 'plane', name: 'Plane 1', base: 'XY', offset: 10 },
  { id: 'sk1', type: 'sketch', name: 'Sketch 1', plane: 'XY', offset: 0, ents: [
    { id: 'r1', t: 'rect', p: [[-40, -25], [40, 25]] },
    { id: 'c1', t: 'circle', c: [-25, -10], r: 5 },
    { id: 'k1', t: 'line', p: [[-50, 0], [50, 0]], construction: true }] },
  { id: 'ex1', type: 'extrude', name: 'Extrude 1', sketch: 'sk1', depth: 10, op: 'new' },
  { id: 'sk2', type: 'sketch', name: 'Sketch 2', planeRef: 'pl', ents: [{ id: 'r2', t: 'rect', p: [[-40, 15], [40, 25]] }] },
  { id: 'ex2', type: 'extrude', name: 'Extrude 2', sketch: 'sk2', depth: 40, op: 'add' },
  { id: 'sk3', type: 'sketch', name: 'Sketch 3', plane: 'XY', offset: 0, ents: [{ id: 'r3', t: 'rect', p: [[60, -10], [80, 10]] }] },
  { id: 'ex3', type: 'extrude', name: 'Extrude 3', sketch: 'sk3', depth: 30, op: 'new' },
  { id: 'fi1', type: 'fillet', name: 'Fillet 1', radius: 2, edges: [{ b: 'ex1', e: 0 }] },
  { id: 'sh1', type: 'shell', name: 'Shell 1', thickness: 1, faces: [{ b: 'ex3', f: 0 }] },
];
const { bodies, status } = rebuild(features);
for (const f of features) check(status[f.id]?.ok, `${f.name}: ${status[f.id]?.error ?? 'built'}`);
check(bodies.length === 2, `two parts (got ${bodies.length})`);
const meshes = meshBodies(bodies);
check(meshes.every((m) => m.triangles.length > 0 && m.connectors.length > 1), 'meshes and connectors');
{
  // Onshape-style implicit connectors: the plate's top face offers its centre, the hole centre and corners
  const m0 = meshes[0], shape0 = bodies[0].shape;
  const top = shape0.faces.findIndex((f) => f.geomType === 'PLANE' && f.normalAt(f.center).z > 0.99 && Math.abs(f.center.z - 10) < 1e-6);
  const onTop = m0.connectors.filter((c) => c.face === top);
  check(onTop.some((c) => c.id === 'f' + top), 'top face centre connector');
  check(onTop.some((c) => /circle centre/.test(c.name) && Math.abs(c.origin[0] + 25) < 1e-6 && Math.abs(c.origin[1] + 10) < 1e-6 && c.z[2] > 0.99), 'hole centre on the top face, Z up');
  check(onTop.filter((c) => /corner/.test(c.name)).length >= 4, 'corners on the top face');
  const cyl = m0.connectors.find((c) => /Cylinder Ø10.00: axis centre/.test(c.name));
  check(cyl && Math.abs(cyl.origin[2] - 5) < 1e-6 && Math.abs(Math.abs(cyl.z[2]) - 1) < 1e-6, 'hole cylinder axis centre at mid depth: ' + JSON.stringify(cyl));
  const ends = m0.connectors.filter((c) => /Cylinder Ø10.00: end centre/.test(c.name));
  check(ends.length === 2 && ends.every((c) => Math.sign(c.z[2]) === Math.sign(c.origin[2] - 5)), 'hole end centres point out of the hole');
  check(m0.connectors.some((c) => c.legacy && /^e\d+$/.test(c.id)), 'legacy circle connectors kept');
}
check(meshes.every((m, i) => m.faceGroups.map((g) => g.faceId).join() === bodies[i].shape.faces.map((_, k) => k).join()), 'face groups carry face indices');

// sketch on a face: faces are picked on the model as built just before the sketch, like the UI does
{
  const faceWhere = (shape, want) => shape.faces.findIndex((f) => f.geomType === 'PLANE' && want(f.center, f.normalAt(f.center)));
  const base = features.slice(0, 3);
  const top = faceWhere(rebuild(base).bodies[0].shape, (c, n) => n.z > 0.99 && Math.abs(c.z - 10) < 1e-6);
  const step1 = [...base,
    { id: 'skf', type: 'sketch', name: 'Sketch F', plane: 'XY', offset: 0, face: { b: 'ex1', f: top }, ents: [{ id: 'c', t: 'circle', c: [20, 0], r: 4 }] },
    { id: 'exf', type: 'extrude', name: 'Extrude F', sketch: 'skf', depth: 5, op: 'add' }];
  const side = faceWhere(rebuild(step1).bodies[0].shape, (c, n) => n.y < -0.99);
  check(top >= 0 && side >= 0, `found top (${top}) and side (${side}) faces`);
  const onFace = [...step1,
    { id: 'sks', type: 'sketch', name: 'Sketch S', plane: 'XY', offset: 0, face: { b: 'ex1', f: side }, ents: [{ id: 'c', t: 'circle', c: [0, 5], r: 2 }] },
    { id: 'exs', type: 'extrude', name: 'Extrude S', sketch: 'sks', depth: 3, op: 'add' }];
  const r = rebuild(onFace);
  check(r.status.skf.ok && r.status.exf.ok && r.status.sks.ok && r.status.exs.ok, 'sketch on faces + extrude: ' + JSON.stringify([r.status.skf.error, r.status.exf.error, r.status.sks.error, r.status.exs.error]));
  const fr = r.status.skf.frame;
  check(fr && Math.abs(fr.o[2] - 10) < 1e-6 && fr.n[2] > 0.99, 'top face frame at z=10 facing up: ' + JSON.stringify(fr));
  const bb = r.bodies[0].shape.boundingBox.bounds;
  check(Math.abs(bb[1][2] - 15) < 1e-3, `boss rises to z=15 (got ${bb[1][2]})`);
  check(Math.abs(bb[0][1] + 28) < 1e-3, `side boss reaches y=-28 (got ${bb[0][1]})`);
  const sf = r.status.sks.frame;
  check(sf && sf.y[2] > 0.99 && Math.abs(sf.o[1] + 25) < 1e-6, 'side face sketch is upright: ' + JSON.stringify(sf));
}

// arcs and splines chain into profiles: a D shape (line + arc, traversed in either order) and a spline lid
{
  const D = { id: 'skd', type: 'sketch', name: 'D', plane: 'XY', offset: 0, ents: [
    { id: 'l', t: 'line', p: [[10, -10], [10, 10]] },
    { id: 'a', t: 'arc', c: [10, 0], p: [[10, 10], [10, -10]] }] }; // CCW from top to bottom through x = 0
  const S = { id: 'sks', type: 'sketch', name: 'S', plane: 'XY', offset: 0, ents: [
    { id: 'b', t: 'line', p: [[40, 0], [60, 0]] },
    { id: 's', t: 'spline', pts: [[60, 0], [58, 8], [50, 12], [42, 8], [40, 0]] }] };
  const r = rebuild([D, { id: 'exd', type: 'extrude', name: 'E', sketch: 'skd', depth: 5, op: 'new' }, S, { id: 'exs', type: 'extrude', name: 'E2', sketch: 'sks', depth: 5, op: 'new' }]);
  check(r.status.exd.ok && r.status.exs.ok, 'arc and spline profiles extrude: ' + JSON.stringify([r.status.exd.error, r.status.exs.error]));
  const bb = r.bodies[0]?.shape.boundingBox.bounds;
  check(bb && Math.abs(bb[0][0]) < 1e-3 && Math.abs(bb[1][0] - 10) < 1e-3, 'D shape spans x 0..10: ' + JSON.stringify(bb));
  const vol = (sh) => R.measureVolume(sh);
  check(Math.abs(vol(r.bodies[0].shape) - Math.PI * 100 / 2 * 5) < 0.5, 'D volume is a half disc');
  check(r.bodies.length === 2 && vol(r.bodies[1].shape) > 300, 'spline lid volume ' + (r.bodies[1] && vol(r.bodies[1].shape)));
}

// converted (U) edges stay linked: they re-project from the model edge on every rebuild
{
  const box = (w) => [
    { id: 'skb', type: 'sketch', name: 'B', plane: 'XY', offset: 0, ents: [{ id: 'r', t: 'rect', p: [[0, 0], [w, 10]] }] },
    { id: 'exb', type: 'extrude', name: 'E', sketch: 'skb', depth: 5, op: 'new' },
  ];
  const first = rebuild(box(20));
  const edges = first.bodies[0].shape.edges;
  // the top edge along x at y = 10, z = 5, and the top edge along y at x = 20 (moves when the box widens)
  const find = (fn) => edges.findIndex((e) => { const a = e.startPoint, b = e.endPoint; return fn([a.x, a.y, a.z], [b.x, b.y, b.z]); });
  const iy = find((a, b) => Math.abs(a[2] - 5) < 1e-6 && Math.abs(b[2] - 5) < 1e-6 && Math.abs(a[0] - 20) < 1e-6 && Math.abs(b[0] - 20) < 1e-6);
  check(iy >= 0, 'found the x = 20 top edge: ' + iy);
  const sk = { id: 'sku', type: 'sketch', name: 'U', plane: 'XY', offset: 5, ents: [{ id: 'u', t: 'line', p: [[20, 0], [20, 10]], fixed: true, src: { b: 'exb', e: iy } }] };
  const wide = rebuild([...box(30), sk]);
  const g = wide.status.sku.projected?.u;
  check(g && g.t === 'line' && g.p.every((p) => Math.abs(p[0] - 30) < 1e-6), 'linked edge follows the box to x = 30: ' + JSON.stringify(g));
  const gone = rebuild([...box(20), { ...sk, ents: [{ ...sk.ents[0], src: { b: 'nope', e: 0 } }] }]);
  check(gone.status.sku.ok && gone.status.sku.projected?.u === null && !!gone.status.sku.warning, 'missing edge keeps the sketch building, with a warning');
}

const b2 = rebuild([...features, { id: 'bo', type: 'boolean', name: 'Boolean 1', op: 'union', targets: ['ex1'], tools: ['ex3'] }]);
check(b2.status.bo.ok && b2.bodies.length === 1, 'boolean union merges two parts');

// STEP round trip: export both parts, import, expect two solids back.
const blob = R.exportSTEP(bodies.map((b) => ({ shape: b.shape, name: b.name })));
const bytes = new Uint8Array(await blob.arrayBuffer());
if (process.env.WRITE_STEP) writeFileSync(process.env.WRITE_STEP, bytes); // sample file for browser tests
const imported = importStep(bytes, 'roundtrip.step');
const parts = imported.parts;
check(parts.length === 2, `STEP import gives one part per solid (got ${parts.length})`);
check(parts.every((p) => p.vertices.length > 0), 'imported parts are meshed');
check(parts.map((p) => p.name).join() === bodies.map((b) => b.name).join(), 'imported parts keep their names: ' + parts.map((p) => p.name).join());
check(imported.occurrences.length === 2 && !imported.assembly, 'flat file: one placed copy per part');

// Onshape-style flat export: named solids with colours, metres; copies of one solid are read once
{
  const pin = R.makeCylinder(3, 30);
  const blob2 = R.exportSTEP([
    { shape: R.makeBaseBox(10, 20, 5), name: 'Plate', color: '#ff0000' },
    { shape: pin.clone().translate([50, 0, 0]), name: 'Pin', color: '#0000ff' },
  ]);
  const r = importStep(new Uint8Array(await blob2.arrayBuffer()), 'colours.step');
  check(r.parts.length === 2 && r.parts[0].name === 'Plate' && r.parts[1].name === 'Pin', 'names from the solids');
  check(r.parts[0].color?.join() === '1,0,0' && r.parts[1].color?.join() === '0,0,1', 'colours from styled items: ' + JSON.stringify(r.parts.map((p) => p.color)));
  // Import feature: the file's parts become bodies later features build on
  const read = readStep(new Uint8Array(await blob2.arrayBuffer()));
  const feats = [
    { id: 'im', type: 'import', name: 'Import 1', file: 'F1', fileName: 'colours.step' },
    { id: 'skc', type: 'sketch', name: 'Sketch 1', plane: 'XY', offset: 5, ents: [{ id: 'c', t: 'circle', c: [0, 0], r: 2 }] },
    { id: 'exc', type: 'extrude', name: 'Cut', sketch: 'skc', depth: 5, flip: true, op: 'remove' },
  ];
  const rb = rebuild(feats, { imports: new Map([['F1', read]]) });
  check(feats.every((f) => rb.status[f.id]?.ok), 'import feature + cut build: ' + JSON.stringify(rb.status));
  check(rb.bodies.length === 2 && rb.bodies[0].id === 'im:' + r.parts[0].id && rb.bodies[0].name === 'Plate', 'import bodies named and keyed by solid: ' + rb.bodies.map((b) => b.id + '=' + b.name).join());
  check(near(R.measureVolume(rb.bodies[0].shape), 10 * 20 * 5 - Math.PI * 4 * 5, 0.5), 'cut went through the imported plate');
  check(near(rb.bodies[1].shape.boundingBox.center[0], 50, 1e-6), 'imported pin stays where the file put it');
  check(meshBodies(rb.bodies)[0].color?.join() === '1,0,0', 'imported colour survives features');
  const missing = rebuild(feats.slice(0, 1));
  check(!missing.status.im.ok, 'import feature without its file reports an error');
}

// assembly structure: product tree, placements (with a unit and a rotation), repeated parts
{
  const txt = `ISO-10303-21;
HEADER;
ENDSEC;
DATA;
#1=( LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT($,.METRE.) );
#10=PRODUCT('Top','Top','',(#2));
#11=PRODUCT_DEFINITION_FORMATION('','',#10);
#12=PRODUCT_DEFINITION('design','',#11,#3);
#13=PRODUCT_DEFINITION_SHAPE('','',#12);
#14=SHAPE_REPRESENTATION('Top',(#40),#4);
#15=SHAPE_DEFINITION_REPRESENTATION(#13,#14);
#20=PRODUCT('Bolt M5','Bolt M5','',(#2));
#21=PRODUCT_DEFINITION_FORMATION('','',#20);
#22=PRODUCT_DEFINITION('design','',#21,#3);
#23=PRODUCT_DEFINITION_SHAPE('','',#22);
#24=SHAPE_REPRESENTATION('Bolt',(#40),#4);
#25=SHAPE_DEFINITION_REPRESENTATION(#23,#24);
#26=ADVANCED_BREP_SHAPE_REPRESENTATION('',(#27),#4);
#27=MANIFOLD_SOLID_BREP('',#99);
#28=SHAPE_REPRESENTATION_RELATIONSHIP('','',#24,#26);
#40=AXIS2_PLACEMENT_3D('',#41,#42,#43);
#41=CARTESIAN_POINT('',(0.,0.,0.));
#42=DIRECTION('',(0.,0.,1.));
#43=DIRECTION('',(1.,0.,0.));
#50=NEXT_ASSEMBLY_USAGE_OCCURRENCE('1','Bolt <1>','',#12,#22,$);
#51=PRODUCT_DEFINITION_SHAPE('','',#50);
#52=CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(#53,#51);
#53=( REPRESENTATION_RELATIONSHIP('','',#24,#14) REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(#54) SHAPE_REPRESENTATION_RELATIONSHIP() );
#54=ITEM_DEFINED_TRANSFORMATION('','',#40,#60);
#60=AXIS2_PLACEMENT_3D('',#61,#62,#63);
#61=CARTESIAN_POINT('',(0.01,0.02,0.));
#62=DIRECTION('',(0.,0.,1.));
#63=DIRECTION('',(0.,1.,0.));
#70=NEXT_ASSEMBLY_USAGE_OCCURRENCE('2','Bolt <2>','',#12,#22,$);
#71=PRODUCT_DEFINITION_SHAPE('','',#70);
#72=CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(#73,#71);
#73=( REPRESENTATION_RELATIONSHIP('','',#24,#14) REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(#74) SHAPE_REPRESENTATION_RELATIONSHIP() );
#74=ITEM_DEFINED_TRANSFORMATION('','',#40,#80);
#80=AXIS2_PLACEMENT_3D('',#81,#42,#43);
#81=CARTESIAN_POINT('',(-0.03,0.,0.));
#90=STYLED_ITEM('',(#91),#27);
#91=PRESENTATION_STYLE_ASSIGNMENT((#92));
#92=SURFACE_STYLE_USAGE(.BOTH.,#93);
#93=SURFACE_SIDE_STYLE('',(#94));
#94=SURFACE_STYLE_FILL_AREA(#95);
#95=FILL_AREA_STYLE('',(#96));
#96=FILL_AREA_STYLE_COLOUR('',#97);
#97=COLOUR_RGB('',0.5,0.25,1.);
ENDSEC;
END-ISO-10303-21;`;
  const st = stepStructure(txt);
  check(st.assembly && st.unit === 1000 && st.rootName === 'Top', 'assembly tree, metres');
  check(st.solids.length === 1 && st.solids[0].name === 'Bolt M5' && st.solids[0].color?.join() === '0.5,0.25,1', 'one solid, product name, colour: ' + JSON.stringify(st.solids));
  const [a, b] = st.occurrences;
  check(st.occurrences.length === 2 && a.path.join() === 'Bolt <1>' && b.path.join() === 'Bolt <2>', 'two placed copies with their names');
  check(near(a.T[12], 10, 1e-9) && near(a.T[13], 20, 1e-9) && near(a.T[1], 1, 1e-9) && near(a.T[4], -1, 1e-9), 'placement in mm with the 90° turn: ' + a.T.join());
  check(near(b.T[12], -30, 1e-9) && near(b.T[0], 1, 1e-9), 'second copy placed');
}

// ---------- sweep, helix, draft, split ----------
const boxFeats = [
  { id: 'bs', type: 'sketch', name: 'BS', plane: 'XY', offset: 0, ents: [{ id: 'r', t: 'rect', p: [[-20, -10], [20, 10]] }] },
  { id: 'bx', type: 'extrude', name: 'Box', sketch: 'bs', depth: 30, op: 'new' },
];
{
  const shape = rebuild(boxFeats).bodies[0].shape;
  const sides = shape.faces.map((f, i) => [f, i]).filter(([f]) => Math.abs(f.normalAt(f.center).z) < 0.1).map(([, i]) => ({ b: 'bx', f: i }));
  const bottom = shape.faces.findIndex((f) => f.normalAt(f.center).z < -0.9);
  const topArea = (sh) => R.measureArea(sh.faces.find((f) => f.geomType === 'PLANE' && f.normalAt(f.center).z > 0.9));
  const draft = (extra) => rebuild([...boxFeats, { id: 'dr', type: 'draft', name: 'Draft', angle: 5, faces: sides, ...extra }]);
  const t = 30 * Math.tan((5 * Math.PI) / 180);
  let r = draft({});
  check(r.status.dr.ok && near(topArea(r.bodies[0].shape), (40 - 2 * t) * (20 - 2 * t)), 'draft (fixed at bottom) narrows the top: ' + JSON.stringify(r.status.dr));
  r = draft({ outward: true });
  check(r.status.dr.ok && near(topArea(r.bodies[0].shape), (40 + 2 * t) * (20 + 2 * t)), 'draft outward widens the top');
  r = draft({ fixedAt: 'top' });
  check(r.status.dr.ok && near(topArea(r.bodies[0].shape), 800), 'draft fixed at top keeps the top');
  r = draft({ neutral: { b: 'bx', f: bottom } });
  check(r.status.dr.ok && near(topArea(r.bodies[0].shape), (40 - 2 * t) * (20 - 2 * t)), 'draft with a picked fixed face');

  r = rebuild([...boxFeats, { id: 'sp', type: 'split', name: 'Split', targets: ['bx'], tool: { plane: 'XZ' }, keep: 'both' }]);
  check(r.status.sp.ok && r.bodies.length === 2 && r.bodies.every((b) => near(vol(b.shape), 12000)) && r.bodies[0].id === 'bx', 'split by Front plane gives two halves');
  r = rebuild([...boxFeats, { id: 'sp', type: 'split', name: 'Split', targets: ['bx'], tool: { plane: 'XY' }, keep: 'both' }]);
  check(!r.status.sp.ok, 'split by a plane that misses the part fails: ' + r.status.sp.error);
  r = rebuild([...boxFeats, { id: 'pl2', type: 'plane', name: 'P', base: 'XY', offset: 10 },
    { id: 'sp', type: 'split', name: 'Split', targets: ['bx'], tool: { planeRef: 'pl2' }, keep: 'front' }]);
  check(r.status.sp.ok && r.bodies.length === 1 && near(vol(r.bodies[0].shape), 16000), 'split by a Plane feature, keep the side above');
}
{
  // helix around a sketch circle, then a round wire swept along it (a spring)
  const spring = [
    { id: 'hs', type: 'sketch', name: 'HS', plane: 'XY', offset: 0, ents: [{ id: 'c', t: 'circle', c: [0, 0], r: 10 }] },
    { id: 'hx', type: 'helix', name: 'Helix 1', ref: { circle: { sketch: 'hs', ent: 'c' } }, mode: 'pitch', pitch: 5, height: 20, turns: 4 },
    { id: 'ps', type: 'sketch', name: 'Profile', plane: 'XZ', offset: 0, ents: [{ id: 'c', t: 'circle', c: [10, 0], r: 1 }] },
    { id: 'sw', type: 'sweep', name: 'Sweep 1', sketch: 'ps', path: 'hx', op: 'new' },
  ];
  let r = rebuild(spring);
  const s = r.curves[0]?.wire.startPoint;
  check(r.status.hx.ok && s && near(s.x, 10, 1e-6) && near(s.y, 0, 1e-6), 'helix starts on +X');
  check(meshCurves(r.curves)[0].lines.length > 100, 'helix meshes to lines');
  check(r.status.sw.ok && near(vol(r.bodies[0].shape), Math.PI * 4 * Math.hypot(20 * Math.PI, 5), 1), 'sweep along a helix (spring volume)');
  // tube along line + arc + line, profile with a hole
  r = rebuild([
    { id: 'pa', type: 'sketch', name: 'Path', plane: 'XZ', offset: 0, ents: [
      { id: 'a', t: 'line', p: [[0, 0], [0, 40]] }, { id: 'b', t: 'arc', c: [10, 40], p: [[10, 50], [0, 40]] }, { id: 'l2', t: 'line', p: [[40, 50], [10, 50]] }] },
    { id: 'pr', type: 'sketch', name: 'Prof', plane: 'XY', offset: 0, ents: [{ id: 'o', t: 'circle', c: [0, 0], r: 4 }, { id: 'i', t: 'circle', c: [0, 0], r: 3 }] },
    { id: 'sw', type: 'sweep', name: 'Sweep', sketch: 'pr', path: 'pa', op: 'new' }]);
  check(r.status.sw.ok && near(vol(r.bodies[0].shape), Math.PI * 7 * (70 + 5 * Math.PI), 1), 'sweep a tube along line-arc-line: ' + JSON.stringify(r.status.sw));
  // helix on a cylinder's face fits its length; flip starts at the other end
  const cyl = [
    { id: 'cs', type: 'sketch', name: 'C', plane: 'XY', offset: 0, ents: [{ id: 'c', t: 'circle', c: [0, 0], r: 8 }] },
    { id: 'ce', type: 'extrude', name: 'E', sketch: 'cs', depth: 25, op: 'new' }];
  const cf = rebuild(cyl).bodies[0].shape.faces.findIndex((f) => f.geomType === 'CYLINDRE');
  for (const flip of [false, true]) {
    r = rebuild([...cyl, { id: 'hx', type: 'helix', name: 'H', ref: { face: { b: 'ce', f: cf } }, mode: 'turns', turns: 3, height: 10, fitHeight: true, flip }]);
    const w = r.curves[0]?.wire;
    check(r.status.hx.ok && w && near(w.startPoint.z, flip ? 25 : 0, 1e-6) && near(w.endPoint.z, flip ? 0 : 25, 1e-6), `helix on a cylinder face spans its length (flip ${flip})`);
  }
}

// Move face: direct edits on a part with no history (an imported plate with a Ø10 hole and a Ø8 boss)
{
  const src = rebuild([
    { id: 's', type: 'sketch', name: 'S', plane: 'XY', offset: 0, ents: [{ id: 'r', t: 'rect', p: [[0, 0], [40, 30]] }, { id: 'h', t: 'circle', c: [10, 15], r: 5 }] },
    { id: 'e', type: 'extrude', name: 'E', sketch: 's', depth: 10, op: 'new' },
    { id: 'b', type: 'sketch', name: 'B', plane: 'XY', offset: 10, ents: [{ id: 'c', t: 'circle', c: [30, 15], r: 4 }] },
    { id: 'eb', type: 'extrude', name: 'EB', sketch: 'b', depth: 6, op: 'add' },
  ]).bodies[0];
  src.name = 'Plate';
  const read = readStep(await exportStepBytes([src]));
  const imports = new Map([['P', read]]);
  const imp = { id: 'im', type: 'import', name: 'Import 1', file: 'P', fileName: 'plate.step' };
  const plate = rebuild([imp], { imports }).bodies[0];
  check(plate.name === 'Plate' && isValidShape(plate.shape), 'exported part comes back named and valid');
  const P = plate.id, V0 = vol(plate.shape);
  const fi = (want) => plate.shape.faces.findIndex(want);
  const top = fi((f) => f.geomType === 'PLANE' && f.normalAt().z > 0.99 && near(f.center.z, 10, 1e-6));
  const side = fi((f) => f.geomType === 'PLANE' && f.normalAt().x > 0.99);
  const hole = plate.shape.faces.map((f, i) => [f, i]).filter(([f]) => f.geomType === 'CYLINDRE' && near(f.boundingBox.center[0], 10, 1e-3)).map(([, i]) => i);
  const boss = plate.shape.faces.map((f, i) => [f, i]).filter(([f]) => f.geomType === 'CYLINDRE' && near(f.boundingBox.center[0], 30, 1e-3)).map(([, i]) => i);
  check(top >= 0 && side >= 0 && hole.length && boss.length, `found top ${top}, side ${side}, hole ${hole}, boss ${boss}`);
  const mv = (o) => { const r = rebuild([imp, { id: 'mf', type: 'moveFace', name: 'Move face 1', mode: 'offset', ...o }], { imports }); return { st: r.status.mf, b: r.bodies[0] }; };
  const ref = (fs) => fs.map((f) => ({ b: P, f }));
  let m = mv({ distance: 2, faces: ref([top]) });
  check(m.st.ok && !m.st.warning && near(m.b.shape.boundingBox.bounds[1][2], 16, 1e-6) && near(vol(m.b.shape), V0 + 2 * (1200 - 25 * Math.PI - 16 * Math.PI), 1e-3), 'offset top face out 2 mm: ' + JSON.stringify(m.st));
  m = mv({ distance: -3, faces: ref([side]) });
  check(m.st.ok && near(m.b.shape.boundingBox.bounds[1][0], 37, 1e-6) && near(vol(m.b.shape), V0 - 3 * 300, 1e-3), 'offset side face in 3 mm: ' + JSON.stringify(m.st));
  m = mv({ distance: -1, faces: ref(hole) });
  check(m.st.ok && near(vol(m.b.shape), V0 - Math.PI * (36 - 25) * 10, 1e-3), 'hole Ø10 -> Ø12 (offset -1): ' + JSON.stringify(m.st));
  m = mv({ distance: 2, faces: ref(hole) });
  check(m.st.ok && near(vol(m.b.shape), V0 + Math.PI * (25 - 9) * 10, 1e-3), 'hole Ø10 -> Ø6 (offset +2): ' + JSON.stringify(m.st));
  m = mv({ distance: 1, faces: ref(boss) });
  check(m.st.ok && near(vol(m.b.shape), V0 + Math.PI * (25 - 16) * 6, 1e-3), 'boss Ø8 -> Ø10 (offset +1): ' + JSON.stringify(m.st));
  m = mv({ mode: 'translate', dir: 'x', distance: 5, faces: ref(hole) });
  const moved = m.b && m.b.shape.faces.filter((f) => f.geomType === 'CYLINDRE' && f.boundingBox.bounds[1][2] <= 10 + 1e-6);
  check(m.st.ok && near(vol(m.b.shape), V0, 1e-3) && moved.some((f) => near(f.boundingBox.center[0], 15, 1e-3)), 'move hole 5 mm along X: ' + JSON.stringify(m.st));
  m = mv({ mode: 'translate', dir: 'x', distance: 5, faces: ref([top]) });
  check(!m.st.ok && /normal/.test(m.st.error), 'a flat face cannot slide sideways: ' + m.st.error);
  m = mv({ distance: -6, faces: ref(hole) });
  check(m.st.ok, 'hole Ø10 -> Ø22 (offset -6): ' + JSON.stringify(m.st));
  m = mv({ distance: 5, faces: ref(hole) });
  check(!m.st.ok && /close/.test(m.st.error), 'closing a hole completely is refused: ' + m.st.error);
  // exported STEP keeps the edit exactly
  m = mv({ distance: -1, faces: ref(hole) });
  const back = readStep(await exportStepBytes([m.b]));
  const bs = [...back.solids.values()][0];
  check(near(vol(bs.shape), vol(m.b.shape), 1e-6) && bs.name === 'Plate', 'edited part exports to STEP exactly');
}

{
  // smooth edges (where a fillet meets its faces) and seams are not offered for fillets, and say why
  const rounded = R.makeBaseBox(30, 20, 10).fillet(3, (f) => f.inDirection("X").containsPoint([0, -10, 10]));
  const read = readStep(await exportStepBytes([{ shape: rounded, name: 'Rounded', color: null }]));
  const imports = new Map([['R', read]]);
  const imp = { id: 'ri', type: 'import', name: 'Import 1', file: 'R', fileName: 'r.step' };
  const body = rebuild([imp], { imports }).bodies[0];
  const sm = smoothEdges(body.shape);
  check(sm.filter(Boolean).length === 2, `two smooth edges beside the fillet (got ${sm.filter(Boolean).length})`);
  const m = meshBodies([body])[0];
  check(m.edgeSmooth?.length === body.shape.edges.length, 'meshes carry edgeSmooth');
  const fil = (e) => rebuild([imp, { id: 'rf', type: 'fillet', name: 'Fillet 1', radius: 1, edges: [{ b: body.id, e }] }], { imports }).status.rf;
  const st = fil(sm.indexOf(true));
  check(!st.ok && /smooth/.test(st.error), `fillet on a smooth edge explains itself (${st.error})`);
  const sharp = sm.map((v, i) => (v ? -1 : i)).filter((i) => i >= 0 && Math.abs(body.shape.edges[i].length - 30) < 1e-6)[0];
  check(fil(sharp).ok, 'fillet on a sharp edge of an imported part builds');
}
{
  // shell: `side` says which way the wall goes; shells from before `side` keep their shape and warn
  const box = [
    { id: 'a', type: 'sketch', name: 'Sketch 1', plane: 'XY', offset: 0, ents: [{ id: 'r', t: 'rect', p: [[0, 0], [100, 60]] }] },
    { id: 'x', type: 'extrude', name: 'Extrude 1', sketch: 'a', depth: 30, op: 'new' }];
  const top = rebuild(box).bodies[0].shape.faces.findIndex((f) => near(f.center.z, 30, 1e-6));
  const shell = (over) => {
    const r = rebuild([...box, { id: 'sh', type: 'shell', name: 'Shell 1', thickness: 2, faces: [{ b: 'x', f: top }], ...over }]);
    const [[x0, y0, z0], [x1, y1, z1]] = r.bodies[0].shape.boundingBox.bounds;
    return { st: r.status.sh, size: [x1 - x0, y1 - y0, z1 - z0].map((v) => Math.round(v * 100) / 100).join(' x '), v: vol(r.bodies[0].shape) };
  };
  const inn = shell({ side: 'in' }), out = shell({ side: 'out' }), old = shell({}), oldOut = shell({ outward: true });
  check(inn.st.ok && inn.size === '100 x 60 x 30' && near(inn.v, 100 * 60 * 30 - 96 * 56 * 28), `shell inward keeps the outside size (${inn.size})`);
  check(out.st.ok && out.size === '104 x 64 x 32', `shell outward adds to it (${out.size})`);
  check(!inn.st.warning && !out.st.warning, '...neither warns');
  check(old.st.ok && old.size === out.size && near(old.v, out.v) && /before Shell was fixed/.test(old.st.warning), 'an old shell keeps its shape and says so');
  check(oldOut.st.ok && oldOut.size === inn.size && near(oldOut.v, inn.v), 'an old "outward" shell keeps its shape');
}
{
  // Add and Remove act on the parts in `scope`; without it, as before (newest part, every part)
  const rect = (id, a, b, offset) => ({ id, type: 'sketch', name: id, plane: 'XY', offset, ents: [{ id: id + 'r', t: 'rect', p: [a, b] }] });
  const two = [
    rect('s1', [0, 0], [40, 40], 0), { id: 'A', type: 'extrude', name: 'Extrude 1', sketch: 's1', depth: 10, op: 'new' },
    rect('s2', [0, 0], [40, 40], 20), { id: 'B', type: 'extrude', name: 'Extrude 2', sketch: 's2', depth: 10, op: 'new' },
    rect('s3', [10, 10], [20, 20], 0)];
  const run = (over) => {
    const r = rebuild([...two, { id: 'C', type: 'extrude', name: 'Extrude 3', sketch: 's3', depth: 40, ...over }]);
    return { st: r.status.C, v: Object.fromEntries(r.bodies.map((b) => [b.id, Math.round(vol(b.shape))])) };
  };
  const cut = run({ op: 'remove', scope: ['A'] });
  check(cut.st.ok && cut.v.A === 15000 && cut.v.B === 16000, `remove cuts only the picked part (${JSON.stringify(cut.v)})`);
  const all = run({ op: 'remove' });
  check(all.st.ok && all.v.A === 15000 && all.v.B === 15000, 'remove without a pick cuts every part');
  const add = run({ op: 'add', depth: 15, scope: ['A'] });
  check(add.st.ok && add.v.A === 16500 && add.v.B === 16000, `add joins the picked part (${JSON.stringify(add.v)})`);
  const gone = run({ op: 'add', scope: ['nope'] });
  check(!gone.st.ok && /Missing item/.test(gone.st.error), `a picked part that is gone is reported (${gone.st.error})`);
}
{
  // editing one feature over and over: the model before it is kept, and gives the same parts as a full replay
  const rect = (id, a, b, offset = 0) => ({ id, type: 'sketch', name: id, plane: 'XY', offset, ents: [{ id: id + 'r', t: 'rect', p: [a, b] }] });
  const holes = (id, n, r, offset) => ({ id, type: 'sketch', name: id, plane: 'XY', offset, ents: Array.from({ length: n }, (_, i) => ({ id: id + i, t: 'circle', c: [-60 + (120 * i) / (n - 1), i % 2 ? 25 : -25], r })) });
  const box0 = [rect('b1', [-75, -45], [75, 45]), { id: 'BX', type: 'extrude', name: 'Box', sketch: 'b1', depth: 40, op: 'new' }];
  const at = (sh, want) => sh.edges.map((e, i) => [e, i]).filter(([e]) => want(e)).map(([, i]) => ({ b: 'BX', e: i }));
  const upright = at(rebuild(box0).bodies[0].shape, (e) => Math.abs(e.tangentAt(0.5).z) > 0.99);
  const make = (d, size = 3) => [...box0,
    { id: 'rf', type: 'fillet', name: 'Corners', radius: 8, edges: upright },
    rect('p1', [-69, -39], [69, 39], 3), { id: 'pk', type: 'extrude', name: 'Pocket', sketch: 'p1', depth: 60, op: 'remove' },
    holes('h1', 12, 3, 0), { id: 'hx', type: 'extrude', name: 'Posts', sketch: 'h1', depth: d, op: 'add' },
    holes('h2', 12, 1.2, 5), { id: 'hc', type: 'extrude', name: 'Pilots', sketch: 'h2', depth: 100, op: 'remove' },
    { id: 'pl', type: 'plane', name: 'Late plane', base: 'XY', offset: size }];
  const shape = (r) => JSON.stringify([r.bodies.map((b) => [b.id, vol(b.shape).toFixed(4), b.shape.faces.length]), Object.entries(r.status).map(([k, x]) => [k, x.ok, !!x.fixed])]);
  const store = {}, resume = { at: 6, store };
  const timed = (fn) => { const t = performance.now(); const r = fn(); return [r, performance.now() - t]; };
  rebuild(make(20), { resume });
  const first = store.model;
  let same = true, full = 0, fast = 0;
  for (const d of [22, 25, 30, 20]) {
    const [a, ta] = timed(() => rebuild(make(d)));
    const [b, tb] = timed(() => rebuild(make(d), { resume }));
    same &&= shape(a) === shape(b);
    full += ta; fast += tb;
  }
  check(same && store.model === first, `a kept model gives the same parts (${Math.round(full / 4)} ms in full, ${Math.round(fast / 4)} ms with it)`);
  const changed = make(20); changed[2] = { ...changed[2], radius: 5 };
  check(shape(rebuild(changed, { resume })) === shape(rebuild(changed)) && store.model !== first, 'an earlier change is noticed');
  const second = store.model;
  rebuild(make(20, 9), { resume });
  check(store.model !== second, 'so is a plane further down');
  const big = [...box0, { id: 'rf', type: 'fillet', name: 'Corners', radius: 90, edges: upright }];
  const [slow] = timed(() => rebuild(big).status.rf), [quick, tq] = timed(() => rebuild(big, { quick: true }).status.rf);
  check(!slow.ok && slow.cause && !quick.ok && !quick.cause, `a quick failure skips the search for its cause (${Math.round(tq)} ms)`);
  const [, tm] = timed(() => meshBodies(rebuild(make(20), { resume }).bodies));
  console.log(`     (rebuild and mesh: ${Math.round(tm)} ms)`);
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
