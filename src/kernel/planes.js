// Datum planes, matching Replicad's named planes (Z up). Sketch x/y axes in world space.
export const PLANES = {
  XY: { x: [1, 0, 0], y: [0, 1, 0], n: [0, 0, 1], label: 'Top' },
  XZ: { x: [1, 0, 0], y: [0, 0, 1], n: [0, -1, 0], label: 'Front' },
  YZ: { x: [0, 1, 0], y: [0, 0, 1], n: [1, 0, 0], label: 'Right' },
};
