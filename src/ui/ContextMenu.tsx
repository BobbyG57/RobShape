import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/**
 * Onshape-style right-click menus. Every editor builds a plain list of items for what was clicked
 * (face, edge, part, feature, tab...) and opens it at the pointer; this component places it inside the
 * window, closes it on outside clicks, wheel, Escape or blur, and handles arrow keys.
 */
export type MenuItem =
  | {
      label: string;
      icon?: ReactNode;
      /** shortcut shown on the right, e.g. "Shift+S" */
      hint?: string;
      onSelect: () => void;
      disabled?: boolean;
      danger?: boolean;
      /** a check mark in front (toggles such as display modes) */
      checked?: boolean;
    }
  | 'sep'
  | null
  | false
  | undefined;

export interface MenuState {
  x: number;
  y: number;
  /** muted line at the top naming what was clicked ("Face of Part 1", "3 parts") */
  title?: string;
  items: MenuItem[];
}

/** Menu state plus open/close helpers. `open` drops empty menus and doubled or trailing separators. */
export function useContextMenu() {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const open = useCallback((at: { clientX: number; clientY: number }, items: MenuItem[], title?: string) => {
    const clean = tidy(items);
    setMenu(clean.length ? { x: at.clientX, y: at.clientY, items: clean, title } : null);
  }, []);
  const close = useCallback(() => setMenu(null), []);
  return { menu, open, close };
}

function tidy(items: MenuItem[]): MenuItem[] {
  const out: MenuItem[] = [];
  for (const it of items) {
    if (!it) continue;
    if (it === 'sep' && (!out.length || out[out.length - 1] === 'sep')) continue;
    out.push(it);
  }
  while (out[out.length - 1] === 'sep') out.pop();
  return out;
}

export function ContextMenu({ menu, onClose }: { menu: MenuState | null; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  // keep it inside the window: flip left / up when it would run off the edge
  useLayoutEffect(() => {
    if (!menu || !ref.current) return setPos(null);
    const r = ref.current.getBoundingClientRect();
    const pad = 6;
    let left = menu.x + 2;
    let top = menu.y + 2;
    if (left + r.width > window.innerWidth - pad) left = Math.max(pad, menu.x - r.width - 2);
    if (top + r.height > window.innerHeight - pad) top = Math.max(pad, window.innerHeight - pad - r.height);
    setPos({ left, top });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const outside = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
        return;
      }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
      e.preventDefault();
      const btns = [...(ref.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
      if (!btns.length) return;
      const i = btns.indexOf(document.activeElement as HTMLButtonElement);
      const next =
        e.key === 'Home' ? 0 : e.key === 'End' ? btns.length - 1 : e.key === 'ArrowDown' ? (i + 1) % btns.length : (i <= 0 ? btns.length : i) - 1;
      btns[next].focus();
    };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('wheel', outside, true);
    window.addEventListener('contextmenu', outside, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('blur', onClose);
    window.addEventListener('resize', onClose);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('wheel', outside, true);
      window.removeEventListener('contextmenu', outside, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('blur', onClose);
      window.removeEventListener('resize', onClose);
    };
  }, [menu, onClose]);

  if (!menu) return null;
  return createPortal(
    <div
      ref={ref}
      className="ctx-menu"
      role="menu"
      style={pos ?? { left: menu.x, top: menu.y, visibility: 'hidden' }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {menu.title && <div className="ctx-title">{menu.title}</div>}
      {menu.items.map((it, i) =>
        it === 'sep' ? (
          <div key={i} className="ctx-sep" role="separator" />
        ) : it ? (
          <button
            key={i}
            role="menuitem"
            className={(it.danger ? 'danger' : '') + (it.checked ? ' checked' : '')}
            disabled={it.disabled}
            onClick={() => {
              onClose();
              it.onSelect();
            }}
          >
            <span className="ctx-icon">{it.icon}</span>
            <span className="ctx-label">{it.label}</span>
            {it.hint && <kbd>{it.hint}</kbd>}
          </button>
        ) : null,
      )}
    </div>,
    document.body,
  );
}
