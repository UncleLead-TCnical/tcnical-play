/**
 * Central configuration loader.
 *
 * Reads environment variables (from the process, from systemd's
 * EnvironmentFile, or from a local .env file in development), validates them
 * with zod and freezes the result. Nothing else in the codebase should read
 * process.env directly, except the plugin registry, which reads each plugin's
 * own PLUGIN_<ID>_* variables through that plugin's config schema.
 *
 * Placeholders such as YOUR_GOOGLE_CLIENT_ID are rejected in production so a
 * half-configured install fails loudly at start-up instead of at first login.
 */
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  cidrContains,
  ipInRange,
  ipToInt,
  isIPv4,
  parseCidr,
  rangeSize,
  rangesOverlap,
  rangeToCidrs,
} from './net.js';

const PLACEHOLDER_RE = /^YOUR_[A-Z0-9_]+$/;
const EMAIL_RE = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

const bool = (fallback) =>
  z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v === '') return fallback;
      if (typeof v === 'boolean') return v;
      const s = v.trim().toLowerCase();
      if (['1', 'true', 'yes', 'on'].includes(s)) return true;
      if (['0', 'false', 'no', 'off'].includes(s)) return false;
      ctx.addIssue({ code: 'custom', message: `Expected a boolean, got "${v}"` });
      return z.NEVER;
    });

const int = (fallback, min, max) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

const csv = z
  .string()
  .optional()
  .transform((v) =>
    (v ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );

/**
 * DNS servers for the client file, or [] for no DNS line.
 * Explicit WG_CLIENT_DNS wins ("none" = []); unset means the gateway in full
 * mode (split-horizon names such as play.tcnical.com resolve to their LAN
 * address, reachable through the tunnel) and nothing in split mode (the
 * gateway's answers would point at addresses outside AllowedIPs).
 */
function resolveClientDns(c) {
  const v = c.WG_CLIENT_DNS;
  if (v) return v.toLowerCase() === 'none' ? [] : v.split(',').map((s) => s.trim()).filter(Boolean);
  if (c.WG_CLIENT_ALLOWED_IPS?.length) return [];
  return c.WG_TUNNEL_MODE === 'full' ? [c.WG_GATEWAY] : [];
}

const ipv4 = z.string().refine(isIPv4, { message: 'Must be an IPv4 address' });

function isAllowedIpsCidr(entry) {
  const [ip, bits, extra] = entry.split('/');
  if (extra !== undefined || bits === undefined || !/^\d{1,3}$/.test(bits)) return false;
  if (isIPv4(ip)) return Number(bits) <= 32;
  return /^[0-9a-f:]+$/i.test(ip) && ip.includes(':') && Number(bits) <= 128;
}
const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() !== '' ? v.trim() : undefined));

export const configSchema = z.object({
  // ---- Runtime ----------------------------------------------------------
  NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
  APP_NAME: z.string().default('tcnical Play'),
  APP_URL: z.url().default('https://play.tcnical.com'),
  APP_TIMEZONE: z.string().default('UTC'),
  HOST: z.string().default('127.0.0.1'),
  PORT: int(3000, 1, 65535),
  TRUST_PROXY: z.string().default('loopback'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  WEB_DIST_DIR: z.string().default('../web/dist'),

  // ---- Secrets / crypto -------------------------------------------------
  SESSION_SECRET: z
    .string()
    .refine((v) => v.length >= 32 || PLACEHOLDER_RE.test(v), { message: 'SESSION_SECRET must be at least 32 characters' }),
  APP_ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32 || PLACEHOLDER_RE.test(v), {
      message: 'APP_ENCRYPTION_KEY must be 32 bytes encoded as base64 (openssl rand -base64 32)',
    }),
  SESSION_COOKIE_NAME: z.string().default('tcnical_sid'),
  SESSION_TTL_HOURS: int(168, 1, 24 * 90),
  COOKIE_SECURE: bool(true),

  // ---- Database ---------------------------------------------------------
  DATABASE_PATH: z.string().default('/var/lib/tcnical-play/tcnical-play.db'),
  DATABASE_BACKUP_DIR: z.string().default('/var/backups/tcnical-play'),

  // ---- Google OAuth & allowlist ----------------------------------------
  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
  GOOGLE_CALLBACK_URL: z.url().default('https://play.tcnical.com/auth/google/callback'),
  GOOGLE_ALLOWED_HD: optionalString,
  BOOTSTRAP_ADMIN_EMAILS: csv,
  ALLOWLIST_EMAILS: csv,
  AUTO_APPROVE_ALLOWLIST: bool(true),
  ALLOW_PENDING_SIGNUPS: bool(true),

  // ---- OPNsense API -----------------------------------------------------
  OPNSENSE_URL: z.string().min(1),
  OPNSENSE_API_KEY: z.string().min(1),
  OPNSENSE_API_SECRET: z.string().min(1),
  OPNSENSE_TLS_VERIFY: bool(true),
  OPNSENSE_CA_FILE: optionalString,
  OPNSENSE_TIMEOUT_MS: int(10000, 1000, 120000),
  OPNSENSE_WG_SERVER_UUID: z.string().min(1),
  OPNSENSE_PEER_ALIAS_PREFIX: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_]{0,15}$/, 'Alias prefix: letters, digits, underscore, max 16 chars')
    .default('tcn_pc_'),
  OPNSENSE_KILL_STATES_ON_REVOKE: bool(true),

  // ---- WireGuard / shared 10.10.50.0/24 ---------------------------------
  WG_ENDPOINT_HOST: z.string().min(1),
  WG_LISTEN_PORT: int(51821, 1, 65535),
  WG_SERVER_PUBLIC_KEY: z.string().min(1),
  WG_SUBNET: z.string().default('10.10.50.0/24'),
  WG_GATEWAY: ipv4.default('10.10.50.1'),
  WG_TUNNEL_ADDRESS: ipv4.default('10.10.50.254'),
  WG_PEER_POOL_START: ipv4.default('10.10.50.100'),
  WG_PEER_POOL_END: ipv4.default('10.10.50.250'),
  // DNS pushed to session clients. Unset: WG_GATEWAY in full mode (the client's
  // own resolver would answer play.tcnical.com with the WAN address, which a
  // full tunnel cannot reach without NAT reflection), none in split mode.
  // "none" turns it off; otherwise a comma-separated list of IPv4 addresses.
  WG_CLIENT_DNS: optionalString,
  // full = AllowedIPs 0.0.0.0/0, ::/0; split = gateway + booked PC only.
  WG_TUNNEL_MODE: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() ? v.trim().toLowerCase() : 'full'))
    .pipe(z.enum(['full', 'split'])),
  // Optional explicit AllowedIPs list (comma separated CIDRs); overrides WG_TUNNEL_MODE.
  WG_CLIENT_ALLOWED_IPS: csv.refine((list) => list.every(isAllowedIpsCidr), {
    message: 'Each entry must be an IPv4 or IPv6 CIDR, e.g. 10.10.50.10/32 or ::/0',
  }),
  WG_CLIENT_MTU: int(1420, 1280, 1500),
  WG_PERSISTENT_KEEPALIVE: int(25, 0, 3600),
  WG_USE_PRESHARED_KEY: bool(true),
  // Persistent per-user profiles (docs/VPN_PROFILES.md): the .conf is imported once and
  // only revoked server-side; sessions just open/close the PC's firewall alias.
  WG_PERSISTENT_PROFILES: bool(false),
  // Co-op / shared sessions (docs/COOP.md): owners let other users join a running session.
  COOP_ENABLED: bool(false),
  // Guests per session on top of the owner (also capped by Sunshine's Maximum Connected Clients - 1).
  COOP_MAX_PARTICIPANTS: int(1, 1, 4),
  // AllowedIPs of persistent profiles. Empty = WG_SUBNET. Never 0.0.0.0/0 or ::/0, so a
  // tunnel left on (or revoked) never captures the device's internet.
  WG_PROFILE_ALLOWED_IPS: csv.refine((list) => list.every(isAllowedIpsCidr), {
    message: 'Each entry must be an IPv4 or IPv6 CIDR, e.g. 10.10.50.0/24',
  }),
  PC_IP_RANGE_START: ipv4.default('10.10.50.10'),
  PC_IP_RANGE_END: ipv4.default('10.10.50.99'),

  // ---- Windows host agent -----------------------------------------------
  BACKEND_SERVER_IP: ipv4,
  AGENT_DEFAULT_PORT: int(47800, 1, 65535),
  AGENT_SHARED_SECRET: z.string().min(1),
  AGENT_TIMEOUT_MS: int(8000, 1000, 120000),
  AGENT_CLOCK_SKEW_SECONDS: int(60, 5, 600),
  AGENT_HEARTBEAT_INTERVAL_SECONDS: int(20, 5, 600),
  AGENT_OFFLINE_AFTER_SECONDS: int(90, 15, 3600),

  // ---- Sunshine -----------------------------------------------------------
  SUNSHINE_DEFAULT_PORT: int(47990, 1, 65535),
  SUNSHINE_DEFAULT_USERNAME: z.string().min(1),
  SUNSHINE_DEFAULT_PASSWORD: z.string().min(1),
  SUNSHINE_TLS_VERIFY: bool(false),
  SUNSHINE_REVOKE_VIA: z.enum(['agent', 'direct', 'agent-then-direct']).default('agent-then-direct'),
  SUNSHINE_UNPAIR_MODE: z.enum(['session-client', 'all']).default('session-client'),
  SUNSHINE_CLIENT_NAME_PREFIX: z.string().default('tcnical-'),

  // ---- Booking / session engine -----------------------------------------
  BOOKING_SLOT_MINUTES: int(30, 5, 240),
  BOOKING_MIN_MINUTES: int(30, 5, 1440),
  BOOKING_MAX_MINUTES: int(240, 15, 1440),
  BOOKING_MAX_ADVANCE_DAYS: int(14, 0, 365),
  BOOKING_NO_SHOW_GRACE_MINUTES: int(15, 0, 240),
  BOOKING_MAX_ACTIVE_PER_USER: int(3, 1, 50),
  SESSION_WARNING_MINUTES: csv.transform((list) =>
    (list.length ? list : ['10', '5', '1'])
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0)
      .sort((a, b) => b - a),
  ),
  SESSION_SWEEP_INTERVAL_SECONDS: int(15, 5, 300),
  SESSION_PROVISION_TIMEOUT_SECONDS: int(120, 10, 900),
  REVOCATION_RETRY_INTERVAL_SECONDS: int(60, 10, 3600),
  REVOCATION_MAX_ATTEMPTS: int(20, 1, 1000),
  ORPHAN_PEER_SCAN_INTERVAL_SECONDS: int(300, 30, 86400),

  // ---- Tablet & handheld mode (docs/TABLET_HANDHELD.md) -------------------
  // auto: touch/controller UI when the device or the user's preference asks
  // for it; off: always the standard desktop UI and no host-side helpers.
  TABLET_HANDHELD_MODE: z
    .string()
    .optional()
    .transform((v) => (v && v.trim() ? v.trim().toLowerCase() : 'auto'))
    .pipe(z.enum(['auto', 'off'])),
  // Ask the host agent to turn on touch-keyboard helpers for the player's
  // Windows account when a session starts from a tablet. Opt-in.
  HOST_TOUCH_HELPERS: bool(false),
  /** Stream a virtual HDR display with the player's own screen modes (agent 1.5+, docs/VIRTUAL_DISPLAY.md). */
  VIRTUAL_DISPLAY: bool(false),

  // ---- Security -----------------------------------------------------------
  RATE_LIMIT_MAX: int(300, 10, 100000),
  RATE_LIMIT_WINDOW_SECONDS: int(60, 1, 3600),
  AUDIT_RETENTION_DAYS: int(365, 7, 3650),

  // ---- Plugins ------------------------------------------------------------
  PLUGINS_ENABLED: csv,
  PLUGIN_HOOK_TIMEOUT_MS: int(15000, 100, 300000),
});

/**
 * Cross-field checks that zod's per-field rules cannot express.
 * Returns a list of human-readable problems (empty when valid).
 * @param {z.infer<typeof configSchema>} c
 */
export function validateNetworkLayout(c) {
  const problems = [];
  let subnet;
  try {
    subnet = parseCidr(c.WG_SUBNET);
  } catch (err) {
    return [err.message];
  }
  if (subnet.ip !== subnet.networkIp) {
    problems.push(`WG_SUBNET ${c.WG_SUBNET} is not a network address (did you mean ${subnet.networkIp}/${subnet.bits}?)`);
  }

  const inSubnet = {
    WG_GATEWAY: c.WG_GATEWAY,
    WG_TUNNEL_ADDRESS: c.WG_TUNNEL_ADDRESS,
    WG_PEER_POOL_START: c.WG_PEER_POOL_START,
    WG_PEER_POOL_END: c.WG_PEER_POOL_END,
    PC_IP_RANGE_START: c.PC_IP_RANGE_START,
    PC_IP_RANGE_END: c.PC_IP_RANGE_END,
  };
  for (const [key, ip] of Object.entries(inSubnet)) {
    if (!cidrContains(c.WG_SUBNET, ip)) problems.push(`${key} ${ip} is outside WG_SUBNET ${c.WG_SUBNET}`);
    const n = ipToInt(ip);
    if (n === subnet.network || n === subnet.broadcast) {
      problems.push(`${key} ${ip} is the network or broadcast address of ${c.WG_SUBNET}`);
    }
  }
  if (problems.length) return problems;

  if (ipToInt(c.WG_PEER_POOL_START) > ipToInt(c.WG_PEER_POOL_END)) {
    problems.push('WG_PEER_POOL_START must not be after WG_PEER_POOL_END');
  }
  if (ipToInt(c.PC_IP_RANGE_START) > ipToInt(c.PC_IP_RANGE_END)) {
    problems.push('PC_IP_RANGE_START must not be after PC_IP_RANGE_END');
  }
  if (problems.length) return problems;

  if (rangesOverlap(c.WG_PEER_POOL_START, c.WG_PEER_POOL_END, c.PC_IP_RANGE_START, c.PC_IP_RANGE_END)) {
    problems.push('The WireGuard peer pool overlaps the gaming PC range');
  }
  for (const key of ['WG_GATEWAY', 'WG_TUNNEL_ADDRESS']) {
    if (ipInRange(c[key], c.WG_PEER_POOL_START, c.WG_PEER_POOL_END)) {
      problems.push(`${key} ${c[key]} must not be inside the WireGuard peer pool`);
    }
    if (ipInRange(c[key], c.PC_IP_RANGE_START, c.PC_IP_RANGE_END)) {
      problems.push(`${key} ${c[key]} must not be inside the gaming PC range`);
    }
  }
  if (c.WG_GATEWAY === c.WG_TUNNEL_ADDRESS) {
    problems.push('WG_TUNNEL_ADDRESS must differ from WG_GATEWAY (OPNsense cannot hold the same address on two interfaces)');
  }
  if (c.COOP_ENABLED && !c.WG_PERSISTENT_PROFILES) {
    problems.push('COOP_ENABLED=true needs WG_PERSISTENT_PROFILES=true (co-op guests connect with their own persistent VPN profile)');
  }
  for (const cidr of c.WG_PROFILE_ALLOWED_IPS ?? []) {
    if (/^(0\.0\.0\.0|::)\/0$/.test(cidr.trim())) {
      problems.push(`WG_PROFILE_ALLOWED_IPS must not contain ${cidr}: a persistent tunnel left on would capture all internet traffic`);
    }
  }
  if (cidrContains(c.WG_SUBNET, c.BACKEND_SERVER_IP)) {
    problems.push(
      `BACKEND_SERVER_IP ${c.BACKEND_SERVER_IP} is inside ${c.WG_SUBNET}; run the portal on a separate server/management network`,
    );
  }
  return problems;
}

/** Keys that must hold real values (not YOUR_* placeholders) in production. */
export const SECRET_KEYS = [
  'APP_TIMEZONE',
  'SESSION_SECRET',
  'APP_ENCRYPTION_KEY',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'OPNSENSE_URL',
  'OPNSENSE_API_KEY',
  'OPNSENSE_API_SECRET',
  'OPNSENSE_WG_SERVER_UUID',
  'WG_ENDPOINT_HOST',
  'WG_SERVER_PUBLIC_KEY',
  'AGENT_SHARED_SECRET',
  'SUNSHINE_DEFAULT_USERNAME',
  'SUNSHINE_DEFAULT_PASSWORD',
];

/** @param {string} value */
export function isPlaceholder(value) {
  if (typeof value !== 'string') return false;
  return PLACEHOLDER_RE.test(value) || /YOUR_[A-Z0-9_]+/.test(value);
}

/**
 * Load a .env file into process.env without overriding existing variables.
 * Uses Node's built-in loader (Node >= 20.12 / 21.7).
 */
function loadDotEnv(file) {
  if (!file || !fs.existsSync(file)) return false;
  process.loadEnvFile(file);
  return true;
}

export class ConfigError extends Error {
  constructor(problems) {
    super(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

/**
 * Parse and validate configuration.
 * @param {object} [options]
 * @param {Record<string, string | undefined>} [options.env] defaults to process.env
 * @param {string} [options.envFile] optional .env path (development only)
 * @param {boolean} [options.allowPlaceholders] skip the placeholder check (tests, CI)
 */
export function loadConfig({ env, envFile, allowPlaceholders } = {}) {
  if (!env) {
    loadDotEnv(envFile ?? process.env.TCNICAL_ENV_FILE ?? path.resolve(process.cwd(), '.env'));
  }
  const source = env ?? process.env;
  const parsed = configSchema.safeParse(source);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`));
  }
  const c = parsed.data;
  const problems = validateNetworkLayout(c);

  if (c.BOOKING_MIN_MINUTES > c.BOOKING_MAX_MINUTES) {
    problems.push('BOOKING_MIN_MINUTES must not exceed BOOKING_MAX_MINUTES');
  }
  if (c.AGENT_OFFLINE_AFTER_SECONDS <= c.AGENT_HEARTBEAT_INTERVAL_SECONDS) {
    problems.push('AGENT_OFFLINE_AFTER_SECONDS must be greater than AGENT_HEARTBEAT_INTERVAL_SECONDS');
  }
  if (!isPlaceholder(c.APP_TIMEZONE)) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: c.APP_TIMEZONE });
    } catch {
      problems.push(`APP_TIMEZONE "${c.APP_TIMEZONE}" is not a valid IANA time zone (e.g. Europe/Berlin)`);
    }
  }
  const callback = new URL(c.GOOGLE_CALLBACK_URL);
  if (callback.origin !== new URL(c.APP_URL).origin) {
    problems.push(`GOOGLE_CALLBACK_URL origin ${callback.origin} must match APP_URL ${c.APP_URL}`);
  }
  // Sign-up gate: every entry must be a full address. Matching is exact, so a
  // wildcard or bare domain would never match anyone; reject it rather than let
  // an operator believe it restricts (or opens) sign-ups.
  for (const key of ['BOOTSTRAP_ADMIN_EMAILS', 'ALLOWLIST_EMAILS']) {
    const bad = c[key].filter((e) => !isPlaceholder(e) && !EMAIL_RE.test(e));
    if (bad.length) problems.push(`${key} has ${bad.length} invalid entr${bad.length === 1 ? 'y' : 'ies'}: use full e-mail addresses (wildcards and bare domains are not supported)`);
  }
  const placeholdersAllowed = allowPlaceholders ?? c.NODE_ENV !== 'production';
  if (!placeholdersAllowed) {
    for (const key of SECRET_KEYS) {
      if (isPlaceholder(c[key])) problems.push(`${key} still contains a placeholder value`);
    }
    if (!c.BOOTSTRAP_ADMIN_EMAILS.length) problems.push('BOOTSTRAP_ADMIN_EMAILS must list at least one admin');
    if (c.BOOTSTRAP_ADMIN_EMAILS.some(isPlaceholder)) problems.push('BOOTSTRAP_ADMIN_EMAILS still contains a placeholder value');
    if (isPlaceholder(c.OPNSENSE_CA_FILE ?? '')) problems.push('OPNSENSE_CA_FILE still contains a placeholder value');
    for (const [key, value] of Object.entries(source)) {
      if (key.startsWith('PLUGIN_') && isPlaceholder(value)) problems.push(`${key} still contains a placeholder value`);
    }
    if (!c.COOKIE_SECURE) problems.push('COOKIE_SECURE must be true in production');
    if (new URL(c.APP_URL).protocol !== 'https:') problems.push('APP_URL must use https in production');
  }
  if (c.WG_CLIENT_DNS && c.WG_CLIENT_DNS.toLowerCase() !== 'none') {
    const bad = c.WG_CLIENT_DNS.split(',').map((s) => s.trim()).filter((s) => !isIPv4(s));
    if (bad.length) problems.push('WG_CLIENT_DNS must be "none" or a comma-separated list of IPv4 addresses');
  }
  if (problems.length) throw new ConfigError(problems);

  const derived = {
    peerPoolSize: rangeSize(c.WG_PEER_POOL_START, c.WG_PEER_POOL_END),
    peerPoolCidrs: rangeToCidrs(c.WG_PEER_POOL_START, c.WG_PEER_POOL_END),
    pcRangeSize: rangeSize(c.PC_IP_RANGE_START, c.PC_IP_RANGE_END),
    subnetBroadcast: parseCidr(c.WG_SUBNET).broadcastIp,
    wgEndpoint: `${c.WG_ENDPOINT_HOST}:${c.WG_LISTEN_PORT}`,
    wgClientDns: resolveClientDns(c),
    wgProfileAllowedIps: c.WG_PROFILE_ALLOWED_IPS?.length ? [...c.WG_PROFILE_ALLOWED_IPS] : [c.WG_SUBNET],
    // Per-session files route everything through the tunnel (WG_TUNNEL_MODE=full or an explicit /0).
    wgSessionFullTunnel: c.WG_CLIENT_ALLOWED_IPS?.length
      ? c.WG_CLIENT_ALLOWED_IPS.some((x) => /^(0\.0\.0\.0|::)\/0$/.test(x.trim()))
      : c.WG_TUNNEL_MODE === 'full',
    adminEmails: c.BOOTSTRAP_ADMIN_EMAILS.map((e) => e.toLowerCase()),
    allowlistEmails: c.ALLOWLIST_EMAILS.map((e) => e.toLowerCase()),
    isProduction: c.NODE_ENV === 'production',
  };
  return Object.freeze({ ...c, derived: Object.freeze(derived) });
}

/** Redacted copy for logs and the admin "diagnostics" view. */
export function redactConfig(config) {
  const out = {};
  for (const [key, value] of Object.entries(config)) {
    if (key === 'derived') {
      out[key] = value;
    } else if (SECRET_KEYS.includes(key) && !['APP_TIMEZONE', 'OPNSENSE_URL', 'WG_ENDPOINT_HOST', 'OPNSENSE_WG_SERVER_UUID', 'WG_SERVER_PUBLIC_KEY'].includes(key)) {
      out[key] = value ? '********' : value;
    } else {
      out[key] = value;
    }
  }
  return out;
}
