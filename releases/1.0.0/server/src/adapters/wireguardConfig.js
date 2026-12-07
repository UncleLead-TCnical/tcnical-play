/**
 * Builds the per-session WireGuard client file (tcnical-session-<pc>.conf)
 * and its QR code. Split tunnel: AllowedIPs is ONLY the booked PC's /32, so
 * the family member's normal internet traffic never enters the tunnel.
 */
import QRCode from 'qrcode';

/**
 * @param {object} p
 * @param {string} p.privateKey client private key (base64)
 * @param {string} p.address    peer address, e.g. 10.10.50.105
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
    config.WG_CLIENT_DNS ? `DNS = ${config.WG_CLIENT_DNS}` : null,
    `MTU = ${config.WG_CLIENT_MTU}`,
    '',
    '[Peer]',
    `PublicKey = ${config.WG_SERVER_PUBLIC_KEY}`,
    presharedKey ? `PresharedKey = ${presharedKey}` : null,
    `AllowedIPs = ${pcIp}/32`,
    `Endpoint = ${config.derived.wgEndpoint}`,
    config.WG_PERSISTENT_KEEPALIVE > 0 ? `PersistentKeepalive = ${config.WG_PERSISTENT_KEEPALIVE}` : null,
  ];
  return `${lines.filter((l) => l !== null).join('\n')}\n`;
}

/** "tcnical-session-pc10.conf" */
export function configFileName(pcSlug) {
  return `tcnical-session-${pcSlug}.conf`;
}

/** QR code as an SVG string (WireGuard mobile apps scan this). */
export function configQrSvg(text) {
  return QRCode.toString(text, { type: 'svg', errorCorrectionLevel: 'M', margin: 1, color: { dark: '#090D16', light: '#FFFFFF' } });
}

/** QR code as a data: URL (PNG) for <img src>. */
export function configQrDataUrl(text) {
  return QRCode.toDataURL(text, { errorCorrectionLevel: 'M', margin: 1, width: 320 });
}
