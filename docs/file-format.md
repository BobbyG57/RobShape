# The .robshape file format (version 1)

A `.robshape` file is one RobShape document: every tab, every feature's inputs, named versions and the imported STEP parts it uses. It is gzipped JSON, so any language can read it without RobShape:

```bash
gunzip -c bracket.robshape | python3 -m json.tool | less
```

```python
import gzip, json
f = json.load(gzip.open("bracket.robshape"))
for tab in f["doc"]["tabs"]:
    print(tab["kind"], tab["name"])
```

The source of truth for every field is the TypeScript in `src/model/document.ts` (the document), `src/model/versions.ts` (versions) and `src/model/docFile.ts` (the wrapper). This page describes version 1 as written by RobShape on 2026-12-23. Variables were added that day; older versions of RobShape open such files, keep the sizes and drop the variables.

## Conventions

- **Lengths are millimetres** everywhere in the file, whatever units the document shows. Angles are degrees.
- **World axes are Z up.** The default planes are Top = `XY`, Front = `XZ`, Right = `YZ`.
- **Ids** are short strings made of a prefix and random characters (`f_...` features, `e_...` sketch entities, `ps_...` Part Studios, `asm_...` assemblies). They never change once made; names can.
- **Transforms** are 4x4 matrices stored column-major as 16 numbers (the same order as three.js `Matrix4.elements`), in mm.
- **Binary data** (meshes and STEP bytes) is stored as `{"$b64": "<type>", "d": "<base64>"}`, where type is `f32`, `f64`, `u32`, `i32`, `u16` or `u8`. Decode the base64 into bytes and read them as that little-endian array type.
- Optional fields are left out when unset. Readers should ignore fields they don't know, so later versions can add fields without breaking old readers.

## The wrapper

```json
{
  "format": "robshape-document",
  "version": 1,
  "saved": "2026-12-21T00:32:25.614Z",
  "doc": { ... },
  "versions": [ ... ],
  "files": { "<import id>": { "meshes": [ ... ], "step": {"$b64": "u8", "d": "..."} } }
}
```

| Field | Meaning |
| --- | --- |
| `format` | Always `"robshape-document"`. |
| `version` | Wrapper version, `1`. A reader should refuse a higher number it does not know. |
| `saved` | When the file was written (ISO 8601, UTC). |
| `doc` | The document (below). |
| `versions` | Named versions, newest first. Each is `{id, name, description?, created, auto?, thumb?, doc}`: `created` is milliseconds since 1970, `auto` marks versions the app made itself (such as "Before restoring X"), `thumb` is a small PNG data URL and `doc` is a full document as it stood. |
| `place` | Optional. Names of the folders the document sat in on the documents page, outermost first. Written by folder backups, so a whole library can be brought back in place. |
| `files` | Imported STEP data, keyed by import id. `step` is the original STEP file's bytes; `meshes` is the display mesh of each solid, kept so the file opens without re-reading the STEP. |

An older export, a plain uncompressed JSON document with no wrapper (`.robshape.json`), still opens.

## The document (`doc`)

| Field | Meaning |
| --- | --- |
| `version` | `1` |
| `name` | Document name. |
| `units` | Units shown to the user: `mm`, `in` or `ft`. Geometry is still mm. |
| `tabs` | Part Studios and Assemblies, in tab order. |
| `imports` | STEP files imported into the document: `{id, name, fileName, parts: [{id, name}], occurrences?}`. `occurrences` lists where the file placed each copy of a part (`{part, T, path}`). |
| `variables` | Optional. Named values for the whole document (below). |

### Variables and formulas

```json
"variables": [
  { "id": "var_...", "name": "width", "kind": "length", "value": 80 },
  { "id": "var_...", "name": "half", "kind": "length", "value": 40, "expr": "#width / 2" }
]
```

`kind` is `length` (value in mm) or `number` (a count, a ratio or degrees). Names are letters, digits and `_`, unique whatever the case. `expr` is there only when the variable uses others.

A number that follows a variable is stored as usual, with its formula beside it:

- Features and sketch entities: `exprs`, by field name, such as `"depth": 45, "exprs": {"depth": "#half + 5 mm"}`. On entities the fields are `d`, `dd` and `dr`.
- Angle and distance dimensions (constraints): `expr`.
- Mates: `exprs`, with the names `value`, `min`, `max`, `u`, `v`, and `x`, `y`, `z`, `angle` for the offset. A slider's `value`, `min` and `max` are lengths; a revolute or planar mate's are degrees.
- Mate connectors: `exprs`, with `x`, `y`, `z` (the `offset`) and `angle`.

The stored number is always the formula's current result, so a reader that only needs geometry can ignore `variables`, `exprs` and `expr`. To change a size that has a formula, change the variable, or change the number and remove its formula; otherwise RobShape works the number out again from the formula at the next change. In formulas, bare numbers next to lengths carry a unit (`#half + 5 mm`), one without is mm.

### Part Studio tab

```json
{ "kind": "partStudio", "id": "ps_...", "name": "Part Studio 1",
  "features": [ ... ], "rollback": null, "hiddenParts": [] }
```

`features` is the feature history in order. `rollback` is the index of the first feature that is rolled back (not built), or `null` for the end. The parts are never stored: RobShape rebuilds them by replaying the features with OpenCascade.

Every feature has `id`, `name`, `type` and optionally `suppressed: true` and `exprs` (formulas). A part's id is the id of the feature that created it. Splits add `.<feature id>.<n>` for extra pieces, and imported parts are `<import feature id>:<solid id>`.

| `type` | Inputs |
| --- | --- |
| `sketch` | `plane` (`XY`/`XZ`/`YZ`) and `offset`, or `planeRef` (a Plane feature id), or `face` (a face reference). `ents`: entities. `cons`: constraints. `show`: keep visible after use. |
| `extrude` | `sketch` (id), `depth`, `flip?`, `symmetric?`, `op`: `new`, `add`, `remove` or `intersect`, `scope?`: ids of the parts `add`, `remove` or `intersect` changes. Without `scope`, `remove` cuts every part and the others change the newest part. |
| `revolve` | `sketch`, `axis` (`x`, `y` or a sketch line id), `angle`, `op`, `scope?` (as for `extrude`). |
| `sweep` | `sketch` (profile), `path` (a sketch or helix id), `op`, `scope?` (as for `extrude`). |
| `fillet`, `chamfer` | `radius` (the chamfer distance for chamfers), `edges`: edge references. |
| `shell` | `thickness`, `side` (`in`: the part keeps its outside size, `out`: the wall is added outside), `faces`: faces removed (face references). Files from before `side` have `outward?` instead, which worked the wrong way round: without `side`, `outward: true` puts the wall inside and anything else puts it outside. |
| `draft` | `faces`, `angle`, `fixedAt` (`bottom`/`top`), `neutral?` face, `outward?`. |
| `moveFace` | `mode` (`offset`/`translate`), `distance`, `dir?` (`normal`/`x`/`y`/`z`), `flip?`, `faces`. |
| `boolean` | `op` (`union`/`subtract`/`intersect`), `targets` and `tools` (part ids), `keepTools?`. |
| `split` | `targets` (part ids), `tool` (`{plane}`, `{planeRef}` or `{face}`), `keep` (`both`/`front`/`back`). |
| `plane` | `base` (`XY`/`XZ`/`YZ`), `offset`. |
| `helix` | `ref` (`{circle: {sketch, ent}}`, `{edge}` or `{face}`), `mode` (`pitch`/`turns`), `height`, `pitch`, `turns`, `fitHeight?`, `flip?`, `leftHand?`, `startAngle?`. |
| `import` | `file` (import id), `fileName`, `parts?` (solid ids to keep; all if absent). |

#### Sketches

Sketch coordinates are 2D mm in the sketch plane. On the default planes the sketch x and y axes are: Top `XY` x = X, y = Y. Front `XZ` x = X, y = Z. Right `YZ` x = Y, y = Z. The plane sits `offset` mm along its normal (Top +Z, Front -Y, Right +X).

Entities (`ents`) have `id` and `t`:

- `line`: `p: [[x, y], [x, y]]`, start and end.
- `circle`: `c: [x, y]`, `r`.
- `arc`: `c`, `p: [start, end]`, counter-clockwise around `c`.
- `spline`: `pts`, the points it passes through.
- `rect`: two opposite corners in `p` (older files; new sketches store four lines).

Optional entity fields: `construction` (never makes regions), `fixed` and `src: {b, e}` (projected from a model edge), and driving dimensions `d` (line length), `dd` (circle diameter), `dr` (arc radius), `dw` and `dh` (older rectangles), `dMode` (`aligned`, `h`, `v`) and `dAt` (where the text sits).

Constraints (`cons`) refer to entities by id and to points as `{e, k}`, where `k` is `p0` or `p1` (ends), `c` (centre) or `s0`, `s1`... (spline points). The sketch origin is `{e: "origin", k: "c"}`. Types: `h`, `v`, `coincident`, `midpoint`, `onCurve`, `equal`, `tangent`, `parallel`, `perpendicular`, `fix`, `symmetric`, `angle` and `distance`. `parallel` and `perpendicular` take two lines (`e`, `f`). Concentric circles are a `coincident` between two centres.

`fix` holds a whole entity (`e`) or one point (`a`) still. `at` lists where its points were when it was fixed, in the order `p0`, `p1`, `c` (a spline: its points), and `r` is the radius of a circle. Move the geometry and `at` together, or the two conflict.

A `distance` measures between two points (`a`, `b`), a point and a line (`a`, `e`) or two lines (`e`, `f`, kept parallel). `v` is the distance in mm, `s` (1 or -1) the side it is on, `dir` (`h` or `v`, points only) measures just the horizontal or vertical part, and `at` is where the text sits, from the middle of the measured span.

#### Face and edge references

Features point at faces and edges of parts as `{b: <part id>, f: <face number>, s: <signature>}` or `{b, e: <edge number>, s}`. The number is the face or edge index in OpenCascade's order at the time it was picked. The signature `s` describes the item so it can be found again after earlier features change:

| Key | Meaning |
| --- | --- |
| `k` | Kind: `PLANE`, `CYLINDRE`, `CONE`, `LINE`, `CIRCLE` and so on (OpenCascade names). |
| `p` | Centre (face) or midpoint (edge), mm. |
| `m` | The same point as a fraction of the part's bounding box, 0 to 1 on each axis. |
| `d` | Direction (line), axis (cylinder, circle). |
| `n` | Plane normal (face), or the normals of the two faces that meet at an edge. |
| `r`, `l`, `a` | Radius, length, area. |

A reference without `s` (older files) is used by its number and gets a signature the next time it builds.

### Assembly tab

```json
{ "kind": "assembly", "id": "asm_...", "name": "Assembly 1",
  "instances": [ ... ], "mates": [ ... ], "groups": [ ... ], "connectors": [ ... ] }
```

- **Instance**: `{id, name, source, fixed, T, hidden?}`. `source` is `{kind: "studio", tab, part}` for a part from a Part Studio, or `{kind: "import", file, part}` for an imported part. `T` is its placement.
- **Mate**: `{id, name, type, a, b, flip, rot90, value, min?, max?, u?, v?, offset?, exprs?, suppressed?}`. `type` is `fastened`, `revolute`, `slider` or `planar`. `a` and `b` are `{inst, conn, s?}`: an instance id, a connector id and a connector signature (below). `value` is the angle (revolute, planar) or distance (slider), and `offset` is `{x, y, z, angle}` in the first connector's frame.
- **Connector ids**: implicit connectors that every part has are `origin` and `f<face>` (face centre), `f<face>e<edge>` (circle centre), `f<face>m<edge>` (edge midpoint) and `f<face>p<edge>s` or `...e` (corner). These use face and edge numbers, so on parts from a Part Studio a reference also carries a signature `s`. `mc:<id>` points at an explicit Mate connector.
- **Connector signature** `s`: what the connector looked like, so it is found again after the part is edited. `k` is the kind (`c` face centre or cylinder axis, `e` circle centre, `m` edge midpoint, `p` corner, `x` circle centre without a face), `p` its position in mm, `m` the same as a fraction of the part's bounding box, `z` its Z direction, `r` the circle radius, `f` the signature of its face (as above) and `o` the positions of the nearest other connectors of that kind. A reference without `s` (older files) is used by its id and gets a signature when the document opens. Connectors on imported STEP parts (`source.kind: "import"`) never change and have none.
- **Mate connector**: `{id, name, inst, base, s?, offset: [x, y, z], angle, exprs?, flip, rot90, suppressed?, frame?, anchor?}`. It is the implicit connector `base` moved and turned, or a fixed `frame: {origin, z, x}` in part coordinates (mates imported from Onshape). `anchor: {conn, s}` is the part's own connector the frame sits on: when the part is edited, the frame moves with it.
- **Group**: `{id, name, members, rel, suppressed?}`. Members keep their placement relative to `members[0]`. `rel` maps each member id to its transform relative to that first member.

## Changing a file outside RobShape

Any program can edit the JSON and gzip it again. RobShape rebuilds everything from the features, so edits to inputs (a depth, a sketch dimension, a mate value) take effect when the file opens. Keep ids unique and keep lengths in mm. The `npm run rs` script edits files through RobShape's own commands and checks the rebuild (see the README).
