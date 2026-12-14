/**
 * Horizontal swipes for the slide-in menu. Listeners are passive touch events:
 * nothing is blocked, so vertical scrolling, pinch zoom and taps stay native.
 */
import { useEffect, useRef } from 'react';

export const SWIPE = Object.freeze({
  lock: 10, // px of movement before the direction is decided
  distance: 60, // px that count as a swipe
  ratio: 1.5, // how much more horizontal than vertical it must be
  maxMs: 700, // slower than this is a drag, not an opening swipe
});

/** 'left' | 'right' | null (vertical), or undefined while it is too short to tell. */
export function swipeAxis(dx, dy) {
  if (Math.hypot(dx, dy) < SWIPE.lock) return undefined;
  if (Math.abs(dx) < Math.abs(dy) * SWIPE.ratio) return null;
  return dx < 0 ? 'left' : 'right';
}

/** Places where a horizontal drag already means something else. */
export function blocksSwipe(target, win = window) {
  for (let el = target; el && el !== win.document.body; el = el.parentElement) {
    if (el.matches?.('input, textarea, select, [role="dialog"], [role="menu"], [data-no-swipe]')) return true;
    if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(win.getComputedStyle(el).overflowX)) return true;
  }
  return false;
}

/**
 * Open a right-hand menu: swipe left, starting in the right third of the
 * screen. The zone is much wider than the edge strip that Android and iOS
 * keep for their own "back" gesture.
 */
export function useSwipeToOpen(enabled, onOpen) {
  const open = useRef(onOpen);
  open.current = onOpen;
  useEffect(() => {
    if (!enabled) return undefined;
    let start = null;
    const onStart = (e) => {
      const t = e.touches[0];
      const ok = e.touches.length === 1 && t.clientX > (window.innerWidth * 2) / 3 && !document.querySelector('[role="dialog"]') && !blocksSwipe(e.target);
      start = ok ? { x: t.clientX, y: t.clientY, at: e.timeStamp } : null;
    };
    const onMove = (e) => {
      if (!start) return;
      const t = e.touches[0];
      const dx = t.clientX - start.x;
      const axis = swipeAxis(dx, t.clientY - start.y);
      if (axis === undefined) return;
      if (axis !== 'left' || e.touches.length > 1 || e.timeStamp - start.at > SWIPE.maxMs) start = null;
      else if (-dx >= SWIPE.distance) {
        start = null;
        open.current();
      }
    };
    const onEnd = () => {
      start = null;
    };
    const opts = { passive: true };
    document.addEventListener('touchstart', onStart, opts);
    document.addEventListener('touchmove', onMove, opts);
    document.addEventListener('touchend', onEnd, opts);
    document.addEventListener('touchcancel', onEnd, opts);
    return () => {
      document.removeEventListener('touchstart', onStart);
      document.removeEventListener('touchmove', onMove);
      document.removeEventListener('touchend', onEnd);
      document.removeEventListener('touchcancel', onEnd);
    };
  }, [enabled]);
}

/** Touch props for a right-hand panel: it follows the finger and closes on a swipe right. */
export function useSwipeToClose(panelRef, onClose) {
  const drag = useRef(null);
  const settle = () => {
    const el = panelRef.current;
    if (el) {
      el.style.transform = '';
      el.style.transition = '';
    }
    drag.current = null;
  };
  return {
    onTouchStart: (e) => {
      const t = e.touches[0];
      drag.current = e.touches.length === 1 ? { x: t.clientX, y: t.clientY, dx: 0, axis: undefined } : null;
    },
    onTouchMove: (e) => {
      const d = drag.current;
      if (!d) return;
      const t = e.touches[0];
      d.dx = t.clientX - d.x;
      d.axis ??= swipeAxis(d.dx, t.clientY - d.y);
      if (d.axis === null) drag.current = null; // scrolling the list
      else if (d.axis && panelRef.current) {
        panelRef.current.style.transition = 'none';
        panelRef.current.style.transform = `translateX(${Math.max(0, d.dx)}px)`;
      }
    },
    onTouchEnd: () => {
      const close = drag.current?.axis && drag.current.dx >= SWIPE.distance;
      if (close) onClose();
      else settle();
    },
    onTouchCancel: settle,
  };
}
