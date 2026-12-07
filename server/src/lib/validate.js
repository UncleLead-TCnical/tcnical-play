/**
 * Request validation with zod. parse() throws a 400 AppError listing every
 * problem, so route handlers stay declarative.
 */
import { z } from 'zod';
import { badRequest } from './errors.js';

export function parse(schema, value) {
  const r = schema.safeParse(value ?? {});
  if (!r.success) {
    throw badRequest(
      'VALIDATION',
      r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
      { issues: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
    );
  }
  return r.data;
}

export const id = z.coerce.number().int().positive();
export const epochMs = z.coerce.number().int().min(0).max(8_640_000_000_000_000);
export { z };
