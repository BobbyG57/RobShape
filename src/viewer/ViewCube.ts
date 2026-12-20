import * as THREE from 'three';

interface Face {
  label: string;
  normal: THREE.Vector3;
  /** Euler that turns a +Z-facing plane (text up = +Y) into this face, text upright for a Z-up world. */
  rot: THREE.Euler;
}

const FACES: Face[] = [
  { label: 'Top', normal: new THREE.Vector3(0, 0, 1), rot: new THREE.Euler(0, 0, 0) },
  { label: 'Bottom', normal: new THREE.Vector3(0, 0, -1), rot: new THREE.Euler(Math.PI, 0, 0) },
  { label: 'Front', normal: new THREE.Vector3(0, -1, 0), rot: new THREE.Euler(Math.PI / 2, 0, 0, 'ZYX') },
  { label: 'Back', normal: new THREE.Vector3(0, 1, 0), rot: new THREE.Euler(Math.PI / 2, 0, Math.PI, 'ZYX') },
  { label: 'Right', normal: new THREE.Vector3(1, 0, 0), rot: new THREE.Euler(Math.PI / 2, 0, Math.PI / 2, 'ZYX') },
  { label: 'Left', normal: new THREE.Vector3(-1, 0, 0), rot: new THREE.Euler(Math.PI / 2, 0, -Math.PI / 2, 'ZYX') },
];

function labelTexture(text: string, hover: boolean): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d')!;
  g.fillStyle = hover ? '#d9e6fb' : '#f7f9fc';
  g.fillRect(0, 0, 128, 128);
  g.strokeStyle = '#7fa9ee';
  g.lineWidth = 4;
  g.strokeRect(2, 2, 124, 124);
  g.fillStyle = hover ? '#174aa3' : '#3d4654';
  g.font = '600 24px Inter, Segoe UI, system-ui, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(text, 64, 66);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

/** Small orientation cube in the viewport corner. Click a face to look at it. */
export class ViewCube {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.OrthographicCamera(-1.05, 1.05, 1.05, -1.05, 0.1, 20);
  private meshes: THREE.Mesh[] = [];
  private textures: { normal: THREE.CanvasTexture; hover: THREE.CanvasTexture }[] = [];
  private hovered = -1;
  private raycaster = new THREE.Raycaster();

  constructor(
    container: HTMLElement,
    private onPick: (dir: THREE.Vector3) => void,
  ) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(container.clientWidth || 110, container.clientHeight || 110);
    container.appendChild(this.renderer.domElement);

    FACES.forEach((f) => {
      const tex = { normal: labelTexture(f.label, false), hover: labelTexture(f.label, true) };
      this.textures.push(tex);
      const m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: tex.normal }));
      m.rotation.copy(f.rot);
      m.position.copy(f.normal).multiplyScalar(0.5);
      this.meshes.push(m);
      this.scene.add(m);
    });
    const edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(1.002, 1.002, 1.002)),
      new THREE.LineBasicMaterial({ color: 0x7fa9ee }),
    );
    this.scene.add(edges);

    // Small axis triad at the cube's corner (X red, Y green, Z blue, as is CAD convention).
    const origin = new THREE.Vector3(-0.5, -0.5, -0.5);
    const axis = (dir: THREE.Vector3, color: number) =>
      this.scene.add(new THREE.ArrowHelper(dir, origin, 1.3, color, 0.16, 0.09));
    axis(new THREE.Vector3(1, 0, 0), 0xd64545);
    axis(new THREE.Vector3(0, 1, 0), 0x2f9e44);
    axis(new THREE.Vector3(0, 0, 1), 0x2b6fdb);

    const el = this.renderer.domElement;
    el.addEventListener('pointermove', this.handleMove);
    el.addEventListener('pointerleave', () => this.setHover(-1));
    el.addEventListener('click', this.handleClick);
  }

  dispose() {
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  /** Match the main camera's orientation and draw. */
  sync(main: THREE.Camera) {
    this.camera.quaternion.copy(main.quaternion);
    this.camera.position.set(0, 0, 5).applyQuaternion(main.quaternion);
    this.camera.updateMatrixWorld();
    this.renderer.render(this.scene, this.camera);
  }

  private hit(e: MouseEvent): number {
    const r = this.renderer.domElement.getBoundingClientRect();
    const p = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(p, this.camera);
    const h = this.raycaster.intersectObjects(this.meshes, false)[0];
    return h ? this.meshes.indexOf(h.object as THREE.Mesh) : -1;
  }

  private handleMove = (e: PointerEvent) => this.setHover(this.hit(e));

  private handleClick = (e: MouseEvent) => {
    const i = this.hit(e);
    if (i < 0) return;
    const n = FACES[i].normal.clone();
    if (Math.abs(n.z) > 0.99) n.y = -1e-4; // stay off the pole so screen-up stays stable
    this.onPick(n.normalize());
  };

  private setHover(i: number) {
    if (i === this.hovered) return;
    if (this.hovered >= 0) (this.meshes[this.hovered].material as THREE.MeshBasicMaterial).map = this.textures[this.hovered].normal;
    if (i >= 0) (this.meshes[i].material as THREE.MeshBasicMaterial).map = this.textures[i].hover;
    this.hovered = i;
    this.renderer.domElement.style.cursor = i >= 0 ? 'pointer' : '';
  }
}
