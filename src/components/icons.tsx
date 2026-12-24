import type { ReactNode } from 'react';

/** Simple line icons, 20x20, drawn with currentColor. Blue fills mark the "result" part of each tool. */
const I = ({ children, size = 20 }: { children: ReactNode; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
    {children}
  </svg>
);
const B = 'var(--rs-blue-200)';

export const icons = {
  logo: (
    <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 2 21 7v10l-9 5-9-5V7z" fill="var(--rs-primary)" />
      <path d="M12 2 21 7l-9 5-9-5z" fill="var(--rs-blue-300)" />
      <path d="M12 12v10l9-5V7z" fill="var(--rs-blue-700)" />
    </svg>
  ),
  undo: <I><path d="M7 5 3 9l4 4" /><path d="M3 9h9a5 5 0 0 1 0 10H9" /></I>,
  redo: <I><path d="m13 5 4 4-4 4" /><path d="M17 9H8a5 5 0 0 0 0 10h3" /></I>,
  sketch: <I><path d="M3 17 15 5l2 2L5 19H3z" fill={B} /><path d="m13 7 2 2" /></I>,
  extrude: <I><path d="M3 16l3-3h11l-3 3z" fill={B} /><path d="M3 16V8l3-3h11v8M14 16V8M3 8h11l3-3" /></I>,
  revolve: <I><path d="M10 2v16" strokeDasharray="2 1.5" /><path d="M12 5h4v7h-4z" fill={B} /><path d="M16.8 14.2c-.6 1.4-3.4 2.3-6.8 2.3-3.9 0-7-1.1-7-2.5S5.6 11.6 9 11.5" /><path d="m15 15.6 1.8-1.4 1.2 1.9" /></I>,
  fillet: <I><path d="M3 17V7h4a6 6 0 0 0 6 6h4v4z" fill={B} /><path d="M7 7a6 6 0 0 0 6 6" /></I>,
  chamfer: <I><path d="M3 17V7h5l5 5v5z" fill={B} /><path d="m8 7 5 5" /></I>,
  moveFace: <I><path d="M3 9h8v8H3z" /><path d="M11 9l4-4M11 17l4-4M3 9l4-4h8v8" strokeDasharray="2 2" /><path d="M13 3l4 0 0 4" /></I>,
  shell: <I><path d="M3 6h14v11H3z" /><path d="M6 6v8h8V6" fill={B} /></I>,
  hole: <I><path d="M3 8h14v9H3z" /><path d="M8 8v9M12 8v9" strokeDasharray="2 1.5" /><ellipse cx="10" cy="8" rx="2" ry="1" fill={B} /></I>,
  linearPattern: <I><rect x="3" y="7" width="4" height="6" fill={B} /><rect x="8.5" y="7" width="4" height="6" /><rect x="14" y="7" width="3" height="6" /></I>,
  circularPattern: <I><circle cx="10" cy="10" r="6" strokeDasharray="2 2" /><circle cx="10" cy="4" r="2" fill={B} /><circle cx="15.2" cy="13" r="2" /><circle cx="4.8" cy="13" r="2" /></I>,
  mirror: <I><path d="M10 2v16" strokeDasharray="2 1.5" /><path d="M8 5 3 8v6h5z" fill={B} /><path d="m12 5 5 3v6h-5z" /></I>,
  plane: <I><path d="M2 14 7 6h11l-5 8z" fill={B} /></I>,
  insert: <I><path d="M4 7h12v10H4z" /><path d="M10 2v8M7 7l3 3 3-3" /></I>,
  fastened: <I><circle cx="10" cy="10" r="3" fill={B} /><path d="M10 2v5M10 13v5M2 10h5M13 10h5" /></I>,
  revolute: <I><circle cx="10" cy="10" r="2.5" fill={B} /><path d="M4 7a7 7 0 0 1 12 0" /><path d="m15 4 1 3-3 0" /></I>,
  slider: <I><path d="M2 10h16" /><rect x="7" y="7" width="6" height="6" fill={B} /><path d="m4 8-2 2 2 2M16 8l2 2-2 2" /></I>,
  cylindrical: <I><ellipse cx="10" cy="5" rx="4" ry="1.6" fill={B} /><path d="M6 5v10M14 5v10" /><ellipse cx="10" cy="15" rx="4" ry="1.6" /></I>,
  planar: <I><path d="M2 13 6 7h12l-4 6z" /><rect x="8" y="8.5" width="4" height="3" fill={B} /></I>,
  ball: <I><circle cx="10" cy="8" r="4" fill={B} /><path d="M6 15h8M10 12v3" /></I>,
  group: <I><rect x="3" y="3" width="7" height="7" fill={B} /><rect x="10" y="10" width="7" height="7" /></I>,
  mateConnector: <I><circle cx="10" cy="10" r="2" fill={B} /><path d="M10 10V3M10 10l6 4M10 10l-6 4" /></I>,
  // part tools added for the combined app
  sweep: <I><path d="M3 16c4 0 4-10 9-10h5" strokeDasharray="2 1.5" /><circle cx="4" cy="16" r="2.5" fill={B} /><circle cx="16" cy="6" r="2.5" /></I>,
  draft: <I><path d="M5 17 7 5h6l2 12z" fill={B} /><path d="M3 17h14" /></I>,
  boolean: <I><circle cx="8" cy="10" r="5" fill={B} /><circle cx="12" cy="10" r="5" /></I>,
  split: <I><path d="M3 6h14v9H3z" /><path d="M2 12 18 9" strokeDasharray="2 1.5" /><path d="M3 12.8 17 10.2V15H3z" fill={B} /></I>,
  helix: <I><path d="M5 4c5 0 10 1.5 10 3s-10 1.5-10 3 10 1.5 10 3-10 1.5-10 3" /><path d="M5 4v12" strokeDasharray="1.5 1.5" /></I>,
  sheetMetal: <I><path d="M3 15h8l6-6V5" /><path d="M3 13h8l6-6" /></I>,
  // sketch tools
  select: <I><path d="M5 3l10 8-5 .6L12.5 17l-2 1-2.6-5.5L5 15z" /></I>,
  line: <I><path d="M4 16 16 4" /><circle cx="4" cy="16" r="1.6" fill={B} /><circle cx="16" cy="4" r="1.6" fill={B} /></I>,
  midLine: <I><path d="M3 17 17 3" /><circle cx="10" cy="10" r="1.8" fill={B} /><circle cx="17" cy="3" r="1.4" /></I>,
  rect: <I><rect x="3" y="5" width="14" height="10" /><circle cx="3" cy="15" r="1.4" fill={B} /><circle cx="17" cy="5" r="1.4" fill={B} /></I>,
  circle: <I><circle cx="10" cy="10" r="6.5" /><circle cx="10" cy="10" r="1.4" fill={B} /></I>,
  arc: <I><path d="M3 15a8 8 0 0 1 14 0" /><circle cx="3" cy="15" r="1.4" fill={B} /><circle cx="17" cy="15" r="1.4" fill={B} /></I>,
  tangentArc: <I><path d="M3 15h6" /><path d="M9 15a5 5 0 0 0 5-5V5" /><circle cx="9" cy="15" r="1.4" fill={B} /></I>,
  polygon: <I><path d="M10 3l6.5 4v6L10 17l-6.5-4V7z" /><circle cx="10" cy="10" r="1.2" fill={B} /></I>,
  slot: <I><rect x="2.5" y="6" width="15" height="8" rx="4" /><path d="M6.5 10h7" strokeDasharray="2 1.5" /><circle cx="6.5" cy="10" r="1.2" fill={B} /><circle cx="13.5" cy="10" r="1.2" fill={B} /></I>,
  spline: <I><path d="M3 15c3-9 6 1 9-5s4-3 5-4" /></I>,
  construction: <I><path d="M4 16 16 4" strokeDasharray="2.5 2" /></I>,
  sketchFillet: <I><path d="M4 4v6a6 6 0 0 0 6 6h6" /></I>,
  trim: <I><path d="M3 10h14" /><path d="M10 3v14" strokeDasharray="2 1.5" /><path d="m12 7 4 6M16 7l-4 6" /></I>,
  offset: <I><path d="M3 14 9 5h8" /><path d="M5 17l6-9h6" strokeDasharray="2 1.5" /></I>,
  use: <I><path d="M3 15 10 4l7 11z" strokeDasharray="2 1.5" /><path d="M6 13h8" /></I>,
  keyboard: <I><rect x="2.5" y="5" width="15" height="10" rx="1.5" /><path d="M5.5 8h.01M8.5 8h.01M11.5 8h.01M14.5 8h.01M6 12h8" /></I>,
  variable: <I><path d="M5.5 4C3 8 3 12 5.5 16M14.5 4c2.5 4 2.5 8 0 12" /><path d="m7.5 7.5 5 5M12.5 7.5l-5 5" /></I>,
  dimension: <I><path d="M3 6v8M17 6v8M3 10h14" /><path d="m6 8-3 2 3 2M14 8l3 2-3 2" /></I>,
  finish: <I size={18}><path d="m4 10 4 4 8-8" /></I>,
  // constraints
  coincident: <I><circle cx="10" cy="10" r="3" fill={B} /><circle cx="10" cy="10" r="6" /></I>,
  equal: <I><path d="M4 8h12M4 12h12" /></I>,
  horizontal: <I><path d="M3 10h14" /><path d="M3 7v6M17 7v6" /></I>,
  vertical: <I><path d="M10 3v14" /><path d="M7 3h6M7 17h6" /></I>,
  midpoint: <I><path d="M3 15 17 5" /><circle cx="10" cy="10" r="2" fill={B} /></I>,
  tangent: <I><circle cx="10" cy="11" r="5" /><path d="M3 6h14" /></I>,
  concentric: <I><circle cx="10" cy="10" r="5.6" /><circle cx="10" cy="10" r="2.6" /><path d="M10 1.8v3.4M10 14.8v3.4M1.8 10h3.4M14.8 10h3.4" /></I>,
  parallel: <I><path d="M4 16 10 4M10 16l6-12" /></I>,
  perpendicular: <I><path d="M3 16h14M10 16V3" /><path d="M10 12.5h3.5V16" /></I>,
  // assembly
  importStep: <I><path d="M4 3h8l4 4v10H4z" /><path d="M12 3v4h4" /><path d="M10 9v6M7 12l3 3 3-3" /></I>,
  import: <I><path d="M4 3h8l4 4v10H4z" /><path d="M12 3v4h4" /><path d="M10 9v6M7 12l3 3 3-3" /></I>,
  onshape: <I><circle cx="10" cy="10" r="7" /><path d="M10 6.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 1 0 0-7" /></I>,
  fix: <I><path d="M8 3h4l-1 5 3 3H6l3-3z" fill={B} /><path d="M10 11v6" /></I>,
  trash: <I size={16}><path d="M4 6h12M8 6V4h4v2M5.5 6l1 11h7l1-11" /></I>,
  play: <I size={14}><path d="M6 4l10 6-10 6z" fill="currentColor" /></I>,
  stop: <I size={14}><rect x="5" y="5" width="10" height="10" fill="currentColor" /></I>,
  flip: <I size={16}><path d="M10 3v14M6 6 3 10l3 4M14 6l3 4-3 4" /></I>,
  rotate: <I size={16}><path d="M15 6a6 6 0 1 0 1 6" /><path d="M16 2v4h-4" /></I>,
  download: <I size={16}><path d="M10 3v10M6 9l4 4 4-4M4 17h12" /></I>,
  upload: <I size={16}><path d="M10 13V3M6 7l4-4 4 4M4 17h12" /></I>,
  restoreVersion: <I size={16}><path d="M4 10a6 6 0 1 0 2-4.5" /><path d="M4 3v3.5h3.5" /><path d="M10 7v3l2 1.5" /></I>,
  newDoc: <I size={16}><path d="M5 3h7l3 3v11H5z" /><path d="M10 8v6M7 11h6" /></I>,
  edit: <I size={16}><path d="M4 16l1-4 8-8 3 3-8 8z" /></I>,
  // feature list
  origin: <I><circle cx="10" cy="10" r="2" fill="currentColor" /><path d="M10 3v4M10 13v4M3 10h4M13 10h4" /></I>,
  part: <I><path d="M10 3 17 7v7l-7 4-7-4V7z" fill={B} /><path d="M3 7l7 4 7-4M10 11v7" /></I>,
  instance: <I><path d="M10 3 17 7v7l-7 4-7-4V7z" /><path d="M3 7l7 4 7-4M10 11v7" /></I>,
  pin: <I><path d="M8 3h4l-1 5 3 3H6l3-3z" fill={B} /><path d="M10 11v6" /></I>,
  eye: <I><path d="M2 10s3-5 8-5 8 5 8 5-3 5-8 5-8-5-8-5z" /><circle cx="10" cy="10" r="2.2" /></I>,
  eyeOff: <I><path d="M2 10s3-5 8-5 8 5 8 5-3 5-8 5-8-5-8-5z" /><path d="m3 17 14-14" /></I>,
  chevron: <I size={14}><path d="m7 5 5 5-5 5" /></I>,
  plus: <I><path d="M10 4v12M4 10h12" /></I>,
  close: <I size={16}><path d="m5 5 10 10M15 5 5 15" /></I>,
  check: <I size={18}><path d="m4 10 4 4 8-8" /></I>,
  filter: <I size={16}><circle cx="9" cy="9" r="5" /><path d="m13 13 4 4" /></I>,
  zoomSel: <I><circle cx="8.5" cy="8.5" r="5" /><path d="m12.5 12.5 4.5 4.5" /><rect x="6.5" y="6.5" width="4" height="4" fill={B} /></I>,
  viewNormal: <I><path d="M3 13l6-3 8 3-6 3z" fill={B} /><path d="M10 11V3" /><path d="m7.5 5.5 2.5-2.5 2.5 2.5" /></I>,
  isolate: <I><rect x="6" y="6" width="8" height="8" fill={B} /><path d="M2 5V2h3M15 2h3v3M18 15v3h-3M5 18H2v-3" strokeDasharray="1.5 1.5" /></I>,
  hideOther: <I><rect x="7" y="7" width="6" height="6" fill={B} /><path d="M2 4h3M2 16h3M15 4h3M15 16h3" /><path d="m3 18 14-16" opacity=".5" /></I>,
  rollback: <I><path d="M3 10h14" strokeWidth="2.2" /><path d="M6 6h10M6 14h6" opacity=".5" /></I>,
  duplicate: <I><rect x="7" y="7" width="10" height="10" rx="1" /><path d="M13 7V4a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h3" /></I>,
  rename: <I><path d="M3 6h9M3 10h6M3 14h4" /><path d="m11 16 .6-2.4 4.6-4.6 1.8 1.8-4.6 4.6z" /></I>,
  suppress: <I><circle cx="10" cy="10" r="6.5" /><path d="m5.5 14.5 9-9" /></I>,
  cancel: <I><path d="m5 5 10 10M15 5 5 15" /></I>,
  fit: <I size={18}><path d="M3 7V3h4M13 3h4v4M17 13v4h-4M7 17H3v-4" /><rect x="7" y="7" width="6" height="6" /></I>,
  home: <I size={18}><path d="M3 9 10 3l7 6v8H3z" /><path d="M8 17v-5h4v5" /></I>,
  display: <I size={18}><path d="M10 3 17 7v7l-7 4-7-4V7z" fill={B} /></I>,
  menu: <I size={16}><path d="M3 5h14M3 10h14M3 15h14" /></I>,
  section: <I size={18}><path d="M4 7 10 4l6 3v6l-6 3-6-3z" /><path d="M2 11.5 10 8l8 3.5-8 3.5z" fill={B} /></I>,
  measure: <I size={18}><path d="M2 13 13 2l5 5L7 18z" /><path d="m5 10 1.5 1.5M7.5 7.5 9 9M10 5l1.5 1.5" /></I>,
  partStudioTab: <I size={16}><path d="M10 3 17 7v7l-7 4-7-4V7z" fill={B} /></I>,
  assemblyTab: <I size={16}><rect x="2.5" y="8" width="8" height="8" fill={B} /><path d="M9 2.5h8v8H9z" /></I>,
};

export type IconName = keyof typeof icons;
