import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { getVarScope, showLength, useUnits } from '../model/units';

/**
 * Suggests variables while a formula is typed: after # in any input marked data-formula (dialog fields,
 * sketch dimensions, the Variables panel). Up/Down moves, Enter, Tab or a click puts the name in.
 * Mounted once, by App.
 */
interface Open { input: HTMLInputElement; from: number; to: number; names: { name: string; note: string }[]; x: number; y: number }

export function VariableSuggest() {
  const units = useUnits();
  const [open, setOpenState] = useState<Open | null>(null);
  const [sel, setSelState] = useState(0);
  const ref = useRef({ open, sel });
  const setOpen = (o: Open | null) => { ref.current = { open: o, sel: 0 }; setOpenState(o); setSelState(0); };
  const setSel = (n: number) => { ref.current.sel = n; setSelState(n); };

  const pick = (o: Open, name: string) => {
    o.input.setRangeText('#' + name, o.from, o.to, 'end');
    o.input.focus();
    setOpen(null);
  };
  const pickRef = useRef(pick);
  pickRef.current = pick;

  useEffect(() => {
    const onInput = (e: Event) => {
      const input = e.target as HTMLInputElement;
      if (input.dataset?.formula === undefined) return;
      const to = input.selectionStart ?? input.value.length;
      const typed = /#(\w*)$/.exec(input.value.slice(0, to));
      const own = input.dataset.formula.toLowerCase(); // a variable doesn't suggest itself
      const q = typed?.[1].toLowerCase() ?? '';
      const names = !typed
        ? []
        : [...getVarScope()]
            .filter(([k]) => k !== own && k.includes(q))
            .sort((a, b) => Number(b[0].startsWith(q)) - Number(a[0].startsWith(q)))
            .slice(0, 8)
            .map(([, v]) => ({ name: v.name, note: v.d === 1 ? showLength(v.v, units) : String(v.v) }));
      if (!names.length) return ref.current.open && setOpen(null);
      const r = input.getBoundingClientRect();
      setOpen({ input, from: to - typed![0].length, to, names, x: r.left, y: r.bottom + 2 });
    };
    // on window, capturing, so the keys are taken before the field or a dialog sees them
    const onKey = (e: KeyboardEvent) => {
      const { open: o, sel: s } = ref.current;
      if (!o || e.target !== o.input) return;
      const n = o.names.length;
      if (e.key === 'ArrowDown') setSel((s + 1) % n);
      else if (e.key === 'ArrowUp') setSel((s + n - 1) % n);
      else if (e.key === 'Enter' || e.key === 'Tab') {
        const whole = o.names[s].name.toLowerCase() === o.input.value.slice(o.from + 1, o.to).toLowerCase();
        pickRef.current(o, o.names[s].name);
        if (whole) return; // already typed in full: let Enter accept the field
      } else if (e.key === 'Escape') setOpen(null);
      else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    const shut = (e: Event) => { if (ref.current.open && e.target === ref.current.open.input) setOpen(null); };
    window.addEventListener('input', onInput, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('focusout', shut, true);
    return () => {
      window.removeEventListener('input', onInput, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('focusout', shut, true);
    };
  }, [units]);

  if (!open) return null;
  return createPortal(
    <div className="var-suggest" role="listbox" style={{ left: open.x, top: open.y }} onMouseDown={(e) => e.preventDefault()}>
      {open.names.map((n, i) => (
        <button key={n.name} role="option" aria-selected={i === sel} tabIndex={-1} className={i === sel ? 'on' : ''} onMouseMove={() => i !== sel && setSel(i)} onClick={() => pick(open, n.name)}>
          <span>#{n.name}</span>
          <em>{n.note}</em>
        </button>
      ))}
    </div>,
    document.body,
  );
}
