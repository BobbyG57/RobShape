import type { ReactNode } from 'react';

/** Line icons for the documents page, 16x16 in a 20 box, drawn with currentColor. */
const I = ({ children, size = 16 }: { children: ReactNode; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
    {children}
  </svg>
);
const B = 'var(--rs-blue-200)';

export const homeIcons = {
  folder: <I><path d="M2.5 5.5h5l1.5 2h8.5v8.5h-15z" fill={B} /></I>,
  folderOpen: <I><path d="M2.5 15.5v-10h5l1.5 2h6.5v2" /><path d="M2.5 15.5 5 9.5h12.5L15 15.5z" fill={B} /></I>,
  folderBig: (
    <svg width="56" height="56" viewBox="0 0 20 20" fill="none" stroke="var(--rs-blue-400)" strokeWidth="0.8" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 5.5h5l1.5 2h8.5v8.5h-15z" fill="var(--rs-blue-100)" />
    </svg>
  ),
  newFolder: <I><path d="M2.5 5.5h5l1.5 2h8.5v8.5h-15z" /><path d="M10 9.5v4.5M7.75 11.75h4.5" /></I>,
  clock: <I><circle cx="10" cy="10" r="7" /><path d="M10 6v4l3 2" /></I>,
  trash: <I><path d="M4 6h12M8 6V4h4v2M5.5 6l1 11h7l1-11" /></I>,
  restore: <I><path d="M4 10a6 6 0 1 0 2-4.5" /><path d="M4 3v3.5h3.5" /></I>,
  move: <I><path d="M2.5 5.5h5l1.5 2h8.5v8.5h-15z" /><path d="M7 12h6M11 10l2 2-2 2" /></I>,
  copy: <I><rect x="6.5" y="6.5" width="10" height="10" rx="1" /><path d="M13.5 6.5V3.5h-10v10h3" /></I>,
  open: <I><path d="M11 3h6v6M17 3l-8 8" /><path d="M15 12v5H3V5h5" /></I>,
  up: <I size={12}><path d="M10 16V4M5 9l5-5 5 5" /></I>,
  down: <I size={12}><path d="M10 4v12M5 11l5 5 5-5" /></I>,
  list: <I><path d="M3 5h14M3 10h14M3 15h14" /></I>,
  grid: <I><rect x="3" y="3" width="6" height="6" /><rect x="11" y="3" width="6" height="6" /><rect x="3" y="11" width="6" height="6" /><rect x="11" y="11" width="6" height="6" /></I>,
};
