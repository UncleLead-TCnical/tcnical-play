/**
 * /api/me/vpn: the caller's persistent WireGuard profile
 * (WG_PERSISTENT_PROFILES=true, docs/VPN_PROFILES.md).
 *
 *   GET  /me/vpn                  { enabled, profile }
 *   POST /me/vpn                  one-time setup (idempotent) -> { profile }
 *   GET  /me/vpn/config           { fileName, config, qrSvg, peerIp, allowedIps }
 *   GET  /me/vpn/config/download  the .conf file
 *   POST /me/vpn/reset            revoke + new keys (lost device) -> { profile }
 */
import { requireApproved } from '../auth/plugin.js';

export default async function vpnRoutes(app, { services }) {
  const { vpnProfiles } = services;
  const strict = { rateLimit: { max: 10, timeWindow: '1 minute' } };

  app.get('/me/vpn', { preHandler: requireApproved }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    return vpnProfiles.statusFor(request.user);
  });

  app.post('/me/vpn', { preHandler: requireApproved, config: strict }, async (request) => {
    const p = await vpnProfiles.setup(request.user);
    return { profile: vpnProfiles.toDto(p) };
  });

  app.get('/me/vpn/config', { preHandler: requireApproved }, async (request, reply) => {
    const cfg = await vpnProfiles.configFor(request.user);
    reply.header('cache-control', 'no-store');
    return { fileName: cfg.fileName, config: cfg.text, qrSvg: cfg.qrSvg, peerIp: cfg.peerIp, allowedIps: cfg.allowedIps };
  });

  app.get('/me/vpn/config/download', { preHandler: requireApproved }, async (request, reply) => {
    const cfg = await vpnProfiles.configFor(request.user);
    return reply
      .header('cache-control', 'no-store')
      .header('content-type', 'application/octet-stream')
      .header('content-disposition', `attachment; filename="${cfg.fileName}"`)
      .send(cfg.text);
  });

  app.post('/me/vpn/reset', { preHandler: requireApproved, config: strict }, async (request) => {
    const p = await vpnProfiles.reset(request.user);
    return { profile: vpnProfiles.toDto(p) };
  });
}
