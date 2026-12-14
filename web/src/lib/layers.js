/**
 * Open layers (dialogs and slide-in menus), topmost last.
 *   - Escape closes only the topmost layer, not everything under it.
 *   - The page behind stays locked until the last layer is gone, whatever
 *     order they unmount in.
 */
import { useEffect, useRef, useState } from 'react';

const layers = []; // { order, ref }, sorted: a dialog renders before the ones inside it
let nextOrder = 0;
let pageOverflow = '';

function onKeyDown(e) {
  if (e.key === 'Escape') layers[layers.length - 1]?.ref.current?.();
}

/** @param {(() => void)|null} onEscape latest handler; null = ignore Escape (locked dialog) */
export function useLayer(onEscape) {
  const ref = useRef(onEscape);
  ref.current = onEscape;
  const [order] = useState(() => (nextOrder += 1));
  useEffect(() => {
    if (!layers.length) {
      pageOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      document.addEventListener('keydown', onKeyDown);
    }
    const layer = { order, ref };
    layers.push(layer);
    layers.sort((a, b) => a.order - b.order);
    return () => {
      layers.splice(layers.indexOf(layer), 1);
      if (!layers.length) {
        document.body.style.overflow = pageOverflow;
        document.removeEventListener('keydown', onKeyDown);
      }
    };
  }, [order]);
}
