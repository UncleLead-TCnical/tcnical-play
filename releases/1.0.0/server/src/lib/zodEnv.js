/**
 * zod helpers for string-valued environment settings (used by plugin
 * configSchemas, which receive raw PLUGIN_<ID>_* strings).
 */
import { z } from 'zod';

/** "true"/"false"/"1"/"0"/"yes"/"no"/"on"/"off" -> boolean, empty -> fallback */
export const envBool = (fallback) =>
  z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v === '') return fallback;
      if (typeof v === 'boolean') return v;
      const s = v.trim().toLowerCase();
      if (['1', 'true', 'yes', 'on'].includes(s)) return true;
      if (['0', 'false', 'no', 'off'].includes(s)) return false;
      ctx.addIssue({ code: 'custom', message: `Expected true/false, got "${v}"` });
      return z.NEVER;
    });

/** integer with bounds; empty -> fallback */
export const envInt = (fallback, min, max) =>
  z
    .union([z.number(), z.string()])
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v === '') return fallback;
      const n = Number(v);
      if (!Number.isInteger(n) || n < min || n > max) {
        ctx.addIssue({ code: 'custom', message: `Expected a whole number between ${min} and ${max}, got "${v}"` });
        return z.NEVER;
      }
      return n;
    });

/** integer or empty -> null (null = unlimited) */
export const envOptionalInt = (fallback, min, max) =>
  z
    .union([z.number(), z.string(), z.null()])
    .optional()
    .transform((v, ctx) => {
      if (v === undefined) return fallback;
      if (v === null || v === '') return null;
      const n = Number(v);
      if (!Number.isInteger(n) || n < min || n > max) {
        ctx.addIssue({ code: 'custom', message: `Expected empty or a whole number between ${min} and ${max}, got "${v}"` });
        return z.NEVER;
      }
      return n;
    });

/** "15,5,1" -> [15, 5, 1] (sorted descending, positive integers) */
export const envMinutesList = (fallback) =>
  z
    .string()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v.trim() === '') return fallback;
      const list = v.split(',').map((s) => Number(s.trim()));
      if (list.some((n) => !Number.isInteger(n) || n <= 0 || n > 1440)) {
        ctx.addIssue({ code: 'custom', message: `Expected comma-separated minutes, got "${v}"` });
        return z.NEVER;
      }
      return [...new Set(list)].sort((a, b) => b - a);
    });
