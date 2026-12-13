/**
 * The Windows agent (agent/agent.ps1) must serve exactly what the portal calls.
 *
 * PowerShell is not available in CI, so these checks are static but tied to
 * the real portal code:
 *   - the agent's route table equals the calls made by adapters/agent.js
 *   - every documented request field / response key in docs/API.md appears in
 *     the matching PowerShell handler
 *   - the HMAC test vectors embedded in agent.ps1 (which agent.ps1 -Mode
 *     SelfTest re-checks on the PC) equal signAgentRequest() output
 *   - the scripts are ASCII and avoid PowerShell 6+/7+ only syntax
 *   - config template holds placeholders only; firewall ports match NETWORK.md
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { signAgentRequest } from '../src/core/crypto.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const agentPs = read('agent/agent.ps1');
const firewallPs = read('agent/setup-firewall.ps1');
const installPs = read('agent/install-agent.ps1');
const adminWinrmPs = read('agent/enable-admin-winrm.ps1');
const adapter = read('server/src/adapters/agent.js');
const apiMd = read('docs/API.md');
const networkMd = read('docs/NETWORK.md');

/** "METHOD /path" -> handler name, from the $script:Routes table. */
function agentRoutes() {
  const block = agentPs.match(/\$script:Routes = @\{([\s\S]*?)\n\}/);
  assert.ok(block, 'route table not found in agent.ps1');
  const routes = new Map();
  for (const m of block[1].matchAll(/'(GET|POST) (\/[a-z/-]+)'\s*=\s*'([A-Za-z-]+)'/g)) routes.set(`${m[1]} ${m[2]}`, m[3]);
  return routes;
}

/** Source of a PowerShell function plus the Invoke-Tcn* helpers it calls (one level). */
function functionSource(name, depth = 1) {
  const start = agentPs.indexOf(`function ${name} `);
  assert.ok(start >= 0, `function ${name} missing in agent.ps1`);
  const next = agentPs.indexOf('\nfunction ', start + 10);
  let src = agentPs.slice(start, next < 0 ? undefined : next);
  if (depth > 0) {
    for (const m of src.matchAll(/\b(Invoke-Tcn[A-Za-z]+)\b/g)) {
      if (m[1] !== name) src += functionSource(m[1], depth - 1);
    }
  }
  return src;
}

/** Strip here-strings (the embedded C#) so lint rules only see PowerShell. */
function powershellOnly(src) {
  return src.replace(/@'\r?\n[\s\S]*?\r?\n'@/g, '').replace(/<#[\s\S]*?#>/g, '');
}

test('agent.ps1 routes equal the calls in adapters/agent.js', () => {
  const portalCalls = new Set([...adapter.matchAll(/this\.call\(pc, '(GET|POST)', '([^']+)'/g)].map((m) => `${m[1]} ${m[2]}`));
  assert.ok(portalCalls.size >= 9);
  assert.deepEqual([...agentRoutes().keys()].sort(), [...portalCalls].sort());
});

test('documented agent fields appear in the matching PowerShell handlers', () => {
  const section = apiMd.slice(apiMd.indexOf('## Windows host agent contract'));
  const rows = [...section.matchAll(/^\| (GET|POST) \| `([^`]+)` \| (.*?) \| (.*?) \|$/gm)];
  const routes = agentRoutes();
  assert.equal(rows.length, routes.size, 'every agent route is documented once in docs/API.md');
  for (const [, method, p, bodyCol, responseCol] of rows) {
    const handler = routes.get(`${method} ${p}`);
    assert.ok(handler, `${method} ${p} documented but not served by agent.ps1`);
    const src = functionSource(handler);
    const fields = (bodyCol.match(/`\{([^}]*)\}`/)?.[1] ?? '')
      .split(',')
      .map((f) => f.trim().split(':')[0].trim())
      .filter((f) => f && f !== 'sessionId');
    for (const f of fields) assert.match(src, new RegExp(`'${f}'`), `${handler} must read request field ${f}`);
    const keys = (responseCol.match(/`\{([^`]*)\}`/)?.[1] ?? '')
      .replace(/\{[^}]*\}/g, '')
      .split(',')
      .map((k) => k.trim().split(':')[0].trim())
      .filter(Boolean);
    for (const k of keys) assert.match(src, new RegExp(`\\b${k}\\s*=`), `${handler} must return ${k}`);
  }
});

test('agent errors use the { ok: false, error, message } shape', () => {
  assert.match(agentPs, /\[ordered\]@\{ ok = \$false; error = \$code; message = \$message \}/);
  for (const h of ['X-Tcnical-Timestamp', 'X-Tcnical-Nonce', 'X-Tcnical-Signature']) assert.ok(agentPs.includes(`'${h}'`), h);
  assert.ok(agentPs.includes("'PIN_REJECTED'"), 'pairing refusal code from docs/API.md');
});

/** Evaluates the tiny PowerShell string expressions used in the vectors. */
function psString(expr) {
  let out = '';
  for (const part of expr.split(/\s*\+\s*(?=(?:[^']*'[^']*')*[^']*$)/)) {
    const lit = part.match(/^'((?:[^']|'')*)'$/);
    if (lit) {
      out += lit[1].replace(/''/g, "'");
      continue;
    }
    const ch = part.match(/^\[string\]\[char\]0x([0-9A-Fa-f]{4})$/);
    assert.ok(ch, `unsupported vector expression: ${part}`);
    out += String.fromCharCode(parseInt(ch[1], 16));
  }
  return out;
}

test('HMAC vectors in agent.ps1 match signAgentRequest()', () => {
  const block = agentPs.match(/\$TcnSignatureVectors = @\(([\s\S]*?)\n\)/);
  assert.ok(block, 'signature vectors missing');
  const vectors = block[1].split(/@\{/).slice(1).map((chunk) => {
    const v = {};
    for (const m of chunk.matchAll(/^\s*(\w+)\s*=\s*(.+?)\s*$/gm)) v[m[1]] = psString(m[2]);
    return v;
  });
  assert.equal(vectors.length, 2);
  for (const v of vectors) {
    const headers = signAgentRequest({ secret: v.Secret, method: v.Method, path: v.Path, body: v.Body, timestamp: Number(v.Timestamp), nonce: v.Nonce });
    assert.equal(headers['X-Tcnical-Signature'], v.Expected, v.Name);
  }
  assert.ok(vectors.some((v) => /[^\x00-\x7f]/.test(v.Body)), 'one vector covers a non-ASCII body (UTF-8 hashing)');
  assert.ok(vectors.some((v) => v.Method === 'GET' && v.Body === ''), 'one vector covers GET with empty body');
});

test('PowerShell scripts are ASCII and Windows PowerShell 5.1 compatible', () => {
  const files = { 'agent.ps1': agentPs, 'setup-firewall.ps1': firewallPs, 'install-agent.ps1': installPs, 'enable-admin-winrm.ps1': adminWinrmPs };
  for (const [name, src] of Object.entries(files)) {
    assert.ok(!/[^\x00-\x7f]/.test(src), `${name} must be pure ASCII (PS 5.1 reads BOM-less files as ANSI)`);
    assert.match(src, /^#Requires -Version 5\.1/, `${name} declares #Requires -Version 5.1`);
    const ps = powershellOnly(src);
    const banned = [
      [/-split\s+'\\\\?'/, "-split '\\' (use .Split('\\'))"],
      [/\?\?/, 'null-coalescing ?? (PS 7)'],
      [/\?\.\w/, 'null-conditional ?. (PS 7)'],
      [/\s(&&|\|\|)\s/, 'pipeline chain operators (PS 7)'],
      [/-AsHashtable/, 'ConvertFrom-Json -AsHashtable (PS 6)'],
      [/-SkipCertificateCheck/, '-SkipCertificateCheck (PS 6)'],
      [/ForEach-Object\s+-Parallel/, 'ForEach-Object -Parallel (PS 7)'],
      [/\$IsWindows/, '$IsWindows (PS 6)'],
      [/\bclean\s*\{/, 'clean block (PS 7.3)'],
    ];
    for (const [re, label] of banned) assert.ok(!re.test(ps), `${name} uses ${label}`);
  }
  assert.ok(agentPs.includes(".Split('\\')"), "agent.ps1 splits DOMAIN\\user with .Split('\\')");
  assert.ok(agentPs.includes('[Net.ServicePointManager]::SecurityProtocol'), 'TLS 1.2/1.3 for Sunshine');
  assert.ok(agentPs.includes('Stop-Computer -Force'), 'graceful shutdown');
});

test('setup-firewall.ps1 keeps the admin WinRM exception from enable-admin-winrm.ps1', () => {
  const allowName = adminWinrmPs.match(/\$AllowName = '([^']+)'/)[1];
  const allowGroup = adminWinrmPs.match(/\$AllowGroup = '([^']+)'/)[1];
  const blockName = adminWinrmPs.match(/\$BlockName = '([^']+)'/)[1];
  const fwGroup = firewallPs.match(/\$Group = '([^']+)'/)[1];
  const fwPrefix = firewallPs.match(/\$Prefix = '([^']+)'/)[1];
  // the allow rule is in another group, so Remove-TcnFirewallGroup never deletes it
  assert.notEqual(allowGroup, fwGroup);
  // setup-firewall reads the same rule name and builds the same block rule name
  assert.ok(firewallPs.includes(`$adminWinrmRule = '${allowName}'`));
  assert.ok(blockName.startsWith(fwPrefix));
  assert.ok(firewallPs.includes(`DisplayName = '${blockName.slice(fwPrefix.length)}'`));
  // and subtracts those hosts from the lateral inbound block
  assert.match(firewallPs, /\$lateralIn = @\(Format-TcnIpRanges \(Remove-TcnRanges \$internalRanges \$lateralKeep\)\)/);
  assert.match(firewallPs, /foreach \(\$h in \$adminHosts\) \{[^}]*\$lateralKeep \+=/);
});

test('config template carries placeholders only and the default agent port', () => {
  const cfg = JSON.parse(read('agent/agent.config.example.json'));
  assert.equal(cfg.agentSecret, 'YOUR_AGENT_SECRET');
  assert.deepEqual(cfg.allowedRemoteAddresses, ['YOUR_BACKEND_SERVER_IP']);
  assert.equal(cfg.sunshine.username, 'YOUR_SUNSHINE_USERNAME');
  assert.equal(cfg.sunshine.password, 'YOUR_SUNSHINE_PASSWORD');
  assert.match(cfg.admin.password, /^YOUR_/);
  const envPort = read('.env.example').match(/^AGENT_DEFAULT_PORT=(\d+)/m)[1];
  assert.equal(String(cfg.listen.port), envPort);
  assert.ok(cfg.listen.prefix.includes(`:${envPort}/`));
  const sunPort = read('.env.example').match(/^SUNSHINE_DEFAULT_PORT=(\d+)/m)[1];
  assert.ok(cfg.sunshine.url.endsWith(`:${sunPort}`));
  const ignore = read('.gitignore');
  assert.ok(ignore.includes('agent/agent.config.local.json'));
  assert.ok(ignore.includes('agent/agent.config.json'));
  assert.ok(ignore.includes('agent/users.json'));
});

test('firewall script uses the stream ports and peer pool from NETWORK.md', () => {
  const tcp = networkMd.match(/`TCN_STREAM_TCP`.*?\|\s*`([^`]+)`/)[1].replace(/\s/g, '');
  const udp = networkMd.match(/`TCN_STREAM_UDP`.*?\|\s*`([^`]+)`/)[1].replace(/\s/g, '');
  const tcpDefault = firewallPs.match(/\[int\[\]\]\$StreamTcpPorts = @\(([^)]+)\)/)[1].replace(/\s/g, '');
  const udpDefault = firewallPs.match(/\[string\[\]\]\$StreamUdpPorts = @\(([^)]+)\)/)[1].replace(/[\s']/g, '');
  assert.equal(tcpDefault, tcp);
  assert.equal(udpDefault, udp);
  assert.match(firewallPs, /\$PeerPoolStart = '10\.10\.50\.100'/);
  assert.match(firewallPs, /\$PeerPoolEnd = '10\.10\.50\.250'/);
  assert.match(firewallPs, /\$GatewayIp = '10\.10\.50\.1'/);
  assert.match(firewallPs, /PolicyStore PersistentStore/);
});

test('peer pool CIDR cover is the nine blocks documented for Proxy ARP', () => {
  // Same algorithm as Get-TcnCidrCover in setup-firewall.ps1.
  const ip = (n) => [24, 16, 8, 0].map((s) => (n >>> s) & 255).join('.');
  const num = (s) => s.split('.').reduce((a, o) => a * 256 + Number(o), 0);
  const blocks = [];
  for (let cur = num('10.10.50.100'), end = num('10.10.50.250'); cur <= end; ) {
    let size = 1;
    while (cur % (size * 2) === 0 && cur + size * 2 - 1 <= end) size *= 2;
    blocks.push(`${ip(cur)}/${32 - Math.log2(size)}`);
    cur += size;
  }
  assert.equal(blocks.length, 9);
  for (const b of blocks) assert.ok(networkMd.includes(b.replace('10.10.50.', '.')) || networkMd.includes(b), `${b} listed in NETWORK.md`);
});

test('Sunshine app provisioning: Xbox and launchers are safe to start, documented and installed', () => {
  const block = agentPs.match(/\$script:AppCatalog = @\(([\s\S]*?)\r?\n\)/)?.[1];
  assert.ok(block, 'app catalog missing');
  const apps = block.split(/@\{ Id = /).slice(1).map((chunk) => ({
    id: chunk.match(/^'([a-z]+)'/)[1],
    name: chunk.match(/Name = '([^']+)'/)[1],
    kind: chunk.match(/Kind = '([^']+)'/)[1],
    same: chunk.match(/Same = '([^']+)'/)[1],
    kill: chunk.match(/Kill = @\(([^)]*)\)/)?.[1] ?? '',
  }));
  for (const id of ['xbox', 'playnite', 'retroarch', 'epic']) assert.ok(apps.some((a) => a.id === id), id);
  assert.equal(new Set(apps.map((a) => a.id)).size, apps.length);
  const agentMd = read('docs/AGENT.md');
  for (const a of apps) {
    assert.ok(agentMd.includes(a.name), `${a.name} listed in docs/AGENT.md`);
    // detached programs are not tracked by Sunshine, so quitting must close them
    if (a.kind !== 'app') assert.match(a.kill, /\.exe'/, `${a.id} needs Kill`);
  }
  const same = (id) => new RegExp(apps.find((a) => a.id === id).same, 'i');
  // the same launcher is recognised, a single game started through it is not
  assert.match('explorer.exe shell:AppsFolder\\Microsoft.GamingApp_8wekyb3d8bbwe!Microsoft.Xbox.App', same('xbox'));
  assert.match('xbox://', same('xbox'));
  assert.match('"C:\\Program Files\\TcnicalPlay\\TcnXboxMode.exe" on', same('xbox'));
  assert.match('"C:\\Program Files (x86)\\Epic Games\\Launcher\\Portal\\Binaries\\Win64\\EpicGamesLauncher.exe"', same('epic'));
  assert.doesNotMatch('com.epicgames.launcher://apps/abc?action=launch&silent=true', same('epic'));
  assert.match('"C:\\RetroArch-Win64\\retroarch.exe" -f', same('retroarch'));
  assert.doesNotMatch('C:\\RetroArch-Win64\\retroarch.exe -L core.dll game.rom', same('retroarch'));
  assert.doesNotMatch('C:\\Playnite\\Playnite.DesktopApp.exe --start 1234', same('playnite'));
  assert.ok(installPs.includes("Invoke-TcnAgentMode 'SyncApps'"), 'installer provisions the apps');
  assert.deepEqual(JSON.parse(read('agent/agent.config.example.json')).apps, { enabled: true, xboxMode: true, exclude: [], paths: {} });
});
