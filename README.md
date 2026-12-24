# RobShape

A stripped-down, Onshape-style CAD tool in the browser, with a blue palette. A document holds
**Part Studio** and **Assembly** tabs (add with **+**, double-click to rename, drag to reorder).

- **Part Studio**: sketch on Top / Front / Right, a Plane feature or any flat face of a part (Sketch asks you to
  pick one first). Line, rectangle, circle, construction with Q, driving dimensions, Onshape-style inference snapping
  (points, midpoints, curves, horizontal / vertical, alignment guides) that saves constraints kept by a small solver
  (`src/partstudio/solver.ts`; H / V on selected lines too). Then Extrude, Revolve, Sweep, Fillet, Chamfer, Draft, Shell, Boolean,
  Split, Plane and Helix. Real B-rep geometry from
  OpenCascade (Replicad) in a Web Worker. Feature list with edit, suppress, delete and a rollback bar.
- **Assembly**: Insert parts from any Part Studio, or **Import STEP** (toolbar, Insert dialog, or drop files on the
  view; one part per solid, file layout kept). The first part is fixed at the origin; later parts follow the pointer
  until you click to drop them. Mates pick Onshape-style implicit mate connectors: hover a face to see its points
  (face centre, hole and circle centres, corners, edge midpoints, cylinder axes) and click one; the first part moves
  to the second. Fastened, Slider and Planar mates (Revolute is in the mate dialog) with Flip primary, Reorient and an
  optional offset. **Mate connector** tool for named connectors with their own offset. Fix, Group, Hide / Isolate /
  Show all, a right-click menu on parts, and dragging parts along their free motion.
- **View tools** (right edge of the view, both tab kinds): **Section view** cuts everything with the Top, Front or Right
  plane or a clicked flat face, with an offset slider, Flip and Look at; cut faces are hatched and each tab keeps its own
  section. **Measure** is a tape measure: click two points (they snap to vertices, hole and face centres, edge midpoints
  and edges) for the distance plus ΔX / ΔY / ΔZ, the gap between parallel flat faces, or the angle between flat faces.
  Results and the section offset follow the document unit.
- **Documents page** (the home page, or click the RobShape logo): every document in this browser, in folders you
  create, rename, nest and drag documents into. A Recently opened strip with thumbnails, sort by name, modified, last
  opened or created (list or thumbnail view), search, a right-click menu (open, rename, move to, duplicate, trash),
  a Trash with restore, and Import (STEP, Onshape export or document file) straight into a new document.
- **Units**: pick mm, in or ft for the document in the top bar. Geometry is stored in mm; the unit only changes what
  you type and read (feature fields, sketch dimensions, live readouts). Any field takes any unit and simple maths:
  `3' 6"`, `3'-6 1/2"`, `1 ft 2 in`, `1/2"`, `25 mm`, `2*1.5in`; a bare number is in the document unit. Feet show as
  feet-inches. New documents start in the unit you last picked (`src/model/units.ts`).
- **Right-click menus** (Onshape style; a right click without dragging, since right drag rotates): faces (New sketch, View
  normal to, Move face, Shell, Draft, Helix), edges (Fillet / Chamfer with the edge already picked), parts (Hide, Hide other,
  Isolate, Zoom to selection, Export STEP), planes, empty space, sketch entities (the constraints that fit the selection,
  construction, offset, delete), feature list (Edit, Rename, Suppress, Roll to here), assembly instances, mates, connectors,
  groups, and tabs (Rename, Duplicate, Move, Delete). Menus live in `src/ui/ContextMenu.tsx`; each editor builds its item list.
- **Constraints**: coincident, concentric, equal, parallel (B), perpendicular (Shift+L), horizontal, vertical, midpoint, tangent and
  fix (Shift+J; again to let go). Pick the geometry first or the tool first. The sketch dialog lists every constraint and dimension:
  point at one to see what it holds, click to select, Del to remove, click a size to change it, or show only those on what you
  picked or in conflict (`src/partstudio/ConstraintManager.tsx`). Dragging never breaks a sketch: fully defined geometry stays put.
- **Slot**: click both ends of the centreline, then the width; or select lines first to put a slot round each.
- **Dimension** (D) sizes a line, circle or arc, or measures between two things: points, circle centres, lines, the origin
  or edges of the part. Click both, then click where the text goes; crossing lines get an angle.
- Add, Remove and Intersect (Extrude, Revolve, Sweep) change the parts you click. They start with the part the sketch is on.
- Undo / redo (Ctrl+Z / Ctrl+Y; inside a sketch it steps through the sketch), an unfinished sketch comes back after a
  reload, autosave in the browser (IndexedDB), download / open the document as JSON.
- **Import**: STEP files keep their part names, colours and assembly tree, and repeated parts are read once. In a
  Part Studio, **Import STEP** adds an Import feature whose parts you can sketch on and build from; in an Assembly it
  places every part where the file had it. **Document menu > Import from Onshape** brings a whole Onshape document
  across (see below).

## Importing from Onshape

Onshape can only export geometry (STEP), and a STEP file has no mates. So RobShape uses a small exporter that runs in
the Onshape tab as a bookmarklet (Document menu > Import from Onshape shows the link to drag to the bookmarks bar). On an
open Onshape document it saves one file, `<document>.robshape-onshape.gz`, holding:

- every Part Studio as STEP, with its part names and ids;
- every Assembly's definition from Onshape's API: instances, placements, fixed / hidden, subassemblies, mates and Group mates;
- a STEP of each part the assemblies take from other documents (libraries, standard content), versions or configurations.

It runs on the signed-in browser session, which Onshape does not count against API call limits, and only reads
(translations are not stored in the document). Importing that file adds a Part Studio tab per Part Studio (one Import
feature) and an Assembly tab per Assembly: parts placed as in Onshape, subassemblies and Group mates as rigid groups,
and Fastened, Revolute, Slider and Planar mates rebuilt on mate connectors at Onshape's own mate frames, with their
current values. Other mate types, mates to the assembly origin (a Fastened one fixes the part) and mates Onshape had
unsolved are listed after the import. Feature history does not come across.

Part features in short:
- **Sweep**: a profile sketch's regions follow a path, which is another sketch (lines, arcs and splines joined end to end)
  or a Helix. Draw the profile across the start of the path. Springs and threads: Helix, then Sweep along it.
- **Helix**: click a cylindrical face (fits its length) or a circular edge, or pick a sketch circle. Height + pitch or
  height + turns, start angle (from world X, or the horizontal on tilted axes), direction and hand.
- **Draft**: click the side faces, set the angle. Their size stays at the bottom (or top) and they lean inward going away
  from it; the pull direction is worked out from the faces. Optionally click a flat face to hold its size instead.
  Blue lines preview the result while you pick (Fillet, Chamfer, Shell, Boolean and Split too).
- **Split**: cut parts with a default plane, a Plane feature or a flat face. Keep both sides (each piece becomes a part)
  or one side.

```
npm install
npm run dev           # local dev server
npm run build         # type check + production build to dist/
npm run test:refs     # stable face/edge references: fillets, chamfers and sketches on faces follow upstream changes, lost picks report Missing item
npm run test:handles  # drag handles sit on the right spot and set the right size
npm run test:mates    # mates stay on their faces, holes and corners when parts are edited, lost ones report Missing item
npm run test:kernel   # kernel smoke test in Node (rebuild, shell, boolean, sweep, helix, draft, split, move face, STEP round trip)
node scripts/phase0.mjs part.step out/   # real-part bench: import, fillet, boolean, shell, hole, move face, STEP export (check out/*.step in FreeCAD)
```

## Saving and backups

Documents autosave in the browser (IndexedDB). Document menu > Save to file (Ctrl+S) writes a `.robshape` file that opens in any browser, imported STEP parts included; drop it on the documents page or use Open document file to bring it back. The backup chip in the top bar (Chrome or Edge) picks a folder on your computer; from then on every change is written there a few seconds later as `<Document>.robshape`, with one copy per day in `History/`. After a browser restart the chip shows "Backup paused": click it to allow writing again.

Online saving, one shared library on every computer you sign in on, is built but off. What it does, what it costs and how to turn it on: [docs/online-saving.md](docs/online-saving.md).

The file format is documented in [docs/file-format.md](docs/file-format.md).

Versions: click **Main** next to the document name to create a named version (a frozen copy), restore one into Main (what you had is saved as a version first, and Ctrl+Z undoes the restore), or open one as a new document. Versions live in IndexedDB under `ver:<document id>` (`src/model/versions.ts`) and travel inside `.robshape` files and backups.

## Face and edge references

Features point at faces and edges as `{b: part, f|e: index, s: signature}`. OpenCascade renumbers faces and edges on every rebuild, so before each feature replays `src/kernel/refs.js` checks each reference's signature (kind, position in mm and within the part's box, direction or normal, neighbouring face normals, size) against the current part and re-finds it when the number moved. A reference with no clear match fails the feature with "Missing item" instead of using the wrong edge. Re-found references come back in `status[id].fixed` and the Part Studio editor writes them into the document (`applyRefFixes` in `src/partstudio/linked.ts`). Older references without a signature keep their index and are signed on their first rebuild.

Mates work the same way. Each mate connector picked on a Part Studio part carries a signature (position, direction, radius, its face, and where its neighbours are), and `src/assembly/mateRefs.ts` finds it again on the part as it is now. A mate whose face, hole or corner is gone shows "Missing item" and keeps its old reference, so undoing the edit brings it back. `App.tsx` writes new ids and signatures into the document after each rebuild, without an undo step, but only when every feature of the part is built (nothing suppressed, rolled back or failed). Mates imported from Onshape sit at fixed frames: a frame that lies on one of the part's own connectors is tied to it (`anchor`) and moves with it. `npm run test:mates` checks it.

## When a fillet, chamfer or shell fails

The kernel works out why (`roundFailure` and `shellFailure` in `src/kernel/kernel.js`) and puts it in `status[id].cause`. A fillet or chamfer retries each picked edge on its own, so only the edges that fail turn red, and it searches for the largest size that works. A shell marks rounded faces no bigger than the wall and very small faces, searches for a wall that works, and tries the other direction. The feature dialog offers one-click fixes (Use radius 0.98 mm, Leave out the red edges, Use wall 0.96 mm, Shell outward). Diagnosis stops after about 4 s on big imported parts and is remembered, so later rebuilds don't pay for it again. `npm run test:failures` checks it.

Sketches do the same: when constraints and dimensions can't all hold, `findConflicts` in `src/partstudio/solver.ts` marks the unsatisfied ones and their lines red, the banner says "Over defined: N in conflict", and its button deletes the one whose removal fixes the sketch (what you just added or changed comes first). `npm run test:sketch` checks it.

## Command search

Press **S** (or Ctrl+K, also while typing in a field) and type a few letters of a tool, or another word for it: "bevel" finds Chamfer, "project" finds Use / convert. Enter runs it. It covers the tools on the current toolbar, views, section and measure, features to edit, tabs, units and the document menu, with recently used tools first. In a sketch, picking a part tool such as Extrude finishes the sketch and starts the tool on it. Esc goes back to Select in a sketch, which used to be S.

Whatever is on screen publishes its actions with `useSearchActions` (`src/commands/search.ts`); the shared `Toolbar` does it for every tool button, so a new tool shows up by itself. Other words for a tool go in its command's `aliases`, or in `TOOL_ALIASES` for sketch and assembly tools.

## Drag handles

While an extrude, revolve, fillet, chamfer, shell, move face or plane is open, a blue arrow in the view drags its size, and the model follows. Values land on round steps for the zoom level (hold Shift for finer ones). Dragging an extrude through its sketch turns it round. Click the arrow to type the value, press Esc during a drag to put it back. A size that follows a variable can't be dragged.

`src/partstudio/handles.ts` says where each feature's arrow goes and what it sets (`npm run test:handles` checks it), `DragHandle.tsx` draws it, and `useBuild.ts` keeps one build running at a time so results show during the drag. The kernel keeps the model from just before the open feature (`resume` in `kernel.js`), so earlier features aren't rebuilt.

## Keyboard shortcuts

Press **?** (or open the document menu) to see every shortcut and change any of them: click a key, press the one you want. If something else has that key where the tool works, RobShape asks before moving it. The same key can do different things in a sketch, a Part Studio and an assembly. Esc, Enter, Del and the Ctrl keys stay as they are. Changes are kept in the browser, not in the document, so each computer has its own.

`src/commands/shortcuts.ts` lists them. Each names an action the screen publishes for the command search, so a new tool gets a key by adding one line there.

## Variables and formulas

The **(x)** button on the toolbar opens the document's variables: named lengths, or plain numbers for counts and angles, which can be formulas themselves. Type `#name` in any feature field, sketch dimension or mate field, for example `#width / 2 + 3 mm`; suggestions appear after the `#`. Change a variable and every tab's sketches and features follow, as one undo step. Dimensions that follow a variable are blue. Renaming updates the formulas; deleting a variable leaves the sizes as they are. Formulas know `+ - * /`, brackets, units, `pi`, `min`, `max`, `abs`, `sqrt`, `round`, `floor`, `ceil`, `sin`, `cos` and `tan` (degrees). The numbers of mates and mate connectors follow variables too; a part whose mate follows one can't be dragged along it.

The number is always stored next to its formula, so the kernel and exports never see a formula. `src/model/units.ts` reads formulas, `src/model/variables.ts` keeps numbers up to date (`refreshVariables`, run on every change and after every command). A new number field gets this by passing `linkable` and `expr` to `LengthField` or `NumberField`. `npm run test:variables` checks it.

## Commands (for scripts and Claude)

Every modeling tool is a named command in `src/commands/commands.ts` (`part.extrude`, `part.fillet`, `asm.mate`, `tab.rename`, ...) with typed inputs, aliases (bevel finds Chamfer) and its usual keyboard shortcut. The toolbar labels, icons and Shift+letter keys come from this list, and the same commands run three ways:

- In the app: open the browser console and use `robshape.help()`, `robshape.search('bevel')`, `robshape.run('part.extrude', {depth: '1 in'})`. Each run is one undo step.
- Headless, on a `.robshape` file, with the real geometry kernel:

```bash
npm run rs -- help                                    # every command and its inputs
npm run rs -- new bracket.robshape "Bracket"
npm run rs -- run bracket.robshape part.sketch '{"plane":"Top","ents":[{"t":"rect","p":[[0,0],[40,20]]}]}'
npm run rs -- run bracket.robshape part.extrude '{"depth":10}'
npm run rs -- run bracket.robshape var.add '{"name":"thick","value":12}'   # then use "#thick" as a depth, radius...
npm run rs -- inspect bracket.robshape --geometry      # features, parts, every face and edge with its number
npm run rs -- run bracket.robshape part.fillet '{"edges":[{"part":"Part 1","edge":3}],"radius":3}'
npm run rs -- run bracket.robshape part.edit '{"feature":"Extrude 1","set":{"depth":"1 in"}}'
npm run rs -- step bracket.robshape bracket.step
```

`run` rebuilds, prints each feature's status and saves the stable references. Lengths are mm numbers or unit strings ("1 in", "3/8\""). New commands go in `COMMANDS`; `npm run test:commands` checks the registry.

## Layout

| Folder | What lives there |
| --- | --- |
| `src/App.tsx` | Workspace: document + undo history, tab bar, toolbar/panel slots, autosave. Mounts one editor per active tab. |
| `src/model/` | `document.ts` (all JSON types: tabs, features, instances, mates, groups, imports), `history.ts` (undo), `store.ts` (IndexedDB), `docFile.ts` (the .robshape file: gzipped JSON of the document plus its imported STEP data, typed arrays as base64), `backup.ts` (automatic backups to a folder you pick: latest copy per document plus one per day in History/), `useParts.ts` (Part Studio builds and imported meshes an assembly can use). |
| `src/cloud/`, `server/` | Online saving: the app's side and the Cloudflare server (off unless built with `npm run build:online`). |
| `src/kernel/` | `kernel.js` (feature replay, meshing, mate connectors, STEP import; framework-free, also runs in Node), `worker.js`, `client.ts` (one shared worker, cached rebuilds). |
| `src/viewer/` | Shared three.js `Viewer` (Onshape mouse mapping, view cube, picking hooks via `viewer.interaction`, `overlay` group), `meshObject.ts`. |
| `src/partstudio/` | `PartStudioEditor.tsx` (toolbars, feature dialogs, picking), `sketcher.ts` (sketch mode UI), `solver.ts` (constraint solver + DOF), `sketchOps.ts` (trim, fillet, offset, mirror, pattern, project), `FeatureList.tsx`. |
| `src/assembly/` | `AssemblyEditor.tsx` (insert, import, mate dialog, drag, fix, group), `solver.ts` (mate graph solve, UI-free), `mateRefs.ts` (finds each mate's connector again after its part is edited). |
| `src/ui/` | Shared toolbar, dialog frame and list pieces. |
| `src/onshape/` | `exporter.js` (the bookmarklet that runs in Onshape), `importBundle.ts` (export file or STEP -> tabs, mates), import dialogs. |
| `src/kernel/stepStructure.js` | STEP product tree, names, colours and placements read from the file's text (no OpenCascade). |
| `src/theme/tokens.css` | Palette and design tokens. |

### Where to extend
- **New sketch tool or constraint**: `src/partstudio/sketcher.ts` (tool modes), geometry edits in
  `sketchOps.ts`, constraint residuals in `solver.ts` (`residualFn`), and the sketch toolbar in
  `PartStudioEditor.tsx` (`sketchTools`). New entity types also need sampling in `src/kernel/sketchGeom.js`
  and a profile in `sketchProfiles()` / `drawingOf()` in `src/kernel/kernel.js`.
- **New part feature**: add its type to `Feature` in `src/model/document.ts`, replay it in `rebuild()` in
  `kernel.js`, and add a toolbar entry plus dialog case in `PartStudioEditor.tsx`.
- **New mate**: add the type to `MateType`, its motion to `motion()` and `MATE_DOF` in `solver.ts`, and a toolbar entry in `AssemblyEditor.tsx`.

Every feature's result is checked with OpenCascade's validity checker (`checkValid()` in `kernel.js`); a feature that
would leave broken geometry fails instead. Move face (`moveFaces()`) edits parts with no history: flat faces move by
adding or cutting the prism they sweep, round holes and bosses are refilled and recut (OpenCascade.js here has no
per-face offset). STEP export of a Part Studio's parts is `exportStepBytes()`, reached from the Parts list.

Conventions: Z up, millimetres, Top = XY, Front = XZ, Right = YZ. Instance and group transforms are column-major 4×4 arrays (three.js order).
Mates default to the two connectors' Z axes opposed (face against face); Flip aligns them. Closed mate loops are checked and flagged, not solved.
Mate connector ids: `f<i>` face centre or cylinder axis, `f<i>e<j>` circle centre, `f<i>m<j>` edge midpoint, `f<i>p<j>s|e` corner
(all in `connectorsOf()` in `kernel.js`); `mc:<id>` is an explicit Mate connector stored on the assembly.
