/**
 * Vitest setup: DOM clean-up between tests and small browser stubs jsdom lacks.
 */
import { afterEach, vi } from 'vitest';
import { cleanup } from '@testing-library/react';

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

if (!window.scrollTo || window.scrollTo.toString().includes('not implemented')) {
  window.scrollTo = () => {};
}
Element.prototype.scrollTo ??= () => {};
Element.prototype.setPointerCapture ??= () => {};

if (!navigator.clipboard) {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async () => {}) }, configurable: true });
}
