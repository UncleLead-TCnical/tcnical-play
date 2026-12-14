/**
 * What controller actions do in the portal DOM. Focus moves stay inside the
 * topmost open dialog or menu; B/Circle sends Escape, which every Modal and
 * menu already handles. App-level actions (open session, quick bar, pages)
 * come in as handlers so this file stays free of React.
 */
import { pickNext } from './spatial.js';

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

const TEXT_INPUT = 'input:not([type]), input[type="text"], input[type="search"], input[type="email"], input[type="number"], input[type="tel"], input[type="url"], textarea';

/** Topmost open dialog or menu, else the whole document. */
export function focusScope(doc) {
  const layers = doc.querySelectorAll('[role="dialog"], [role="menu"]');
  return layers.length ? layers[layers.length - 1] : doc.body;
}

function visible(el) {
  if (el.closest('[inert], [aria-hidden="true"]')) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

export function focusables(scope) {
  return Array.from(scope.querySelectorAll(FOCUSABLE)).filter(visible);
}

function isTextField(el) {
  return Boolean(el?.matches?.(TEXT_INPUT));
}

function focusEl(el) {
  el.focus({ preventScroll: true });
  el.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
}

/** Move focus one step; returns the newly focused element or null. */
export function moveFocus(doc, dir) {
  const scope = focusScope(doc);
  const active = doc.activeElement;
  // Inside a text field left/right move the caret, not the focus.
  if (isTextField(active) && (dir === 'left' || dir === 'right')) return null;
  const items = focusables(scope);
  const from = active && active !== doc.body && scope.contains(active) ? active.getBoundingClientRect() : null;
  const candidates = items.filter((el) => el !== active);
  const i = pickNext(from, candidates.map((el) => el.getBoundingClientRect()), dir);
  if (i < 0) return null;
  focusEl(candidates[i]);
  return candidates[i];
}

/** Focus the first text field so tablets show their on-screen keyboard. */
export function focusTextField(doc) {
  const field = focusables(focusScope(doc)).find(isTextField);
  if (!field) return null;
  focusEl(field);
  return field;
}

/** Cycle the main navigation links (LB / RB). */
export function cycleNav(doc, step) {
  // Small touch screens hide the top links: the bottom bar has the same pages.
  const inNav = (name) => Array.from(doc.querySelectorAll(`nav[aria-label="${name}"] a[href]`)).filter(visible);
  const main = inNav('Main');
  const links = main.length ? main : inNav('Quick actions');
  if (!links.length) return null;
  const cur = links.findIndex((a) => a.getAttribute('aria-current') === 'page');
  const next = links[(cur + step + links.length) % links.length];
  next.click();
  focusEl(next);
  return next;
}

/**
 * @param {Window} win
 * @param {{ openSession?: () => boolean, focusQuickBar?: () => boolean }} handlers
 * @returns {(action: string) => void}
 */
export function createDomActions(win, handlers = {}) {
  const doc = win.document;
  return (action) => {
    switch (action) {
      case 'up':
      case 'down':
      case 'left':
      case 'right':
        moveFocus(doc, action);
        break;
      case 'confirm': {
        const el = doc.activeElement;
        if (!el || el === doc.body) moveFocus(doc, 'down');
        else if (isTextField(el) || el.tagName === 'SELECT') focusEl(el);
        else el.click();
        break;
      }
      case 'back':
        (doc.activeElement ?? doc).dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        break;
      case 'prevTab':
        cycleNav(doc, -1);
        break;
      case 'nextTab':
        cycleNav(doc, 1);
        break;
      case 'keyboard':
        focusTextField(doc);
        break;
      case 'session':
        handlers.openSession?.();
        break;
      case 'menu':
        handlers.focusQuickBar?.();
        break;
      default:
        break;
    }
  };
}
