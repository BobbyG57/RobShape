import { useState, type ReactNode } from 'react';
import { icons } from '../components/icons';

export function Section({ title, count, children, defaultOpen = true }: { title: string; count?: number; children: ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className="fl-section">
      <button className={'fl-section-head' + (open ? ' open' : '')} onClick={() => setOpen(!open)}>
        <span className="chev">{icons.chevron}</span>
        {title}
        {count !== undefined && <span className="fl-count">({count})</span>}
      </button>
      {open && <div className="fl-section-body">{children}</div>}
    </section>
  );
}

export function Filter({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <label className="fl-filter">
      {icons.filter}
      <input placeholder="Filter by name or type" value={value} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}
