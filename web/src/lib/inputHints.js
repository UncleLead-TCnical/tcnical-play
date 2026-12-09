/**
 * Attribute presets for text fields, so on-screen keyboards on tablets and
 * phones show the right layout and do not "help" in the wrong places:
 *
 *   inputMode      which keyboard: numeric pad, e-mail (@ key), decimal (dot)
 *   autoCapitalize no capital first letter for codes, slugs, addresses
 *   autoCorrect    (Safari) no autocorrect on codes and names
 *   spellCheck     no red underlines on codes
 *   enterKeyHint   label of the keyboard's Enter key: done / go / search / next
 *
 * Spread one into an <input>: <input {...HINTS.code} enterKeyHint="next" />.
 * They change nothing for a physical keyboard.
 */
const plain = { autoCapitalize: 'none', autoCorrect: 'off', spellCheck: false };

export const HINTS = Object.freeze({
  /** Free text a person writes: notes, reasons. */
  text: Object.freeze({ autoCapitalize: 'sentences', spellCheck: true }),
  /** A person's name. */
  name: Object.freeze({ autoCapitalize: 'words', autoCorrect: 'off', spellCheck: false }),
  /** Identifiers: slugs, usernames, filters, hashes. */
  code: Object.freeze({ ...plain }),
  email: Object.freeze({ ...plain, type: 'email', inputMode: 'email', autoComplete: 'email' }),
  /** Whole numbers: minutes, ports. Keeps type="number" semantics, shows the number pad. */
  number: Object.freeze({ inputMode: 'numeric' }),
  /** IPv4 addresses: digits and dots. */
  ipv4: Object.freeze({ ...plain, inputMode: 'decimal' }),
  /** One-time 4-digit codes such as the Moonlight PIN. */
  pin: Object.freeze({ ...plain, inputMode: 'numeric', autoComplete: 'one-time-code', pattern: '\\d{4}', maxLength: 4 }),
});
