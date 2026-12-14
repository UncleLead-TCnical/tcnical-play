/**
 * Where a top-bar menu opens.
 *   desktop         dropdown under its button
 *   phone / touch   panel sliding in from the right, closed by a swipe right,
 *                   a tap outside, the close button or Escape
 * The panel is rendered into <body>: inside the top bar, its backdrop-filter
 * would make "position: fixed" relative to the bar instead of the screen.
 */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useUiProfile } from '../UiProfileContext.jsx';
import { useLayer } from '../lib/layers.js';
import { useSwipeToClose } from '../lib/swipe.js';
import { Button } from './ui.jsx';

const NARROW = '(max-width: 720px)';

/** True when menus should slide in: narrow window, touch-first device or tablet mode. */
export function useDrawerMode() {
  const ui = useUiProfile();
  const [narrow, setNarrow] = useState(() => Boolean(window.matchMedia?.(NARROW).matches));
  useEffect(() => {
    const m = window.matchMedia?.(NARROW);
    if (!m) return undefined;
    const onChange = () => setNarrow(m.matches);
    m.addEventListener?.('change', onChange);
    return () => m.removeEventListener?.('change', onChange);
  }, []);
  return narrow || ui.touchFirst || ui.profile === 'tablet';
}

function Drawer({ label, role, onClose, children }) {
  const panel = useRef(null);
  const swipe = useSwipeToClose(panel, onClose);
  useLayer(onClose);
  useEffect(() => {
    const before = document.activeElement;
    panel.current?.focus();
    return () => before?.focus?.();
  }, []);
  return createPortal(
    <div className="drawer-scrim" onClick={(e) => e.target === e.currentTarget && onClose()} {...swipe}>
      <div className="drawer" ref={panel} tabIndex={-1}>
        <div className="drawer-head">
          <strong className="strong">{label}</strong>
          <Button variant="ghost" size="sm" icon="x" aria-label={`Close ${label.toLowerCase()}`} onClick={onClose} />
        </div>
        <div className="drawer-body" role={role} aria-label={label}>
          {children}
        </div>
      </div>
    </div>,
    document.body,
  );
}

export default function MenuSurface({ drawer, label, role, wide, onClose, children }) {
  if (drawer) {
    return (
      <Drawer label={label} role={role} onClose={onClose}>
        {children}
      </Drawer>
    );
  }
  return (
    <div className={`menu${wide ? ' wide' : ''}`} role={role} aria-label={label}>
      {children}
    </div>
  );
}
