/**
 * Outbound HTTP client used by the OPNsense, Sunshine and agent adapters.
 *
 * Uses undici directly so each upstream gets its own TLS policy:
 *   - OPNsense: verified against OPNSENSE_CA_FILE (or system CAs)
 *   - Sunshine: self-signed; optionally pinned by SHA-256 fingerprint
 *   - Agent:    plain HTTP on the isolated VLAN, authenticated with HMAC
 * TLS 1.2 is the minimum everywhere.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import tls from 'node:tls';
import { Agent, fetch } from 'undici';
import { UpstreamError } from './errors.js';

/**
 * @param {object} [opts]
 * @param {boolean} [opts.verify] verify the certificate chain (default true)
 * @param {string} [opts.caFile] extra CA bundle (PEM)
 * @param {string} [opts.pinSha256] expected leaf certificate SHA-256 (hex, colons optional); enforced even when verify=false
 */
export function createDispatcher({ verify = true, caFile, pinSha256 } = {}) {
  const connect = { minVersion: 'TLSv1.2', rejectUnauthorized: verify };
  if (caFile) connect.ca = [...tls.rootCertificates, fs.readFileSync(caFile, 'utf8')];
  if (pinSha256) {
    const expected = pinSha256.replace(/:/g, '').toLowerCase();
    connect.checkServerIdentity = (host, cert) => {
      const actual = crypto.createHash('sha256').update(cert.raw).digest('hex');
      if (actual !== expected) return new Error(`certificate fingerprint mismatch for ${host}`);
      return verify ? tls.checkServerIdentity(host, cert) : undefined;
    };
  }
  return new Agent({ connect, keepAliveTimeout: 10_000, connections: 8 });
}

/**
 * JSON request with timeout. Returns { status, data, text }.
 * Throws UpstreamError on network failure, timeout, or (unless allowStatus) non-2xx.
 * @param {string} service label used in errors and logs
 * @param {object} opts
 */
export async function requestJson(service, { url, method = 'GET', headers = {}, body, timeoutMs = 10_000, dispatcher, allowStatus = [] }) {
  const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: {
        accept: 'application/json',
        ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: payload,
      dispatcher,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const reason = err?.name === 'TimeoutError' ? `timed out after ${timeoutMs} ms` : err?.cause?.message ?? err?.message;
    throw new UpstreamError(service, `${method} ${new URL(url).pathname} failed: ${reason}`, { cause: err });
  }
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok && !allowStatus.includes(res.status)) {
    throw new UpstreamError(service, `${method} ${new URL(url).pathname} returned HTTP ${res.status}`, {
      status: res.status,
      body: data ?? text.slice(0, 300),
    });
  }
  return { status: res.status, data, text };
}

export function basicAuth(user, pass) {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}
