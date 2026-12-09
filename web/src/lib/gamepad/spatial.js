/**
 * Spatial focus navigation for D-pad / stick input: pick the focusable whose
 * centre lies in the pressed direction, preferring the closest one on the
 * same row/column. Pure (rects in, index out) so it is unit-testable.
 */

export const DIRECTIONS = ['up', 'down', 'left', 'right'];

const center = (r) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });

/**
 * @param {{left:number,top:number,width:number,height:number}|null} from  rect of the focused element (null = nothing focused)
 * @param {Array<{left:number,top:number,width:number,height:number}>} rects candidate rects, in DOM order
 * @param {'up'|'down'|'left'|'right'} dir
 * @returns {number} index into rects, or -1 when nothing lies that way
 */
export function pickNext(from, rects, dir) {
  if (!rects.length) return -1;
  if (!from) return 0;
  const a = center(from);
  let best = -1;
  let bestScore = Infinity;
  rects.forEach((r, i) => {
    const b = center(r);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    let primary;
    let ortho;
    switch (dir) {
      case 'up': primary = -dy; ortho = Math.abs(dx); break;
      case 'down': primary = dy; ortho = Math.abs(dx); break;
      case 'left': primary = -dx; ortho = Math.abs(dy); break;
      case 'right': primary = dx; ortho = Math.abs(dy); break;
      default: return;
    }
    if (primary <= 1) return; // same spot or behind us
    // Staying in line matters more than raw distance (grid & list layouts).
    const score = primary + ortho * 2;
    if (score < bestScore) {
      bestScore = score;
      best = i;
    }
  });
  return best;
}
