import { useEffect, useRef } from 'react';
import { icons } from '../components/icons';
import { exporterBookmarklet } from './exporter.js';

/**
 * How to bring an Onshape document over: a bookmarklet that exports it from the signed-in Onshape tab,
 * then picking the file it saves.
 */
export function OnshapeDialog({ onClose, onChoose }: { onClose: () => void; onChoose: () => void }) {
  const link = useRef<HTMLAnchorElement>(null);
  // React refuses javascript: URLs in JSX, so set the bookmarklet's address directly
  useEffect(() => link.current?.setAttribute('href', exporterBookmarklet()), []);
  return (
    <div className="modal-scrim" onMouseDown={onClose}>
      <div className="modal wide" role="dialog" aria-label="Import from Onshape" onMouseDown={(e) => e.stopPropagation()}>
        <h2>Import from Onshape</h2>
        <ol className="steps">
          <li>
            Drag this button to your browser's bookmarks bar (once):{' '}
            <a ref={link} className="bookmarklet" onClick={(e) => e.preventDefault()} title="Drag me to the bookmarks bar">
              {icons.onshape} RobShape export
            </a>
          </li>
          <li>
            Open the Onshape document and click the bookmark. It exports every Part Studio and Assembly (and the parts they
            use from other documents) to one file, <code>&lt;document&gt;.robshape-onshape.gz</code>. It uses your Onshape
            sign-in in that tab, so it does not use up API calls. Larger documents take a few seconds per Part Studio.
          </li>
          <li>Choose that file here. Each Part Studio and Assembly becomes a tab in this document.</li>
        </ol>
        <p className="note">
          What comes across: parts with their names and colours, every assembly instance where Onshape placed it, fixed
          and hidden parts, subassemblies (as rigid groups), Group mates, and Fastened, Revolute, Slider and Planar mates.
          Onshape only exports geometry, not feature history, so imported parts start as an Import feature you can sketch
          on and build from.
        </p>
        <div className="modal-actions">
          <button className="btn" onClick={onClose}>Close</button>
          <button className="btn primary" onClick={onChoose}>{icons.upload} Choose export file…</button>
        </div>
      </div>
    </div>
  );
}

export function BusyDialog({ text }: { text: string }) {
  return (
    <div className="modal-scrim">
      <div className="modal" role="status">
        <h2>Importing…</h2>
        <p>{text}</p>
        <div className="busy-bar"><div /></div>
      </div>
    </div>
  );
}

export function ProblemsDialog({ title, problems, onClose }: { title: string; problems: string[]; onClose: () => void }) {
  return (
    <div className="modal-scrim" onMouseDown={onClose}>
      <div className="modal wide" role="dialog" aria-label={title} onMouseDown={(e) => e.stopPropagation()}>
        <h2>{title}</h2>
        <p>These did not come across:</p>
        <ul className="problems">{problems.map((p, i) => <li key={i}>{p}</li>)}</ul>
        <div className="modal-actions">
          <button className="btn primary" autoFocus onClick={onClose}>OK</button>
        </div>
      </div>
    </div>
  );
}
