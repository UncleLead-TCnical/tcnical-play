/**
 * IPv4 helpers for the shared 10.10.50.0/24 design.
 *
 * The gaming VLAN and the WireGuard peer pool live in the same /24:
 *   10.10.50.1          OPNsense gateway (VLAN 50 interface)
 *   10.10.50.10 - .99   static gaming PCs
 *   10.10.50.100 - .250 WireGuard peers, one /32 per active session
 *   10.10.50.254        WireGuard tunnel address on OPNsense (/32, never a peer)
 *
 * Everything here is dependency-free so config validation, the database
 * layer, the OPNsense adapter and the tests can all share one implementation.
 */

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const MAC_RE = /^([0-9A-Fa-f]{2})([:-]?)([0-9A-Fa-f]{2})(\2[0-9A-Fa-f]{2}){4}$/;

/** @param {string} ip */
export function isIPv4(ip) {
  return typeof ip === 'string' && IPV4_RE.test(ip);
}

/** @param {string} ip @returns {number} unsigned 32-bit integer */
export function ipToInt(ip) {
  if (!isIPv4(ip)) throw new TypeError(`Invalid IPv4 address: ${ip}`);
  return ip.split('.').reduce((acc, octet) => ((acc << 8) + Number(octet)) >>> 0, 0) >>> 0;
}

/** @param {number} n @returns {string} */
export function intToIp(n) {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new TypeError(`Invalid IPv4 integer: ${n}`);
  return [24, 16, 8, 0].map((shift) => (n >>> shift) & 0xff).join('.');
}

/**
 * Parse "10.10.50.0/24" into its numeric parts.
 * @param {string} cidr
 */
export function parseCidr(cidr) {
  const [ip, bitsRaw] = String(cidr).split('/');
  const bits = Number(bitsRaw);
  if (!isIPv4(ip) || !Number.isInteger(bits) || bits < 0 || bits > 32) {
    throw new TypeError(`Invalid CIDR: ${cidr}`);
  }
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  const network = (ipToInt(ip) & mask) >>> 0;
  const broadcast = (network | (~mask >>> 0)) >>> 0;
  return { ip, bits, mask, network, broadcast, networkIp: intToIp(network), broadcastIp: intToIp(broadcast) };
}

/** @param {string} ip @param {string} cidr */
export function cidrContains(cidr, ip) {
  const { mask, network } = parseCidr(cidr);
  return ((ipToInt(ip) & mask) >>> 0) === network;
}

/** Inclusive range check. */
export function ipInRange(ip, start, end) {
  const n = ipToInt(ip);
  return n >= ipToInt(start) && n <= ipToInt(end);
}

/** Number of addresses in an inclusive range. */
export function rangeSize(start, end) {
  return ipToInt(end) - ipToInt(start) + 1;
}

/** True when two inclusive ranges share at least one address. */
export function rangesOverlap(aStart, aEnd, bStart, bEnd) {
  return ipToInt(aStart) <= ipToInt(bEnd) && ipToInt(bStart) <= ipToInt(aEnd);
}

/**
 * Return the first address in [start, end] that is not in `used`.
 * @param {string} start
 * @param {string} end
 * @param {Iterable<string>} used
 * @returns {string | null}
 */
export function firstFreeIp(start, end, used) {
  const taken = new Set([...used].map(ipToInt));
  for (let n = ipToInt(start); n <= ipToInt(end); n += 1) {
    if (!taken.has(n)) return intToIp(n);
  }
  return null;
}

/**
 * Split an inclusive range into the minimal list of CIDR blocks.
 * 10.10.50.100 - 10.10.50.250 becomes:
 *   .100/30 .104/29 .112/28 .128/26 .192/27 .224/28 .240/29 .248/31 .250/32
 * These blocks are what the runbook enters as OPNsense Proxy ARP virtual IPs
 * and what the Windows agent installs as host routes via 10.10.50.1.
 * @returns {string[]}
 */
export function rangeToCidrs(start, end) {
  let cur = ipToInt(start);
  const last = ipToInt(end);
  if (cur > last) throw new RangeError(`Range start ${start} is after end ${end}`);
  const out = [];
  while (cur <= last) {
    // Largest block aligned at `cur`.
    let bits = 32;
    while (bits > 0) {
      const size = 2 ** (32 - (bits - 1));
      const aligned = cur % size === 0;
      const fits = cur + size - 1 <= last;
      if (!aligned || !fits) break;
      bits -= 1;
    }
    out.push(`${intToIp(cur)}/${bits}`);
    cur += 2 ** (32 - bits);
  }
  return out;
}

/** @param {string} mac */
export function isMac(mac) {
  return typeof mac === 'string' && MAC_RE.test(mac.trim());
}

/** Normalise any common MAC notation to "AA:BB:CC:DD:EE:FF". */
export function normalizeMac(mac) {
  if (!isMac(mac)) throw new TypeError(`Invalid MAC address: ${mac}`);
  const hex = mac.replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
  return hex.match(/.{2}/g).join(':');
}
