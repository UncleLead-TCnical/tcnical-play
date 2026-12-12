/**
 * Builds the per-session WireGuard client file and its QR code.
 *
 * File/tunnel name: short and space-free, "<username><sessionId>.conf"
 * (e.g. "unclelead12.conf"), at most 15 characters before ".conf" so it is a
 * valid interface name for every WireGuard client (Linux IFNAMSIZ is 16).
 *
 * AllowedIPs (WG_TUNNEL_MODE):
 *   full  -> 0.0.0.0/0, ::/0                 (all client traffic via the tunnel;
 *                                             OPNsense must allow wg_play -> internet)
 *   split -> <WG_GATEWAY>/32, <booked PC>/32 (only the PC and gateway)
 * WG_CLIENT_ALLOWED_IPS, when set, overrides both.
 *
 * DNS (config.derived.wgClientDns): WG_GATEWAY in full mode unless
 * WG_CLIENT_DNS says otherwise, so split-horizon names (play.tcnical.com)
 * resolve to their LAN address instead of the WAN address.
 */
import QRCode from 'qrcode';

export const TUNNEL_NAME_MAX = 15;

const clean = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * "<username><sessionId>", trimmed to 15 chars. The username is shortened
 * first so the session id (which keeps names unique) always survives.
 */
export function buildTunnelName({ username, sessionId, pcSlug } = {}) {
  const sid = clean(sessionId).slice(0, TUNNEL_NAME_MAX - 1);
  const user = clean(username) || clean(pcSlug) || 'tcnical';
  const stem = /^[a-z]/.test(user) ? user : `t${user}`;
  return `${stem.slice(0, TUNNEL_NAME_MAX - sid.length)}${sid}`;
}

/** e.g. "unclelead12.conf" */
export function configFileName(opts) {
  return `${buildTunnelName(opts)}.conf`;
}

/** AllowedIPs line value for a session on the PC at pcIp. */
export function clientAllowedIps(config, pcIp) {
  if (config.WG_CLIENT_ALLOWED_IPS?.length) return config.WG_CLIENT_ALLOWED_IPS.join(', ');
  if (config.WG_TUNNEL_MODE === 'split') return `${config.WG_GATEWAY}/32, ${pcIp}/32`;
  return '0.0.0.0/0, ::/0';
}

/**
 * @param {object} p
 * @param {string} p.privateKey client private key (base64)
 * @param {string} p.address    peer address, e.g. 10.10.50.129
 * @param {string} p.pcIp       booked PC, e.g. 10.10.50.10
 * @param {string} [p.presharedKey]
 * @param {object} p.config     loadConfig() result
 * @param {object} [p.meta]     comment fields (pc name, user, session end)
 */
export function buildClientConfig({ privateKey, address, pcIp, presharedKey, config, meta = {} }) {
  const lines = [
    `# tcnical Play session ${meta.sessionId ?? ''} - ${meta.pcName ?? pcIp}`.trimEnd(),
    meta.endsAt ? `# Valid until ${new Date(meta.endsAt).toISOString()} (access is revoked automatically)` : null,
    '[Interface]',
    `PrivateKey = ${privateKey}`,
    `Address = ${address}/32`,
    config.derived.wgClientDns?.length ? `DNS = ${config.derived.wgClientDns.join(', ')}` : null,
    `MTU = ${config.WG_CLIENT_MTU}`,
    '',
    '[Peer]',
    `PublicKey = ${config.WG_SERVER_PUBLIC_KEY}`,
    presharedKey ? `PresharedKey = ${presharedKey}` : null,
    `AllowedIPs = ${clientAllowedIps(config, pcIp)}`,
    `Endpoint = ${config.derived.wgEndpoint}`,
    config.WG_PERSISTENT_KEEPALIVE > 0 ? `PersistentKeepalive = ${config.WG_PERSISTENT_KEEPALIVE}` : null,
  ];
  return `${lines.filter((l) => l !== null).join('\n')}\n`;
}

/** Persistent profile file name: "<username>vpn.conf" (e.g. "uncleleadvpn.conf"). */
export function profileFileName(username) {
  return `${buildTunnelName({ username, sessionId: 'vpn' })}.conf`;
}

/**
 * Persistent profile (WG_PERSISTENT_PROFILES=true): imported once, valid until
 * revoked server-side. Split tunnel only (config.derived.wgProfileAllowedIps)
 * and no DNS line, so leaving it switched on never affects normal internet;
 * between sessions it reaches nothing (the PC aliases are empty).
 */
export function buildProfileConfig({ privateKey, address, presharedKey, config, meta = {} }) {
  const lines = [
    `# tcnical Play VPN profile${meta.displayName ? ` for ${meta.displayName}` : ''}`,
    '# Import once. It stays valid until revoked on the website and only covers the',
    '# gaming PCs, so your normal internet keeps working with the tunnel on or off.',
    '[Interface]',
    `PrivateKey = ${privateKey}`,
    `Address = ${address}/32`,
    `MTU = ${config.WG_CLIENT_MTU}`,
    '',
    '[Peer]',
    `PublicKey = ${config.WG_SERVER_PUBLIC_KEY}`,
    presharedKey ? `PresharedKey = ${presharedKey}` : null,
    `AllowedIPs = ${config.derived.wgProfileAllowedIps.join(', ')}`,
    `Endpoint = ${config.derived.wgEndpoint}`,
    config.WG_PERSISTENT_KEEPALIVE > 0 ? `PersistentKeepalive = ${config.WG_PERSISTENT_KEEPALIVE}` : null,
  ];
  return `${lines.filter((l) => l !== null).join('\n')}\n`;
}

/** QR code as an SVG string (WireGuard mobile apps scan this). */
export function configQrSvg(text) {
  return QRCode.toString(text, { type: 'svg', errorCorrectionLevel: 'M', margin: 1, color: { dark: '#090D16', light: '#FFFFFF' } });
}

/** QR code as a data: URL (PNG) for <img src>. */
export function configQrDataUrl(text) {
  return QRCode.toDataURL(text, { errorCorrectionLevel: 'M', margin: 1, width: 320 });
}
