// Assembly solver (first version), from the v0.1 assemblies prototype.
// Mates and groups form a graph between instances. Starting from fixed instances, each link places
// the instance on its far side:   W(B) = W(A) · L
//   mate:  L = F(a) · R(mate) · F(b)⁻¹, where F() is a mate connector frame and
//          R = rotZ(rot90·90°) · offset · motion · [flip ? I : rotX(180°)]
//          offset (Onshape's mate offset): trans(x, y, z) · rotZ(angle°), in the first connector's frame
//          motion: fastened I | revolute rotZ(value°) | slider transZ(value) | planar trans(u, v, 0)·rotZ(value°)
//   group: L = the member's placement relative to the group's first member, stored when grouped.
// Default is "primary axes opposed" (face against face, like Onshape's implicit face connectors); Flip aligns them.
// Closed loops are not solved yet: a link that closes a loop is only checked, and marked
// "conflict" when the loop does not already close.
import * as THREE from 'three';
import type { Connector } from '../kernel/types';
import type { Group, Instance, Mate, MateConnector } from '../model/document';

const M4 = THREE.Matrix4;
const ROT_X_180 = new M4().makeRotationX(Math.PI);

export type ConnLookup = (instId: string, connId: string) => Connector | undefined;

export function connFrame(conn: Connector) {
  const z = new THREE.Vector3(...conn.z).normalize();
  const x = new THREE.Vector3(...conn.x).normalize();
  const y = new THREE.Vector3().crossVectors(z, x);
  return new M4().makeBasis(x, y, z).setPosition(...conn.origin);
}

/** Motion part of a mate, before the flip. */
function motion(m: Mate) {
  if (m.type === 'revolute') return new M4().makeRotationZ(((m.value || 0) * Math.PI) / 180);
  if (m.type === 'slider') return new M4().makeTranslation(0, 0, m.value || 0);
  if (m.type === 'planar') return new M4().makeTranslation(m.u || 0, m.v || 0, 0).multiply(new M4().makeRotationZ(((m.value || 0) * Math.PI) / 180));
  return new M4();
}

/** rotZ(rot90) · offset: the part of the mate frame that sits before the motion. */
function preMotion(m: Mate) {
  const R = new M4().makeRotationZ(((m.rot90 || 0) * Math.PI) / 2);
  const o = m.offset;
  if (o) R.multiply(new M4().makeTranslation(o.x || 0, o.y || 0, o.z || 0)).multiply(new M4().makeRotationZ(((o.angle || 0) * Math.PI) / 180));
  return R;
}

export function mateRel(m: Mate) {
  const R = preMotion(m);
  R.multiply(motion(m));
  if (!m.flip) R.multiply(ROT_X_180);
  return R;
}

export const MATE_DOF: Record<Mate['type'], number> = { fastened: 0, revolute: 1, slider: 1, planar: 3 };

/** A rigid link between two instances: W(b) = W(a) · L. */
export interface Link {
  id: string;
  kind: 'mate' | 'group';
  a: string;
  b: string;
  L: THREE.Matrix4;
  dof: number;
  mate?: Mate;
}

export interface Solved {
  world: Map<string, THREE.Matrix4>;
  info: Map<string, { grounded: boolean; parent: string | null; parentLink: Link | null }>;
  /** mate or group id -> ok | invalid | conflict | suppressed */
  status: Map<string, string>;
}

function close(A: THREE.Matrix4, B: THREE.Matrix4) {
  const a = A.elements, b = B.elements;
  for (let i = 0; i < 16; i++) {
    const tol = i >= 12 ? 0.02 : 1e-4; // mm for translation, unitless for rotation
    if (Math.abs(a[i] - b[i]) > tol) return false;
  }
  return true;
}

/**
 * Explicit mate connector -> connector frame in part coordinates:
 * F(base) · trans(offset) · rotZ(angle + rot90·90°) · [flip ? rotX(180°) : I]
 */
export function explicitConnector(mc: MateConnector, base: Connector): Connector {
  const F = connFrame(base)
    .multiply(new M4().makeTranslation(...mc.offset))
    .multiply(new M4().makeRotationZ((((mc.angle || 0) + (mc.rot90 || 0) * 90) * Math.PI) / 180));
  if (mc.flip) F.multiply(ROT_X_180);
  const e = F.elements;
  return { id: 'mc:' + mc.id, name: mc.name, origin: [e[12], e[13], e[14]], z: [e[8], e[9], e[10]], x: [e[0], e[1], e[2]], face: base.face };
}

/**
 * opts.prefer: free (unfixed) instances to use as anchors first. While a mate is being created the
 * second connector's part is preferred, so the first-picked part moves to the second (Onshape's rule)
 * unless the first part is the one tied to something fixed.
 */
export function solve(instances: Instance[], mates: Mate[], groups: Group[], conn: ConnLookup, opts: { prefer?: string[] } = {}): Solved {
  const byId = new Map(instances.map((i) => [i.id, i]));
  const world = new Map<string, THREE.Matrix4>();
  const info: Solved['info'] = new Map();
  const status = new Map<string, string>();
  const adj = new Map<string, Link[]>(instances.map((i) => [i.id, []]));
  const addLink = (l: Link) => {
    adj.get(l.a)!.push(l);
    adj.get(l.b)!.push(l);
  };

  for (const g of groups) {
    if (g.suppressed) { status.set(g.id, 'suppressed'); continue; }
    const members = g.members.filter((id) => byId.has(id));
    if (members.length < 2) { status.set(g.id, 'invalid'); continue; }
    status.set(g.id, 'ok');
    for (const id of members.slice(1)) {
      if (!g.rel[id]) continue;
      addLink({ id: g.id, kind: 'group', a: members[0], b: id, L: new M4().fromArray(g.rel[id]), dof: 0 });
    }
  }
  for (const m of mates) {
    if (m.suppressed) { status.set(m.id, 'suppressed'); continue; }
    const ca = byId.has(m.a?.inst) ? conn(m.a.inst, m.a.conn) : undefined;
    const cb = byId.has(m.b?.inst) ? conn(m.b.inst, m.b.conn) : undefined;
    if (!ca || !cb || m.a.inst === m.b.inst) { status.set(m.id, 'invalid'); continue; }
    status.set(m.id, 'ok');
    const L = connFrame(ca).multiply(mateRel(m)).multiply(connFrame(cb).invert());
    addLink({ id: m.id, kind: 'mate', a: m.a.inst, b: m.b.inst, L, dof: MATE_DOF[m.type], mate: m });
  }

  const seed = (i: Instance) => {
    world.set(i.id, new M4().fromArray(i.T));
    info.set(i.id, { grounded: !!i.fixed, parent: null, parentLink: null });
  };
  const fixed = instances.filter((i) => i.fixed);
  fixed.forEach(seed);
  const prefer = (opts.prefer ?? []).map((id) => byId.get(id)).filter((i): i is Instance => !!i && !i.fixed);
  const order = [...fixed, ...prefer, ...instances.filter((i) => !i.fixed)];
  const expanded = new Set<string>();

  for (const root of order) {
    if (expanded.has(root.id)) continue;
    if (!world.has(root.id)) seed(root);
    const queue = [root.id];
    while (queue.length) {
      const cur = queue.shift()!;
      if (expanded.has(cur)) continue;
      expanded.add(cur);
      for (const l of adj.get(cur)!) {
        if (l === info.get(cur)!.parentLink) continue;
        const other = l.a === cur ? l.b : l.a;
        const W = l.a === cur ? world.get(cur)!.clone().multiply(l.L) : world.get(cur)!.clone().multiply(l.L.clone().invert());
        if (!world.has(other)) {
          world.set(other, W);
          info.set(other, { grounded: info.get(cur)!.grounded, parent: cur, parentLink: l });
          queue.push(other);
        } else if (info.get(other)!.parentLink !== l && !close(W, world.get(other)!)) {
          status.set(l.id, 'conflict');
        }
      }
    }
  }
  return { world, info, status };
}

/**
 * For dragging: the frame whose XY plane / Z axis carries the mate's motion, on the parent side,
 * and the sign that maps the child's motion to the mate values.
 *   child = b:  W(b) = W(a)·Fa·P·T(u,v)·Rz(val)·X·Fb⁻¹   -> frame W(a)·Fa·P, sign +1   (P = rot90 · offset)
 *   child = a:  W(a) = W(b)·Fb·X⁻¹·Rz(-val)·T(-u,-v)·P⁻¹·Fa⁻¹ -> frame W(b)·Fb·X⁻¹·Rz(-val), sign -1
 * For revolute and slider (motion along/about Z only) both frames share the same Z axis.
 */
export function dofFrame(m: Mate, childId: string, world: Map<string, THREE.Matrix4>, conn: ConnLookup) {
  if (m.b.inst === childId) {
    const F = world.get(m.a.inst)!.clone().multiply(connFrame(conn(m.a.inst, m.a.conn)!));
    F.multiply(preMotion(m));
    return { F, sign: 1 };
  }
  const F = world.get(m.b.inst)!.clone().multiply(connFrame(conn(m.b.inst, m.b.conn)!));
  if (!m.flip) F.multiply(ROT_X_180);
  if (m.type === 'planar') F.multiply(new M4().makeRotationZ((-(m.value || 0) * Math.PI) / 180));
  return { F, sign: -1 };
}

/** Number of degrees of freedom between an instance and the fixed world, and a label for the list. */
export function dofLabel(s: Solved, inst: Instance) {
  const inf = s.info.get(inst.id);
  if (!inf) return '';
  if (inst.fixed) return 'Fixed';
  let n = 0;
  let cur: string | null = inst.id;
  while (cur && s.info.get(cur)?.parentLink) {
    n += s.info.get(cur)!.parentLink!.dof;
    cur = s.info.get(cur)!.parent;
  }
  if (!inf.grounded) return inf.parent ? `Free group${n ? `, ${n} DOF` : ''}` : 'Free';
  return n ? `${n} DOF` : 'Locked';
}
