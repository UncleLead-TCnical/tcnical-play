#Requires -Version 5.1
<#
.SYNOPSIS
    tcnical Play Windows host agent (Phase 4).

.DESCRIPTION
    Runs as SYSTEM from the scheduled task "\tcnical\TcnicalAgent" and serves the
    agent contract from docs/API.md on http://+:47800/ (http.sys HttpListener).

    Every request must be signed exactly like server/src/core/crypto.js
    signAgentRequest():
        X-Tcnical-Timestamp: <unix seconds>
        X-Tcnical-Nonce:     <random, single use>
        X-Tcnical-Signature: hex(HMAC-SHA256(secret, METHOD\nPATH\nTIMESTAMP\nNONCE\nhex(SHA256(body))))
    Requests are also rejected unless they come from an address listed in
    allowedRemoteAddresses (the portal, BACKEND_SERVER_IP) or from loopback.

    Endpoints:
        GET  /health
        POST /session/prepare     { sessionId, username, displayName, inputProfile?, tabletMode?, virtualDisplay?, colorProfile? }
        POST /session/teardown    { sessionId, username }
        POST /sunshine/pair       { sessionId, pin, clientName }
        POST /sunshine/unpair     { sessionId, mode, clientUuid, clientName }
                                  mode: session-client (also sweeps stale tcnical-* clients),
                                  all, or client (agent 1.3: exactly that client, for co-op)
        POST /sunshine/close-app  { sessionId }
        POST /power/shutdown      { delaySeconds, message }
        POST /power/restart       { delaySeconds, message }
        POST /power/cancel        { }

    Session switching model:
        * The local administrator (admin.username, e.g. ptadmin) is the "parking"
          account. Winlogon auto-logs it on (AutoAdminLogon + ForceAutoLogon, the
          password lives in the LSA secret DefaultPassword, never in the registry)
          and the logon task \tcnical\TcnicalLockAdmin locks it straight away, so
          the console normally shows the lock screen with a session behind it.
          ForceAutoLogon makes Winlogon unlock a locked session again at once,
          so the agent clears it while the parking session sits locked and sets
          it again (Set-TcnAutoLogon) before every console logoff.
        * /session/prepare creates or refreshes the player's standard local
          account (member of Users only, random password known only to this
          agent), points auto-logon at that account and logs the console session
          off. Winlogon then signs the player in on the console, which Sunshine
          streams. Auto-logon is pointed back at the admin account as soon as the
          player's session appears.
        * /session/teardown logs the player off. Winlogon auto-logs the admin
          account back on and it is locked again: back to the lock screen.

.PARAMETER Mode
    Run (default)            start the listener (used by the scheduled task)
    SelfTest                 verify signing vectors, config, accounts, Sunshine,
                             firewall, tasks and a signed GET /health on loopback
    ConfigureAdminAutoLogon  validate the admin credentials and make the admin
                             account the auto-logon "parking" account
    ClearAutoLogon           switch Winlogon auto-logon off and delete the secret
    ProtectConfig            encrypt plain-text secrets in agent.config.json and
                             users.json with DPAPI (LocalMachine)
    SyncApps                 add installed launchers (Xbox, Playnite, RetroArch,
                             Epic, ...) to Sunshine's app list; refused while
                             somebody is playing
    PreviewApps              show what SyncApps would do; changes nothing

.PARAMETER ConfigPath
    Path of agent.config.json. Default: next to this script.

.NOTES
    Windows PowerShell 5.1 compatible (also runs on PowerShell 7 for SelfTest).
    The file is pure ASCII on purpose: PowerShell 5.1 reads BOM-less scripts with
    the ANSI code page.
#>
[CmdletBinding()]
param(
    [ValidateSet('Run', 'SelfTest', 'ConfigureAdminAutoLogon', 'ClearAutoLogon', 'ProtectConfig', 'SyncApps', 'PreviewApps')]
    [string]$Mode = 'Run',
    [string]$ConfigPath = ''
)

$ErrorActionPreference = 'Stop'
$AgentVersion = '1.6.0'
if (-not $ConfigPath) { $ConfigPath = Join-Path $PSScriptRoot 'agent.config.json' }

# Shared test vectors. server/test/agent-contract.test.js recomputes these with
# the portal's own signAgentRequest(), so both sides are tied to the same values.
$TcnSignatureVectors = @(
    @{
        Name      = 'POST with UTF-8 body'
        Secret    = 'tcnical-test-vector-secret'
        Method    = 'POST'
        Path      = '/session/prepare'
        Timestamp = '1767225600'
        Nonce     = 'bm9uY2UtdGVzdC0xMjM0'
        Body      = '{"sessionId":42,"username":"alex","displayName":"Alex M' + [string][char]0x00FC + 'ller"}'
        Expected  = '8ca2f7ee28131f38e15027f0397713b253affe6ab7b3014f041347493c058aa3'
    },
    @{
        Name      = 'GET with empty body'
        Secret    = 'tcnical-test-vector-secret'
        Method    = 'GET'
        Path      = '/health'
        Timestamp = '1767225600'
        Nonce     = 'bm9uY2UtdGVzdC0xMjM0'
        Body      = ''
        Expected  = '71d04313a2b636a7c2dd2a9452375f7b36883433ef9c74993da9de2644be50b7'
    }
)

# Route table: "METHOD /path" -> handler. Must match server/src/adapters/agent.js
# (checked by server/test/agent-contract.test.js).
$script:Routes = @{
    'GET /health'              = 'Invoke-TcnHealth'
    'POST /session/prepare'    = 'Invoke-TcnSessionPrepare'
    'POST /session/teardown'   = 'Invoke-TcnSessionTeardown'
    'POST /sunshine/pair'      = 'Invoke-TcnSunshinePair'
    'POST /sunshine/unpair'    = 'Invoke-TcnSunshineUnpair'
    'POST /sunshine/close-app' = 'Invoke-TcnSunshineCloseApp'
    'POST /power/shutdown'     = 'Invoke-TcnPowerShutdown'
    'POST /power/restart'      = 'Invoke-TcnPowerRestart'
    'POST /power/cancel'       = 'Invoke-TcnPowerCancel'
}

# -----------------------------------------------------------------------------
# Native helpers (C# 5 so the PowerShell 5.1 compiler accepts it)
# -----------------------------------------------------------------------------
$TcnNativeSource = @'
using System;
using System.Collections.Generic;
using System.Net;
using System.Net.Security;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;

namespace TcnNative
{
    public class AgentHttpException : Exception
    {
        public int Status;
        public string Code;
        public AgentHttpException(int status, string code, string message) : base(message)
        {
            Status = status;
            Code = code;
        }
    }

    public class SessionEntry
    {
        public int SessionId;
        public string UserName;
        public string Domain;
        public int State;
        public string WinStation;
    }

    public static class Icons
    {
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern uint PrivateExtractIcons(string file, int index, int cx, int cy, IntPtr[] icons, uint[] ids, uint count, uint flags);

        [DllImport("user32.dll")]
        public static extern bool DestroyIcon(IntPtr icon);

        public static IntPtr Extract(string file, int size)
        {
            IntPtr[] icons = new IntPtr[1];
            uint n = PrivateExtractIcons(file, 0, size, size, icons, new uint[1], 1, 0);
            return (n == 1) ? icons[0] : IntPtr.Zero;
        }
    }

    public static class Sig
    {
        public static string Hex(byte[] data)
        {
            StringBuilder sb = new StringBuilder(data.Length * 2);
            foreach (byte b in data) { sb.Append(b.ToString("x2")); }
            return sb.ToString();
        }

        public static string Sha256Hex(byte[] data)
        {
            using (SHA256 sha = SHA256.Create())
            {
                return Hex(sha.ComputeHash(data ?? new byte[0]));
            }
        }

        public static string Canonical(string method, string path, string timestamp, string nonce, byte[] body)
        {
            return method.ToUpperInvariant() + "\n" + path + "\n" + timestamp + "\n" + nonce + "\n" + Sha256Hex(body);
        }

        public static string HmacHex(string secret, string message)
        {
            using (HMACSHA256 h = new HMACSHA256(Encoding.UTF8.GetBytes(secret)))
            {
                return Hex(h.ComputeHash(Encoding.UTF8.GetBytes(message)));
            }
        }

        public static bool FixedTimeEquals(string a, string b)
        {
            if (a == null || b == null) return false;
            byte[] x = Encoding.UTF8.GetBytes(a);
            byte[] y = Encoding.UTF8.GetBytes(b);
            int diff = x.Length ^ y.Length;
            int n = Math.Min(x.Length, y.Length);
            for (int i = 0; i < n; i++) { diff |= x[i] ^ y[i]; }
            return diff == 0;
        }

        public static string RandomToken(int bytes)
        {
            byte[] buf = new byte[bytes];
            using (RandomNumberGenerator rng = RandomNumberGenerator.Create()) { rng.GetBytes(buf); }
            return Convert.ToBase64String(buf).TrimEnd('=').Replace('+', '-').Replace('/', '_');
        }

        static int RandomIndex(RandomNumberGenerator rng, int max)
        {
            byte[] b = new byte[4];
            uint limit = uint.MaxValue - (uint.MaxValue % (uint)max);
            while (true)
            {
                rng.GetBytes(b);
                uint v = BitConverter.ToUInt32(b, 0);
                if (v < limit) return (int)(v % (uint)max);
            }
        }

        // Random password with upper, lower, digit and symbol (Windows complexity rules).
        public static string NewPassword(int length)
        {
            const string upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
            const string lower = "abcdefghijkmnopqrstuvwxyz";
            const string digits = "23456789";
            const string symbols = "!#%+-.:=?@_~";
            string all = upper + lower + digits + symbols;
            if (length < 16) length = 16;
            char[] chars = new char[length];
            using (RandomNumberGenerator rng = RandomNumberGenerator.Create())
            {
                chars[0] = upper[RandomIndex(rng, upper.Length)];
                chars[1] = lower[RandomIndex(rng, lower.Length)];
                chars[2] = digits[RandomIndex(rng, digits.Length)];
                chars[3] = symbols[RandomIndex(rng, symbols.Length)];
                for (int i = 4; i < length; i++) { chars[i] = all[RandomIndex(rng, all.Length)]; }
                for (int i = length - 1; i > 0; i--)
                {
                    int j = RandomIndex(rng, i + 1);
                    char t = chars[i]; chars[i] = chars[j]; chars[j] = t;
                }
            }
            return new string(chars);
        }
    }

    public static class Tls
    {
        // Optional SHA-256 fingerprint of Sunshine's certificate (hex, colons allowed).
        public static string PinnedSha256 = "";

        public static bool Validate(object sender, X509Certificate certificate, X509Chain chain, SslPolicyErrors errors)
        {
            if (certificate == null) return false;
            string pin = (PinnedSha256 ?? "").Replace(":", "").Trim().ToLowerInvariant();
            if (pin.Length > 0)
            {
                return Sig.Sha256Hex(certificate.GetRawCertData()) == pin;
            }
            if (errors == SslPolicyErrors.None) return true;
            // Sunshine's certificate is self-signed: accept it only on loopback.
            HttpWebRequest req = sender as HttpWebRequest;
            return req != null && req.RequestUri != null && req.RequestUri.IsLoopback;
        }

        public static RemoteCertificateValidationCallback Callback
        {
            get { return new RemoteCertificateValidationCallback(Validate); }
        }
    }

    public static class Wts
    {
        static readonly IntPtr Server = IntPtr.Zero;

        [StructLayout(LayoutKind.Sequential)]
        struct WTS_SESSION_INFO
        {
            public int SessionId;
            public IntPtr pWinStationName;
            public int State;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct WTSINFOW
        {
            public int State;
            public int SessionId;
            public int IncomingBytes;
            public int OutgoingBytes;
            public int IncomingFrames;
            public int OutgoingFrames;
            public int IncomingCompressedBytes;
            public int OutgoingCompressedBytes;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string WinStationName;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 17)] public string Domain;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 21)] public string UserName;
            public long ConnectTime;
            public long DisconnectTime;
            public long LastInputTime;
            public long LogonTime;
            public long CurrentTime;
        }

        [DllImport("kernel32.dll")]
        static extern uint WTSGetActiveConsoleSessionId();

        [DllImport("wtsapi32.dll", SetLastError = true)]
        static extern bool WTSEnumerateSessionsW(IntPtr hServer, int reserved, int version, out IntPtr ppSessionInfo, out int count);

        [DllImport("wtsapi32.dll", SetLastError = true)]
        static extern bool WTSQuerySessionInformationW(IntPtr hServer, int sessionId, int infoClass, out IntPtr buffer, out int bytes);

        [DllImport("wtsapi32.dll")]
        static extern void WTSFreeMemory(IntPtr memory);

        [DllImport("wtsapi32.dll", SetLastError = true)]
        static extern bool WTSLogoffSession(IntPtr hServer, int sessionId, bool wait);

        [DllImport("wtsapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        static extern bool WTSConnectSessionW(int logonId, int targetLogonId, string password, bool wait);

        public static int ConsoleSessionId()
        {
            uint id = WTSGetActiveConsoleSessionId();
            if (id == 0xFFFFFFFF) return -1;
            return (int)id;
        }

        static string QueryString(int sessionId, int infoClass)
        {
            IntPtr buf;
            int bytes;
            if (!WTSQuerySessionInformationW(Server, sessionId, infoClass, out buf, out bytes)) return "";
            try { return Marshal.PtrToStringUni(buf) ?? ""; }
            finally { WTSFreeMemory(buf); }
        }

        public static string UserName(int sessionId) { return QueryString(sessionId, 5); }

        public static string DomainName(int sessionId) { return QueryString(sessionId, 7); }

        public static List<SessionEntry> Sessions()
        {
            List<SessionEntry> list = new List<SessionEntry>();
            IntPtr p;
            int count;
            if (!WTSEnumerateSessionsW(Server, 0, 1, out p, out count)) return list;
            try
            {
                int size = Marshal.SizeOf(typeof(WTS_SESSION_INFO));
                for (int i = 0; i < count; i++)
                {
                    WTS_SESSION_INFO si = (WTS_SESSION_INFO)Marshal.PtrToStructure(new IntPtr(p.ToInt64() + (long)i * size), typeof(WTS_SESSION_INFO));
                    SessionEntry e = new SessionEntry();
                    e.SessionId = si.SessionId;
                    e.State = si.State;
                    e.WinStation = Marshal.PtrToStringUni(si.pWinStationName) ?? "";
                    e.UserName = UserName(si.SessionId);
                    e.Domain = DomainName(si.SessionId);
                    list.Add(e);
                }
            }
            finally { WTSFreeMemory(p); }
            return list;
        }

        // Seconds since the last keyboard/mouse input, or -1 when Windows does not report it.
        public static long IdleSeconds(int sessionId)
        {
            IntPtr buf;
            int bytes;
            if (!WTSQuerySessionInformationW(Server, sessionId, 24, out buf, out bytes)) return -1;
            try
            {
                WTSINFOW info = (WTSINFOW)Marshal.PtrToStructure(buf, typeof(WTSINFOW));
                if (info.LastInputTime <= 0 || info.CurrentTime <= 0) return -1;
                long d = (info.CurrentTime - info.LastInputTime) / 10000000L;
                return d < 0 ? 0 : d;
            }
            finally { WTSFreeMemory(buf); }
        }

        public static bool Logoff(int sessionId, bool wait) { return WTSLogoffSession(Server, sessionId, wait); }

        // Moves a disconnected session onto the console (needs SYSTEM).
        public static bool ConnectToConsole(int sessionId, int consoleId) { return WTSConnectSessionW(sessionId, consoleId, "", true); }
    }

    public static class Lsa
    {
        [StructLayout(LayoutKind.Sequential)]
        struct LSA_UNICODE_STRING
        {
            public ushort Length;
            public ushort MaximumLength;
            public IntPtr Buffer;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct LSA_OBJECT_ATTRIBUTES
        {
            public int Length;
            public IntPtr RootDirectory;
            public IntPtr ObjectName;
            public uint Attributes;
            public IntPtr SecurityDescriptor;
            public IntPtr SecurityQualityOfService;
        }

        [DllImport("advapi32.dll")]
        static extern uint LsaOpenPolicy(IntPtr systemName, ref LSA_OBJECT_ATTRIBUTES attributes, uint access, out IntPtr handle);

        [DllImport("advapi32.dll")]
        static extern uint LsaStorePrivateData(IntPtr handle, ref LSA_UNICODE_STRING keyName, ref LSA_UNICODE_STRING privateData);

        [DllImport("advapi32.dll", EntryPoint = "LsaStorePrivateData")]
        static extern uint LsaDeletePrivateData(IntPtr handle, ref LSA_UNICODE_STRING keyName, IntPtr privateData);

        [DllImport("advapi32.dll")]
        static extern uint LsaNtStatusToWinError(uint status);

        [DllImport("advapi32.dll")]
        static extern uint LsaClose(IntPtr handle);

        const uint POLICY_ALL_ACCESS = 0x000F0FFF;
        const uint STATUS_OBJECT_NAME_NOT_FOUND = 0xC0000034;

        static LSA_UNICODE_STRING Make(string s)
        {
            LSA_UNICODE_STRING u = new LSA_UNICODE_STRING();
            u.Buffer = Marshal.StringToHGlobalUni(s);
            u.Length = (ushort)(s.Length * 2);
            u.MaximumLength = (ushort)(s.Length * 2 + 2);
            return u;
        }

        // value == null deletes the secret.
        public static void StoreSecret(string keyName, string value)
        {
            LSA_OBJECT_ATTRIBUTES attrs = new LSA_OBJECT_ATTRIBUTES();
            attrs.Length = Marshal.SizeOf(typeof(LSA_OBJECT_ATTRIBUTES));
            IntPtr policy;
            uint status = LsaOpenPolicy(IntPtr.Zero, ref attrs, POLICY_ALL_ACCESS, out policy);
            if (status != 0) throw new System.ComponentModel.Win32Exception((int)LsaNtStatusToWinError(status));
            LSA_UNICODE_STRING key = Make(keyName);
            try
            {
                if (value == null)
                {
                    status = LsaDeletePrivateData(policy, ref key, IntPtr.Zero);
                    if (status == STATUS_OBJECT_NAME_NOT_FOUND) status = 0;
                }
                else
                {
                    LSA_UNICODE_STRING data = Make(value);
                    try { status = LsaStorePrivateData(policy, ref key, ref data); }
                    finally { Marshal.FreeHGlobal(data.Buffer); }
                }
                if (status != 0) throw new System.ComponentModel.Win32Exception((int)LsaNtStatusToWinError(status));
            }
            finally
            {
                Marshal.FreeHGlobal(key.Buffer);
                LsaClose(policy);
            }
        }
    }
}
'@

if (-not ('TcnNative.Sig' -as [type])) {
    Add-Type -TypeDefinition $TcnNativeSource -Language CSharp -IgnoreWarnings
}
Add-Type -AssemblyName System.Security

# -----------------------------------------------------------------------------
# Small utilities
# -----------------------------------------------------------------------------
$script:DpapiEntropy = [Text.Encoding]::UTF8.GetBytes('tcnical-play-agent')
$script:Utf8NoBom = New-Object Text.UTF8Encoding($false)
$script:Running = $true
$script:LogFile = $null

function Write-TcnLog {
    param([string]$Level, [string]$Message)
    $line = '{0} [{1}] {2}' -f (Get-Date).ToString('yyyy-MM-ddTHH:mm:ss.fffzzz'), $Level.ToUpperInvariant(), $Message
    if ($script:LogFile) {
        try {
            $dir = Split-Path -Parent $script:LogFile
            if (-not (Test-Path -LiteralPath $dir)) { $null = New-Item -ItemType Directory -Path $dir -Force }
            if ((Test-Path -LiteralPath $script:LogFile) -and ((Get-Item -LiteralPath $script:LogFile).Length -gt 5MB)) {
                Move-Item -LiteralPath $script:LogFile -Destination ($script:LogFile + '.1') -Force
            }
            [IO.File]::AppendAllText($script:LogFile, $line + [Environment]::NewLine, $script:Utf8NoBom)
        } catch { }
    }
    if ($Mode -ne 'Run') { Write-Host $line }
}

function New-TcnError {
    param([int]$Status, [string]$Code, [string]$Message)
    return (New-Object TcnNative.AgentHttpException -ArgumentList $Status, $Code, $Message)
}

function Get-TcnInnerException {
    param($ErrorRecord, [type]$Type)
    $ex = $ErrorRecord.Exception
    while ($null -ne $ex) {
        if ($ex -is $Type) { return $ex }
        $ex = $ex.InnerException
    }
    return $null
}

function Get-TcnSetting {
    param($Object, [string]$Path, $Default = $null)
    $cur = $Object
    foreach ($part in $Path.Split('.')) {
        if ($null -eq $cur) { return $Default }
        $prop = $cur.PSObject.Properties[$part]
        if ($null -eq $prop) { return $Default }
        $cur = $prop.Value
    }
    if ($null -eq $cur) { return $Default }
    if (($cur -is [string]) -and ($cur -eq '')) { return $Default }
    return $cur
}

function Get-TcnField {
    param($Body, [string]$Name)
    if ($null -eq $Body) { return $null }
    $prop = $Body.PSObject.Properties[$Name]
    if ($null -eq $prop) { return $null }
    return $prop.Value
}

function Test-TcnPlaceholder {
    param([string]$Value)
    return ((-not $Value) -or $Value.StartsWith('YOUR_'))
}

function Protect-TcnSecret {
    param([string]$Plain)
    if (-not $Plain) { return '' }
    if ($Plain.StartsWith('dpapi:')) { return $Plain }
    $bytes = [Text.Encoding]::UTF8.GetBytes($Plain)
    $enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $script:DpapiEntropy, [Security.Cryptography.DataProtectionScope]::LocalMachine)
    return ('dpapi:' + [Convert]::ToBase64String($enc))
}

function Unprotect-TcnSecret {
    param([string]$Value)
    if (-not $Value) { return '' }
    if (-not $Value.StartsWith('dpapi:')) { return $Value }
    $enc = [Convert]::FromBase64String($Value.Substring(6))
    $bytes = [Security.Cryptography.ProtectedData]::Unprotect($enc, $script:DpapiEntropy, [Security.Cryptography.DataProtectionScope]::LocalMachine)
    return [Text.Encoding]::UTF8.GetString($bytes)
}

function Write-TcnJsonFile {
    param([string]$Path, $Object)
    $json = ConvertTo-Json -InputObject $Object -Depth 10
    $tmp = $Path + '.tmp'
    [IO.File]::WriteAllText($tmp, $json, $script:Utf8NoBom)
    Move-Item -LiteralPath $tmp -Destination $Path -Force
}

function ConvertTo-TcnIsoTime {
    param([datetime]$Value)
    return $Value.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [Globalization.CultureInfo]::InvariantCulture)
}

function Get-TcnUnixNow {
    return [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
}

function Enable-TcnModernTls {
    # TLS 1.2 always; TLS 1.3 (value 12288) where .NET and Windows support it.
    $protocols = [Net.SecurityProtocolType]::Tls12
    try { $protocols = $protocols -bor [Net.SecurityProtocolType]12288 } catch { }
    try {
        [Net.ServicePointManager]::SecurityProtocol = $protocols
    } catch {
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    }
}

# -----------------------------------------------------------------------------
# Configuration
# -----------------------------------------------------------------------------
function Initialize-TcnConfig {
    if (-not (Test-Path -LiteralPath $ConfigPath)) {
        throw "Config file not found: $ConfigPath (run install-agent.ps1 or copy agent.config.example.json)."
    }
    $script:InstallDir = Split-Path -Parent ((Resolve-Path -LiteralPath $ConfigPath).Path)
    $script:Config = [IO.File]::ReadAllText($ConfigPath) | ConvertFrom-Json
    $cfg = $script:Config

    $logRel = [string](Get-TcnSetting $cfg 'paths.logFile' 'logs\agent.log')
    $usersRel = [string](Get-TcnSetting $cfg 'paths.usersFile' 'users.json')
    $script:LogFile = if ([IO.Path]::IsPathRooted($logRel)) { $logRel } else { Join-Path $script:InstallDir $logRel }
    $script:UsersFile = if ([IO.Path]::IsPathRooted($usersRel)) { $usersRel } else { Join-Path $script:InstallDir $usersRel }

    $script:Port = [int](Get-TcnSetting $cfg 'listen.port' 47800)
    $script:Prefix = [string](Get-TcnSetting $cfg 'listen.prefix' ('http://+:{0}/' -f $script:Port))
    $script:ClockSkew = [int](Get-TcnSetting $cfg 'clockSkewSeconds' 60)
    $script:MaxBodyBytes = [int](Get-TcnSetting $cfg 'maxBodyBytes' 16384)
    $script:AllowedRemotes = @(@(Get-TcnSetting $cfg 'allowedRemoteAddresses' @()) | ForEach-Object { [string]$_ } | Where-Object { $_ -and -not (Test-TcnPlaceholder $_) })

    $script:AgentSecret = Unprotect-TcnSecret ([string](Get-TcnSetting $cfg 'agentSecret' ''))

    $script:SunshineUrl = [string](Get-TcnSetting $cfg 'sunshine.url' 'https://localhost:47990')
    $script:SunshineUser = [string](Get-TcnSetting $cfg 'sunshine.username' '')
    $script:SunshinePassword = Unprotect-TcnSecret ([string](Get-TcnSetting $cfg 'sunshine.password' ''))
    $script:SunshineService = [string](Get-TcnSetting $cfg 'sunshine.serviceName' 'SunshineService')
    $script:SunshineExe = [string](Get-TcnSetting $cfg 'sunshine.exePath' '')
    $script:SunshineConfigPath = [string](Get-TcnSetting $cfg 'sunshine.configPath' '')
    $script:ClientPrefix = [string](Get-TcnSetting $cfg 'sunshine.clientNamePrefix' 'tcnical-')
    $script:RemoveStaleClients = [bool](Get-TcnSetting $cfg 'sunshine.removeStaleClients' $true)
    [TcnNative.Tls]::PinnedSha256 = [string](Get-TcnSetting $cfg 'sunshine.certSha256' '')

    # "PC\ptadmin" or ".\ptadmin" -> "ptadmin" (PowerShell 5.1 safe: .Split, not -split).
    $script:AdminUser = ([string](Get-TcnSetting $cfg 'admin.username' 'ptadmin')).Split('\')[-1]
    $script:AdminPassword = Unprotect-TcnSecret ([string](Get-TcnSetting $cfg 'admin.password' ''))
    $script:LockTaskPath = [string](Get-TcnSetting $cfg 'admin.lockTaskPath' '\tcnical\')
    $script:LockTaskName = [string](Get-TcnSetting $cfg 'admin.lockTaskName' 'TcnicalLockAdmin')

    $script:SwitchWaitSeconds = [int](Get-TcnSetting $cfg 'session.switchWaitSeconds' 20)
    $script:DisableBetweenSessions = [bool](Get-TcnSetting $cfg 'session.disableUsersBetweenSessions' $true)
    $script:ManagedDescription = [string](Get-TcnSetting $cfg 'session.managedDescription' 'tcnical Play player (managed)')
    if ($script:ManagedDescription.Length -gt 48) { $script:ManagedDescription = $script:ManagedDescription.Substring(0, 48) }

    $script:AppsEnabled = [bool](Get-TcnSetting $cfg 'apps.enabled' $true)
    $script:AppExclude = @(@(Get-TcnSetting $cfg 'apps.exclude' @()) | Where-Object { $_ } | ForEach-Object { ([string]$_).ToLowerInvariant() })
    $script:AppPaths = Get-TcnSetting $cfg 'apps.paths' $null
    $script:AppXboxMode = [bool](Get-TcnSetting $cfg 'apps.xboxMode' $true)
    $script:XboxModeExe = Join-Path $env:ProgramFiles 'TcnicalPlay\TcnXboxMode.exe'
    $script:AppStateFile = Join-Path $script:InstallDir 'sunshine-apps.json'
    $script:AppImageDir = Join-Path $script:InstallDir 'app-images'

    $script:VirtualDisplayEnabled = [bool](Get-TcnSetting $cfg 'virtualDisplay.enabled' $true)

    $script:MaxPowerDelay = [int](Get-TcnSetting $cfg 'power.maxDelaySeconds' 86400)
    $script:ShowPowerNotice = [bool](Get-TcnSetting $cfg 'power.showNotice' $true)

    $script:ReservedNames = @('administrator', 'guest', 'defaultaccount', 'wdagutilityaccount', 'system', 'admin', $script:AdminUser.ToLowerInvariant())
}

function Test-TcnAdminConfigured {
    return (-not (Test-TcnPlaceholder $script:AdminPassword))
}

function Protect-TcnConfigFile {
    # Encrypt plain-text secrets in place so they never sit on disk in clear text.
    $changed = $false
    $cfg = $script:Config
    $targets = @(
        @{ Parent = $cfg; Name = 'agentSecret' },
        @{ Parent = (Get-TcnSetting $cfg 'sunshine' $null); Name = 'password' },
        @{ Parent = (Get-TcnSetting $cfg 'admin' $null); Name = 'password' }
    )
    foreach ($t in $targets) {
        if ($null -eq $t.Parent) { continue }
        $prop = $t.Parent.PSObject.Properties[$t.Name]
        if ($null -eq $prop) { continue }
        $value = [string]$prop.Value
        if ($value -and -not $value.StartsWith('dpapi:') -and -not (Test-TcnPlaceholder $value)) {
            $prop.Value = Protect-TcnSecret $value
            $changed = $true
        }
    }
    if ($changed) {
        Write-TcnJsonFile -Path $ConfigPath -Object $cfg
        Write-TcnLog 'info' 'Encrypted plain-text secrets in agent.config.json with DPAPI (LocalMachine).'
    }
    $users = Read-TcnUsers
    $usersChanged = $false
    foreach ($name in @($users.Keys)) {
        $entry = $users[$name]
        if ($entry.password -and -not ([string]$entry.password).StartsWith('dpapi:')) {
            $entry.password = Protect-TcnSecret ([string]$entry.password)
            $usersChanged = $true
        }
    }
    if ($usersChanged) {
        Write-TcnUsers $users
        Write-TcnLog 'info' 'Encrypted plain-text passwords in users.json with DPAPI (LocalMachine).'
    }
}

# -----------------------------------------------------------------------------
# users.json: players managed by this agent
# -----------------------------------------------------------------------------
function Read-TcnUsers {
    $users = @{}
    if (-not (Test-Path -LiteralPath $script:UsersFile)) { return $users }
    $raw = [IO.File]::ReadAllText($script:UsersFile)
    if (-not $raw.Trim()) { return $users }
    $obj = $raw | ConvertFrom-Json
    $map = Get-TcnSetting $obj 'users' $null
    if ($null -eq $map) { return $users }
    foreach ($p in $map.PSObject.Properties) {
        $v = $p.Value
        $users[$p.Name] = [ordered]@{
            displayName    = [string](Get-TcnSetting $v 'displayName' $p.Name)
            password       = [string](Get-TcnSetting $v 'password' '')
            createdAt      = [string](Get-TcnSetting $v 'createdAt' '')
            lastSessionId  = Get-TcnSetting $v 'lastSessionId' $null
            lastPreparedAt = [string](Get-TcnSetting $v 'lastPreparedAt' '')
            lastTeardownAt = [string](Get-TcnSetting $v 'lastTeardownAt' '')
            tabletMode     = [bool](Get-TcnSetting $v 'tabletMode' $false)
        }
    }
    return $users
}

function Write-TcnUsers {
    param([hashtable]$Users)
    $sorted = [ordered]@{}
    foreach ($name in ($Users.Keys | Sort-Object)) { $sorted[$name] = $Users[$name] }
    Write-TcnJsonFile -Path $script:UsersFile -Object ([ordered]@{
        '_comment' = 'Players managed by the tcnical Play agent. Passwords are DPAPI (LocalMachine) encrypted and generated by the agent.'
        version    = 1
        users      = $sorted
    })
}

# -----------------------------------------------------------------------------
# Windows accounts, auto-logon and console session switching
# -----------------------------------------------------------------------------
$script:WinlogonKey = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
$script:PendingAutoLogonRestore = $null
$script:LockAdminUntil = [datetime]::MinValue
$script:LastLockAttempt = [datetime]::MinValue
$script:LockAttempts = 0
$script:MaxLockAttempts = 3

function Assert-TcnUsername {
    param($Value)
    $name = ([string]$Value).Trim()
    if ($name.Contains('\')) { $name = $name.Split('\')[-1] }
    $name = $name.ToLowerInvariant()
    if ($name -notmatch '^[a-z][a-z0-9]{0,19}$') {
        throw (New-TcnError 400 'INVALID_USERNAME' 'username must be 1-20 characters: a-z first, then a-z or 0-9.')
    }
    if ($script:ReservedNames -contains $name) {
        throw (New-TcnError 400 'RESERVED_USERNAME' "The username '$name' is reserved on this PC.")
    }
    return $name
}

function ConvertTo-TcnDisplayName {
    param($Value, [string]$Fallback)
    $text = ([string]$Value) -replace '[\x00-\x1F\x7F]', ''
    $text = $text.Trim()
    if (-not $text) { $text = $Fallback }
    if ($text.Length -gt 64) { $text = $text.Substring(0, 64) }
    return $text
}

function Get-TcnLocalGroupName {
    param([string]$Sid)
    return (Get-LocalGroup -SID $Sid).Name
}

function Get-TcnGroupMemberNames {
    param([string]$Sid)
    # ADSI instead of Get-LocalGroupMember, which fails on orphaned SIDs.
    $groupName = Get-TcnLocalGroupName $Sid
    $group = [ADSI]('WinNT://{0}/{1},group' -f $env:COMPUTERNAME, $groupName)
    $names = @()
    foreach ($m in @($group.psbase.Invoke('Members'))) {
        $names += [string]$m.GetType().InvokeMember('Name', 'GetProperty', $null, $m, $null)
    }
    return $names
}

function Test-TcnLocalAdmin {
    param([string]$UserName)
    $members = @(Get-TcnGroupMemberNames 'S-1-5-32-544')
    return ($members -contains $UserName)
}

function Add-TcnGroupMember {
    param([string]$Sid, [string]$UserName)
    try {
        Add-LocalGroupMember -SID $Sid -Member $UserName -ErrorAction Stop
    } catch {
        if ($_.FullyQualifiedErrorId -notlike 'MemberExists*') { throw }
    }
}

function Get-TcnConsoleUser {
    $id = [TcnNative.Wts]::ConsoleSessionId()
    if ($id -lt 0) { return @{ SessionId = -1; UserName = '' } }
    return @{ SessionId = $id; UserName = [TcnNative.Wts]::UserName($id) }
}

function Set-TcnAutoLogon {
    param([string]$UserName, [string]$Password)
    $wl = $script:WinlogonKey
    Set-ItemProperty -Path $wl -Name 'AutoAdminLogon' -Value '1' -Type String
    Set-ItemProperty -Path $wl -Name 'ForceAutoLogon' -Value '1' -Type String
    Set-ItemProperty -Path $wl -Name 'DefaultUserName' -Value $UserName -Type String
    Set-ItemProperty -Path $wl -Name 'DefaultDomainName' -Value $env:COMPUTERNAME -Type String
    Remove-ItemProperty -Path $wl -Name 'DefaultPassword' -ErrorAction SilentlyContinue
    Remove-ItemProperty -Path $wl -Name 'AutoLogonCount' -ErrorAction SilentlyContinue
    # The password goes into the LSA secret, never into the registry in clear text.
    [TcnNative.Lsa]::StoreSecret('DefaultPassword', $Password)
}

function Clear-TcnAutoLogon {
    $wl = $script:WinlogonKey
    Set-ItemProperty -Path $wl -Name 'AutoAdminLogon' -Value '0' -Type String
    Set-ItemProperty -Path $wl -Name 'ForceAutoLogon' -Value '0' -Type String
    Remove-ItemProperty -Path $wl -Name 'DefaultPassword' -ErrorAction SilentlyContinue
    Remove-ItemProperty -Path $wl -Name 'AutoLogonCount' -ErrorAction SilentlyContinue
    [TcnNative.Lsa]::StoreSecret('DefaultPassword', $null)
}

function Restore-TcnAdminAutoLogon {
    if (-not (Test-TcnAdminConfigured)) {
        Write-TcnLog 'warn' 'admin.password is not configured: cannot point auto-logon back at the admin account.'
        return $false
    }
    Set-TcnAutoLogon -UserName $script:AdminUser -Password $script:AdminPassword
    return $true
}

function Set-TcnLogonPolicies {
    # Windows 11 hides/blocks password auto-logon while "passwordless" is on.
    $pl = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\PasswordLess\Device'
    if (-not (Test-Path $pl)) { $null = New-Item -Path $pl -Force }
    Set-ItemProperty -Path $pl -Name 'DevicePasswordLessBuildVersion' -Value 0 -Type DWord
    # No first-sign-in animation or privacy wizard for freshly created players.
    $sys = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
    Set-ItemProperty -Path $sys -Name 'EnableFirstLogonAnimation' -Value 0 -Type DWord
    $oobe = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\OOBE'
    if (-not (Test-Path $oobe)) { $null = New-Item -Path $oobe -Force }
    Set-ItemProperty -Path $oobe -Name 'DisablePrivacyExperience' -Value 1 -Type DWord
}

function Test-TcnCredential {
    param([string]$UserName, [string]$Password)
    Add-Type -AssemblyName System.DirectoryServices.AccountManagement
    $ctx = New-Object DirectoryServices.AccountManagement.PrincipalContext([DirectoryServices.AccountManagement.ContextType]::Machine)
    try { return $ctx.ValidateCredentials($UserName, $Password) } finally { $ctx.Dispose() }
}

function Test-TcnConsoleLocked {
    param([int]$SessionId)
    $ui = Get-Process -Name 'LogonUI' -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $SessionId }
    return ($null -ne $ui)
}

function Start-TcnAdminLockWindow {
    param([int]$Seconds)
    $script:LockAdminUntil = (Get-Date).AddSeconds($Seconds)
    $script:LockAttempts = 0
}

function Clear-TcnForceAutoLogon {
    # With ForceAutoLogon=1 Winlogon re-authenticates the auto-logon account as
    # soon as its session is locked (lock screen flashes, session unlocked
    # again). The parking session is already signed in, so the flag is not
    # needed until the next console logoff; Set-TcnAutoLogon sets it again then.
    try {
        if ([string](Get-ItemProperty -Path $script:WinlogonKey -ErrorAction Stop).ForceAutoLogon -ne '0') {
            Set-ItemProperty -Path $script:WinlogonKey -Name 'ForceAutoLogon' -Value '0' -Type String
        }
    } catch {
        Write-TcnLog 'warn' ('Could not clear ForceAutoLogon: {0}' -f $_.Exception.Message)
    }
}

function Request-TcnAdminLock {
    # Runs rundll32 user32.dll,LockWorkStation inside the admin's own session.
    Clear-TcnForceAutoLogon
    try {
        Start-ScheduledTask -TaskPath $script:LockTaskPath -TaskName $script:LockTaskName -ErrorAction Stop
        return $true
    } catch {
        Write-TcnLog 'warn' ('Could not start lock task {0}{1}: {2}' -f $script:LockTaskPath, $script:LockTaskName, $_.Exception.Message)
        return $false
    }
}

function Wait-TcnConsoleUser {
    param([string]$UserName, [int]$Seconds)
    $deadline = (Get-Date).AddSeconds($Seconds)
    $current = ''
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 500
        $current = (Get-TcnConsoleUser).UserName
        if ($current -ieq $UserName) { return $current }
    }
    return $current
}

function Switch-TcnConsoleUser {
    param([string]$UserName, [string]$Password, [hashtable]$Users)
    $console = Get-TcnConsoleUser
    if ($console.UserName -ieq $UserName) {
        return @{ switched = $true; activeUser = $console.UserName }
    }

    if (-not $console.UserName) {
        # Console shows the logon screen. If the admin session is disconnected
        # behind it, bring it back to the console so it can be logged off.
        $adminSession = [TcnNative.Wts]::Sessions() | Where-Object { $_.UserName -ieq $script:AdminUser } | Select-Object -First 1
        if ($adminSession -and $console.SessionId -ge 0) {
            Write-TcnLog 'info' ('Reconnecting disconnected admin session {0} to the console.' -f $adminSession.SessionId)
            $null = [TcnNative.Wts]::ConnectToConsole($adminSession.SessionId, $console.SessionId)
            Start-Sleep -Seconds 2
            $console = Get-TcnConsoleUser
        }
    }
    if (-not $console.UserName) {
        throw (New-TcnError 409 'CONSOLE_NOT_READY' ('Nobody is signed in on the console, so Windows cannot switch to the player. Restart the PC once so {0} is signed in automatically, then try again.' -f $script:AdminUser))
    }
    if (($console.UserName -ine $script:AdminUser) -and -not $Users.ContainsKey($console.UserName.ToLowerInvariant())) {
        throw (New-TcnError 409 'CONSOLE_BUSY' ("Someone ('{0}') is using this PC locally. The agent only replaces its own player sessions." -f $console.UserName))
    }

    Set-TcnAutoLogon -UserName $UserName -Password $Password
    $script:PendingAutoLogonRestore = @{ UserName = $UserName; Until = (Get-Date).AddSeconds(180) }
    Write-TcnLog 'info' ("Switching console from '{0}' to '{1}'." -f $console.UserName, $UserName)
    if (-not [TcnNative.Wts]::Logoff($console.SessionId, $false)) {
        $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
        $null = Restore-TcnAdminAutoLogon
        $script:PendingAutoLogonRestore = $null
        throw (New-TcnError 500 'LOGOFF_FAILED' ('Could not sign out the console session (Win32 error {0}).' -f $err))
    }

    $current = Wait-TcnConsoleUser -UserName $UserName -Seconds $script:SwitchWaitSeconds
    if ($current -ieq $UserName) {
        $null = Restore-TcnAdminAutoLogon
        $script:PendingAutoLogonRestore = $null
        return @{ switched = $true; activeUser = $current }
    }
    # Still signing in (first logon builds the profile). The tick restores the
    # admin auto-logon as soon as the player's session shows up.
    return @{ switched = $false; activeUser = $current }
}

# -----------------------------------------------------------------------------
# Input profiles (tablet & handheld mode, docs/TABLET_HANDHELD.md)
# -----------------------------------------------------------------------------
# "tablet" turns on the touch keyboard for the player's account: it pops up
# when a text field gets touch focus (desktop mode auto-invoke) and the
# keyboard button shows in the taskbar. On Windows 11 the auto-invoke only
# works "when no keyboard is attached" unless TouchKeyboardTapInvoke is 2
# (Always): gaming PCs usually have a USB keyboard plugged in, so it is set
# too (Windows 10 ignores it). "standard" removes all three values again
# (Windows defaults). The values live in the player's own hive, which is only
# loaded while the player is signed in, so a request that arrives before the
# sign-in finishes is kept in memory and applied by Invoke-TcnTick.
$script:InputProfiles = @('standard', 'tablet')
$script:TabletTipSubKey = 'Software\Microsoft\TabletTip\1.7'
$script:TabletTipValues = [ordered]@{ EnableDesktopModeAutoInvoke = 1; TipbandDesiredVisibility = 1; TouchKeyboardTapInvoke = 2 }
$script:PendingInputProfiles = @{}

function Get-TcnUserSid {
    param([string]$UserName)
    try {
        $account = New-Object System.Security.Principal.NTAccount($env:COMPUTERNAME, $UserName)
        return $account.Translate([System.Security.Principal.SecurityIdentifier]).Value
    } catch {
        return $null
    }
}

# Returns $true when written, $false when the player's hive is not loaded yet.
function Set-TcnInputProfileValues {
    param([string]$UserName, [string]$ProfileName)
    $sid = Get-TcnUserSid $UserName
    if (-not $sid) { return $false }
    $hive = 'Registry::HKEY_USERS\' + $sid
    if (-not (Test-Path -LiteralPath $hive)) { return $false }
    $key = $hive + '\' + $script:TabletTipSubKey
    if ($ProfileName -eq 'tablet') {
        if (-not (Test-Path -LiteralPath $key)) { $null = New-Item -Path $key -Force }
        foreach ($name in $script:TabletTipValues.Keys) {
            $null = New-ItemProperty -LiteralPath $key -Name $name -PropertyType DWord -Value $script:TabletTipValues[$name] -Force
        }
    } elseif (Test-Path -LiteralPath $key) {
        foreach ($name in $script:TabletTipValues.Keys) {
            Remove-ItemProperty -LiteralPath $key -Name $name -ErrorAction SilentlyContinue
        }
    }
    return $true
}

# Never throws: input helpers must not break /session/prepare.
function Set-TcnPlayerInputProfile {
    param([string]$UserName, [string]$ProfileName, $SessionId)
    $result = [ordered]@{ requested = $ProfileName; applied = $false; deferred = $false; error = $null }
    try {
        if (Set-TcnInputProfileValues -UserName $UserName -ProfileName $ProfileName) {
            $result.applied = $true
            $script:PendingInputProfiles.Remove($UserName)
        } else {
            $result.deferred = $true
            $script:PendingInputProfiles[$UserName] = [ordered]@{ Profile = $ProfileName; SessionId = $SessionId; Until = (Get-Date).AddMinutes(10) }
        }
        Write-TcnLog 'info' ("Input profile '{0}' for '{1}' (session {2}): applied={3} deferred={4}." -f $ProfileName, $UserName, $SessionId, $result.applied, $result.deferred)
    } catch {
        $result.error = $_.Exception.Message
        Write-TcnLog 'warn' ("Input profile '{0}' for '{1}' failed: {2}" -f $ProfileName, $UserName, $result.error)
    }
    return $result
}

# Called from Invoke-TcnTick: apply profiles whose player has signed in since.
function Update-TcnPendingInputProfiles {
    foreach ($name in @($script:PendingInputProfiles.Keys)) {
        $p = $script:PendingInputProfiles[$name]
        if ((Get-Date) -gt $p.Until) {
            $script:PendingInputProfiles.Remove($name)
            Write-TcnLog 'warn' ("Input profile '{0}' for '{1}' dropped: the player did not sign in within 10 minutes." -f $p.Profile, $name)
            continue
        }
        try {
            if (Set-TcnInputProfileValues -UserName $name -ProfileName $p.Profile) {
                $script:PendingInputProfiles.Remove($name)
                Write-TcnLog 'info' ("Input profile '{0}' applied for '{1}' (session {2}) after sign-in." -f $p.Profile, $name, $p.SessionId)
            }
        } catch {
            $script:PendingInputProfiles.Remove($name)
            Write-TcnLog 'warn' ("Input profile '{0}' for '{1}' failed: {2}" -f $p.Profile, $name, $_.Exception.Message)
        }
    }
}

# -----------------------------------------------------------------------------
# Forced Windows tablet mode (agent 1.2, docs/TABLET_HANDHELD.md)
# -----------------------------------------------------------------------------
# Windows 10 has a real Tablet Mode: per user, ImmersiveShell TabletMode=1 and
# SignInMode=1 (use tablet mode at sign-in).
# Windows 11 (build 22000+) removed it. The nearest equivalent is the slate
# posture, HKLM ...\PriorityControl ConvertibleSlateMode=0, which Windows 11
# only acts on for touch-capable convertibles, plus touch settings it honours on
# any PC: touch-optimised taskbar (ExpandableTaskbar), item check boxes
# (AutoCheckSelect) and the touch keyboard auto-invoke and taskbar button.
# The machine value is saved before the first change and restored at teardown,
# at the next prepare without tablet mode, or at agent start-up when no player
# is signed in. Per-user values are removed at teardown, before the log-off.
# Nothing here throws: tablet mode must never break /session/prepare.
$script:Win11Build = 22000
$script:SlateKey = 'HKLM:\SYSTEM\CurrentControlSet\Control\PriorityControl'
$script:PendingTabletModes = @{}

function Get-TcnWindowsBuild {
    return [int][Environment]::OSVersion.Version.Build
}

function Get-TcnTabletModeStateFile {
    return (Join-Path $script:InstallDir 'tablet-mode.state.json')
}

# Values written into the player's hive (HKU\<SID>) for forced tablet mode.
function Get-TcnTabletModeUserValues {
    param([int]$Build)
    $adv = 'Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced'
    $values = @(
        @{ Key = $script:TabletTipSubKey; Name = 'EnableDesktopModeAutoInvoke'; Value = 1 },
        @{ Key = $script:TabletTipSubKey; Name = 'TipbandDesiredVisibility'; Value = 1 },
        @{ Key = $script:TabletTipSubKey; Name = 'TouchKeyboardTapInvoke'; Value = 2 }
    )
    if ($Build -ge $script:Win11Build) {
        $values += @{ Key = $adv; Name = 'ExpandableTaskbar'; Value = 1 }
        $values += @{ Key = $adv; Name = 'AutoCheckSelect'; Value = 1 }
    } else {
        $shell = 'Software\Microsoft\Windows\CurrentVersion\ImmersiveShell'
        $values += @{ Key = $shell; Name = 'TabletMode'; Value = 1 }
        $values += @{ Key = $shell; Name = 'SignInMode'; Value = 1 }
    }
    return $values
}

# $true when written or removed, $false when the player's hive is not loaded.
function Set-TcnTabletModeUserValues {
    param([string]$UserName, [bool]$Enable)
    $sid = Get-TcnUserSid $UserName
    if (-not $sid) { return $false }
    $hive = 'Registry::HKEY_USERS\' + $sid
    if (-not (Test-Path -LiteralPath $hive)) { return $false }
    foreach ($v in (Get-TcnTabletModeUserValues (Get-TcnWindowsBuild))) {
        $key = $hive + '\' + $v.Key
        if ($Enable) {
            if (-not (Test-Path -LiteralPath $key)) { $null = New-Item -Path $key -Force }
            $null = New-ItemProperty -LiteralPath $key -Name $v.Name -PropertyType DWord -Value $v.Value -Force
        } elseif (Test-Path -LiteralPath $key) {
            Remove-ItemProperty -LiteralPath $key -Name $v.Name -ErrorAction SilentlyContinue
        }
    }
    return $true
}

function Read-TcnTabletModeState {
    $f = Get-TcnTabletModeStateFile
    if (-not (Test-Path -LiteralPath $f)) { return $null }
    try { return ([IO.File]::ReadAllText($f) | ConvertFrom-Json) } catch { return $null }
}

# Enable: save the current ConvertibleSlateMode once, then set 0 (slate).
# Disable: put the saved value back (or delete the value if there was none).
function Set-TcnSlateMode {
    param([bool]$Enable)
    $r = [ordered]@{ changed = $false; value = $null; error = $null }
    try {
        $state = Read-TcnTabletModeState
        $props = Get-ItemProperty -LiteralPath $script:SlateKey -ErrorAction SilentlyContinue
        $cur = $null
        if ($props -and ($props.PSObject.Properties.Name -contains 'ConvertibleSlateMode')) { $cur = [int]$props.ConvertibleSlateMode }
        if ($Enable) {
            if (-not $state) {
                Write-TcnJsonFile -Path (Get-TcnTabletModeStateFile) -Object ([ordered]@{
                    convertibleSlateMode = $cur
                    savedAt              = ConvertTo-TcnIsoTime (Get-Date)
                })
            }
            if ($cur -ne 0) {
                $null = New-ItemProperty -LiteralPath $script:SlateKey -Name 'ConvertibleSlateMode' -PropertyType DWord -Value 0 -Force
                $r.changed = $true
            }
            $r.value = 0
        } elseif ($state) {
            $orig = $state.convertibleSlateMode
            if ($null -eq $orig) {
                Remove-ItemProperty -LiteralPath $script:SlateKey -Name 'ConvertibleSlateMode' -ErrorAction SilentlyContinue
            } elseif ($cur -ne [int]$orig) {
                $null = New-ItemProperty -LiteralPath $script:SlateKey -Name 'ConvertibleSlateMode' -PropertyType DWord -Value ([int]$orig) -Force
                $r.changed = $true
            }
            Remove-Item -LiteralPath (Get-TcnTabletModeStateFile) -Force -ErrorAction SilentlyContinue
            $r.value = $orig
        } else {
            $r.value = $cur
        }
    } catch {
        $r.error = $_.Exception.Message
        Write-TcnLog 'warn' ('ConvertibleSlateMode change failed: {0}' -f $r.error)
    }
    return $r
}

function Get-TcnTabletModeWarnings {
    param([int]$Build)
    $w = @()
    if ($Build -ge $script:Win11Build) {
        $w += 'Windows 11 has no Tablet Mode switch: the slate posture is set and touch settings (touch keyboard, touch taskbar, item check boxes) are applied for the player.'
        try {
            $chassis = @((Get-CimInstance -ClassName Win32_SystemEnclosure -ErrorAction Stop).ChassisTypes)
            $desktop = @(3, 4, 5, 6, 7, 15, 16, 35)
            if (@($chassis | Where-Object { $desktop -contains [int]$_ }).Count -gt 0) {
                $w += 'This PC reports a desktop chassis, so Windows 11 keeps the desktop taskbar layout; the touch settings still apply.'
            }
        } catch { }
    } else {
        $w += 'Windows 10 tablet mode is set for the player at sign-in (SignInMode); a shell that is already running may need a sign-out to switch.'
    }
    return $w
}

# Called by /session/prepare BEFORE the console switch, so the player's shell
# starts with the slate posture. Never throws.
function Set-TcnPlayerTabletMode {
    param([string]$UserName, $SessionId)
    $build = Get-TcnWindowsBuild
    $result = [ordered]@{
        requested = $true
        os        = $(if ($build -ge $script:Win11Build) { 'windows11' } else { 'windows10' })
        build     = $build
        applied   = $false
        deferred  = $false
        slateMode = $null
        warnings  = @(Get-TcnTabletModeWarnings $build)
        error     = $null
    }
    $result.slateMode = Set-TcnSlateMode -Enable $true
    try {
        if (Set-TcnTabletModeUserValues -UserName $UserName -Enable $true) {
            $result.applied = $true
            $script:PendingTabletModes.Remove($UserName)
        } else {
            $result.deferred = $true
            $script:PendingTabletModes[$UserName] = [ordered]@{ SessionId = $SessionId; Until = (Get-Date).AddMinutes(10) }
        }
    } catch {
        $result.error = $_.Exception.Message
    }
    Write-TcnLog 'info' ("Tablet mode for '{0}' (session {1}, {2} build {3}): applied={4} deferred={5} slate={6}{7}." -f $UserName, $SessionId, $result.os, $build, $result.applied, $result.deferred, $result.slateMode.value, $(if ($result.error) { ' error=' + $result.error } else { '' }))
    return $result
}

# Called from Invoke-TcnTick: write per-user values once the player signed in.
function Update-TcnPendingTabletModes {
    foreach ($name in @($script:PendingTabletModes.Keys)) {
        $p = $script:PendingTabletModes[$name]
        if ((Get-Date) -gt $p.Until) {
            $script:PendingTabletModes.Remove($name)
            Write-TcnLog 'warn' ("Tablet mode for '{0}' dropped: the player did not sign in within 10 minutes." -f $name)
            continue
        }
        try {
            if (Set-TcnTabletModeUserValues -UserName $name -Enable $true) {
                $script:PendingTabletModes.Remove($name)
                Write-TcnLog 'info' ("Tablet mode applied for '{0}' (session {1}) after sign-in." -f $name, $p.SessionId)
            }
        } catch {
            $script:PendingTabletModes.Remove($name)
            Write-TcnLog 'warn' ("Tablet mode for '{0}' failed: {1}" -f $name, $_.Exception.Message)
        }
    }
}

# Teardown (player still signed in) or a prepare without tablet mode.
function Reset-TcnTabletMode {
    param([string]$UserName, [bool]$WasForced)
    $script:PendingTabletModes.Remove($UserName)
    $r = [ordered]@{ userValuesRemoved = $false; slateMode = $null }
    if ($WasForced) {
        try { $r.userValuesRemoved = Set-TcnTabletModeUserValues -UserName $UserName -Enable $false } catch { Write-TcnLog 'warn' ("Could not remove tablet mode values for '{0}': {1}" -f $UserName, $_.Exception.Message) }
    }
    if (Read-TcnTabletModeState) { $r.slateMode = Set-TcnSlateMode -Enable $false }
    return $r
}

# -----------------------------------------------------------------------------
# Virtual display (agent 1.5, docs/VIRTUAL_DISPLAY.md)
# -----------------------------------------------------------------------------
# install-virtual-display.ps1 installs the driver and leaves its device off.
# /session/prepare with "virtualDisplay" writes the player's screen modes and
# turns the device on before the player signs in; teardown turns it off again.
# Sunshine is set to stream that display (output_name) and falls back to the
# normal one while it is off. The driver reads its modes only when the device
# starts. Its control pipe is open to every local user, so it is never used.
$script:VirtualDisplayHardwareId = 'Root\MttVDD'
$script:VirtualDisplayDir = Join-Path $env:ProgramFiles 'TcnicalPlay\VirtualDisplay'
$script:VirtualDisplayRegKey = 'HKLM:\SOFTWARE\MikeTheTech\VirtualDisplayDriver'
$script:VirtualDisplayMaxRequested = 20
# Windows (IddCx.dll) aborts the driver when it reports more than 100 modes, and
# then no monitor appears at all (measured on build 26300).
$script:VirtualDisplayMaxModes = 96
# Offered to everybody: Sunshine cannot use a size Windows does not offer.
$script:VirtualDisplaySizes = @(
    @(1920, 1080), @(1280, 720), @(1280, 800), @(1920, 1200), @(2560, 1440), @(3840, 2160), @(3440, 1440),
    @(2000, 1200), @(2160, 1440), @(2340, 1080), @(2400, 1080), @(2360, 1640), @(2388, 1668), @(2420, 1668),
    @(2560, 1600), @(2732, 2048), @(2752, 2064), @(2800, 1752), @(2880, 1800), @(2960, 1848)
)
# Most useful first: the end of the list is cut at the limit above.
$script:VirtualDisplayRates = @(60, 120, 90, 30, 144)

# Cheap enough for every heartbeat: the installer creates and removes this key.
function Test-TcnVirtualDisplayInstalled {
    return ($script:VirtualDisplayEnabled -and (Test-Path -LiteralPath $script:VirtualDisplayRegKey) -and (Test-Path -LiteralPath $script:VirtualDisplayDir))
}

function Get-TcnVirtualDisplayDevice {
    return (Get-PnpDevice -Class Display -ErrorAction SilentlyContinue | Where-Object { $_.HardwareID -contains $script:VirtualDisplayHardwareId } | Select-Object -First 1)
}

# The driver multiplies in 32 bits; larger products would wrap around. Odd
# sizes cannot be encoded.
function Test-TcnDisplayMode {
    param([long]$Width, [long]$Height, [long]$Hz)
    if ($Width -lt 640 -or $Width -gt 7680 -or $Height -lt 480 -or $Height -gt 7680) { return $false }
    if (($Width % 2) -ne 0 -or ($Height % 2) -ne 0 -or $Hz -lt 24 -or $Hz -gt 240) { return $false }
    return ((($Width * $Height * $Hz) -lt 4294967296) -and (($Hz * ($Height + 4) * ($Height + 4) + 1000) -lt 4294967296))
}

# The player's own modes first (the first one is the preferred mode), then the
# common rates for every size, up to the limit. Returns the modes and what was left out.
function Get-TcnDisplayModes {
    param($Requested)
    $seen = @{}
    $modes = New-Object Collections.ArrayList
    $skipped = New-Object Collections.ArrayList
    $sizes = New-Object Collections.ArrayList
    foreach ($m in @($Requested | Where-Object { $_ } | Select-Object -First $script:VirtualDisplayMaxRequested)) {
        $w = 0; $h = 0; $r = 0.0
        $ok = [int]::TryParse([string]$m.width, [ref]$w) -and [int]::TryParse([string]$m.height, [ref]$h)
        $ok = $ok -and [double]::TryParse([string]$m.refreshHz, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$r)
        $hz = 0
        if ($ok -and $r -ge 1 -and $r -le 1000) { $hz = [int][Math]::Round($r) }
        if (-not (Test-TcnDisplayMode $w $h $hz)) { $null = $skipped.Add(('{0}x{1}@{2}' -f $w, $h, $hz)); continue }
        $key = '{0}x{1}@{2}' -f $w, $h, $hz
        if (-not $seen[$key]) { $seen[$key] = $true; $null = $modes.Add(@($w, $h, $hz)) }
        $null = $sizes.Add(@($w, $h))
    }
    foreach ($hz in $script:VirtualDisplayRates) {
        foreach ($s in (@($sizes) + $script:VirtualDisplaySizes)) {
            if ($modes.Count -ge $script:VirtualDisplayMaxModes) { break }
            $key = '{0}x{1}@{2}' -f $s[0], $s[1], $hz
            if ($seen[$key] -or -not (Test-TcnDisplayMode $s[0] $s[1] $hz)) { continue }
            $seen[$key] = $true
            $null = $modes.Add(@($s[0], $s[1], $hz))
        }
    }
    return @{ Modes = @($modes); Skipped = @($skipped) }
}

# Numbers only, so nothing needs escaping.
function New-TcnDisplaySettings {
    param([object[]]$Modes)
    $x = New-Object Text.StringBuilder
    $null = $x.AppendLine('<?xml version="1.0" encoding="utf-8"?>')
    $null = $x.AppendLine('<!-- Written by the tcnical Play agent for every session; edits are lost. -->')
    $null = $x.AppendLine('<vdd_settings>')
    $null = $x.AppendLine('<monitors><count>1</count></monitors>')
    $null = $x.AppendLine('<gpu><friendlyname>default</friendlyname></gpu>')
    $null = $x.AppendLine('<resolutions>')
    foreach ($m in $Modes) { $null = $x.AppendLine(('<resolution><width>{0}</width><height>{1}</height><refresh_rate>{2}</refresh_rate></resolution>' -f $m[0], $m[1], $m[2])) }
    $null = $x.AppendLine('</resolutions>')
    $null = $x.AppendLine('<logging><SendLogsThroughPipe>false</SendLogsThroughPipe><logging>false</logging><debuglogging>false</debuglogging></logging>')
    $null = $x.AppendLine('<colour><SDR10bit>false</SDR10bit><HDRPlus>false</HDRPlus><ColourFormat>RGB</ColourFormat></colour>')
    $null = $x.AppendLine('<cursor><HardwareCursor>true</HardwareCursor><CursorMaxX>128</CursorMaxX><CursorMaxY>128</CursorMaxY><AlphaCursorSupport>true</AlphaCursorSupport><XorCursorSupportLevel>2</XorCursorSupportLevel></cursor>')
    $null = $x.AppendLine('<edid><CustomEdid>false</CustomEdid><CustomDisplayId>false</CustomDisplayId><PreventSpoof>false</PreventSpoof><EdidCeaOverride>false</EdidCeaOverride></edid>')
    $null = $x.AppendLine('<iddcx><D3D12SwapChain>true</D3D12SwapChain><VirtualI2c>false</VirtualI2c><StaticDesktopReencodeFrameCount>0</StaticDesktopReencodeFrameCount></iddcx>')
    $null = $x.AppendLine('</vdd_settings>')
    return $x.ToString()
}

# Never throws: without the virtual display the session streams the normal one.
function Enable-TcnVirtualDisplay {
    param($Requested, $SessionId)
    $r = [ordered]@{ enabled = $false; modes = 0; skipped = @(); error = $null }
    try {
        if (-not (Test-TcnVirtualDisplayInstalled)) { throw 'the virtual display is not installed on this PC, or is switched off in agent.config.json' }
        $dev = Get-TcnVirtualDisplayDevice
        if (-not $dev) { throw 'the virtual display device is missing; run install-virtual-display.ps1 -Action Install' }
        $list = Get-TcnDisplayModes $Requested
        $r.modes = $list.Modes.Count
        $r.skipped = $list.Skipped
        $xml = New-TcnDisplaySettings $list.Modes
        $file = Join-Path $script:VirtualDisplayDir 'vdd_settings.xml'
        $same = (Test-Path -LiteralPath $file) -and ([IO.File]::ReadAllText($file) -ceq $xml)
        $on = ([string]$dev.Status -eq 'OK')
        # A repeated prepare must not blank a running stream.
        if (-not ($on -and $same)) {
            if ($on) { $null = Disable-TcnVirtualDisplay }
            if (-not $same) { [IO.File]::WriteAllText($file, $xml, (New-Object Text.UTF8Encoding($false))) }
            Enable-PnpDevice -InstanceId $dev.InstanceId -Confirm:$false -ErrorAction Stop
            $deadline = (Get-Date).AddSeconds(8)
            do {
                Start-Sleep -Milliseconds 400
                $mon = @(Get-PnpDevice -Class Monitor -Status OK -ErrorAction SilentlyContinue | Where-Object { $_.InstanceId -like 'DISPLAY\MTT1337\*' })
            } while ($mon.Count -eq 0 -and (Get-Date) -lt $deadline)
            if ($mon.Count -eq 0) { throw 'Windows did not bring up the virtual monitor within 8 seconds' }
        }
        $r.enabled = $true
    } catch {
        $r.error = $_.Exception.Message
        $null = Disable-TcnVirtualDisplay
    }
    Write-TcnLog $(if ($r.enabled) { 'info' } else { 'warn' }) ('Virtual display for session {0}: enabled={1} modes={2}{3}{4}.' -f $SessionId, $r.enabled, $r.modes, $(if ($r.skipped.Count) { ' skipped=' + ($r.skipped -join ',') } else { '' }), $(if ($r.error) { ' error=' + $r.error } else { '' }))
    return $r
}

# $true when a display that was on has been turned off. Never throws.
function Disable-TcnVirtualDisplay {
    if (-not (Test-Path -LiteralPath $script:VirtualDisplayRegKey)) { return $false }
    try {
        $dev = Get-TcnVirtualDisplayDevice
        if (-not $dev -or [string]$dev.Problem -eq 'CM_PROB_DISABLED') { return $false }
        # The desktop compositor can hold the device for a moment.
        for ($try = 1; $true; $try++) {
            try { Disable-PnpDevice -InstanceId $dev.InstanceId -Confirm:$false -ErrorAction Stop; break }
            catch { if ($try -ge 3) { throw }; Start-Sleep -Seconds 1 }
        }
        Write-TcnLog 'info' 'Virtual display turned off.'
        return $true
    } catch {
        Write-TcnLog 'warn' ('Could not turn the virtual display off: {0}' -f $_.Exception.Message)
        return $false
    }
}

# -----------------------------------------------------------------------------
# HDR/SDR colour profiles (agent 1.6, docs/HDR_COLOR_PROFILES.md)
# -----------------------------------------------------------------------------
# What the PC can show is read from the EDID of every monitor Windows has, in
# the registry: that works from session 0 as SYSTEM, where the DisplayConfig
# API sees no desktop. HDR = the CTA-861 HDR static metadata block lists the
# SMPTE ST 2084 (PQ) transfer function. The older "advanced colour supported"
# flag is not used: it is also true for wide-gamut SDR screens (PC1's UGREEN
# dummy). The virtual display (MTT1337) is HDR10 capable whenever it is used.
# Nothing here switches HDR: Sunshine (dd_hdr_option = auto) does that when
# the stream starts, following the Moonlight client.
$script:VirtualMonitorPattern = 'DISPLAY\MTT1337\*'
$script:DisplayCapsTtlSeconds = 60
$script:DisplayCapsCache = $null
$script:ColorModes = @('auto', 'hdr', 'sdr')

# 50 * 2^(cv/32) nits (CTA-861-G 7.5.13), rounded.
function ConvertFrom-TcnLuminanceCode {
    param([int]$Code)
    if ($Code -le 0) { return $null }
    return [int][Math]::Round(50 * [Math]::Pow(2, $Code / 32.0))
}

# Pure: EDID bytes -> what the screen says about itself. Never throws; $null for
# anything that is not an EDID.
function ConvertFrom-TcnEdid {
    param([byte[]]$Bytes)
    if (-not $Bytes -or $Bytes.Length -lt 128) { return $null }
    $header = @(0x00, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x00)
    for ($i = 0; $i -lt 8; $i++) { if ($Bytes[$i] -ne $header[$i]) { return $null } }
    $r = [ordered]@{ name = $null; width = $null; height = $null; refreshHz = $null; hdr = $false; hlg = $false; bt2020 = $false; maxLuminance = $null; cta = $false }
    foreach ($off in 54, 72, 90, 108) {
        $clock = [int]$Bytes[$off] + 256 * [int]$Bytes[$off + 1]
        if ($clock -gt 0) {
            if ($null -ne $r.width) { continue }
            $hAct = [int]$Bytes[$off + 2] + 16 * ([int]$Bytes[$off + 4] -band 0xF0)
            $hBlank = [int]$Bytes[$off + 3] + 256 * ([int]$Bytes[$off + 4] -band 0x0F)
            $vAct = [int]$Bytes[$off + 5] + 16 * ([int]$Bytes[$off + 7] -band 0xF0)
            $vBlank = [int]$Bytes[$off + 6] + 256 * ([int]$Bytes[$off + 7] -band 0x0F)
            if ($hAct -gt 0 -and $vAct -gt 0) {
                $r.width = $hAct; $r.height = $vAct
                $r.refreshHz = [Math]::Round(($clock * 10000.0) / (($hAct + $hBlank) * ($vAct + $vBlank)), 2)
            }
        } elseif ($Bytes[$off + 3] -eq 0xFC) {
            $text = -join ($Bytes[($off + 5)..($off + 17)] | ForEach-Object { [char]$_ })
            $r.name = ($text -split "`n")[0].Trim()
        }
    }
    $count = [Math]::Min([int]$Bytes[126], [int][Math]::Floor($Bytes.Length / 128) - 1)
    for ($e = 1; $e -le $count; $e++) {
        $b = $e * 128
        if ($Bytes[$b] -ne 0x02) { continue }   # CTA-861 only; DisplayID HDR blocks are not read
        $r.cta = $true
        $end = [Math]::Min([int]$Bytes[$b + 2], 127)
        $p = 4
        while ($p -lt $end) {
            $tag = ([int]$Bytes[$b + $p] -shr 5) -band 0x07
            $len = [int]$Bytes[$b + $p] -band 0x1F
            if ($len -eq 0 -or ($p + $len) -ge 128) { break }
            if ($tag -eq 7 -and $len -ge 2) {
                $ext = [int]$Bytes[$b + $p + 1]
                if ($ext -eq 6 -and $len -ge 3) {
                    $eotf = [int]$Bytes[$b + $p + 2]
                    $r.hdr = (($eotf -band 0x04) -ne 0)
                    $r.hlg = (($eotf -band 0x08) -ne 0)
                    if ($len -ge 4) { $r.maxLuminance = ConvertFrom-TcnLuminanceCode ([int]$Bytes[$b + $p + 4]) }
                } elseif ($ext -eq 5 -and $len -ge 2) {
                    $r.bt2020 = (([int]$Bytes[$b + $p + 2] -band 0xE0) -ne 0)
                }
            }
            $p += $len + 1
        }
    }
    return $r
}

# Monitors Windows has now, with their EDID. Cached for a minute: GET /health runs on every heartbeat.
function Get-TcnDisplayCaps {
    param([switch]$Fresh)
    $now = Get-Date
    if (-not $Fresh -and $script:DisplayCapsCache -and ($now - $script:DisplayCapsCache.At).TotalSeconds -lt $script:DisplayCapsTtlSeconds) {
        return $script:DisplayCapsCache.Caps
    }
    $outputs = New-Object Collections.ArrayList
    $error1 = $null
    try {
        foreach ($m in @(Get-PnpDevice -Class Monitor -Status OK -ErrorAction SilentlyContinue)) {
            if (-not $m) { continue }
            $virtual = ([string]$m.InstanceId -like $script:VirtualMonitorPattern)
            $edid = $null
            try {
                $key = 'HKLM:\SYSTEM\CurrentControlSet\Enum\{0}\Device Parameters' -f $m.InstanceId
                $raw = (Get-ItemProperty -LiteralPath $key -Name EDID -ErrorAction Stop).EDID
                $edid = ConvertFrom-TcnEdid ([byte[]]$raw)
            } catch { $edid = $null }
            $null = $outputs.Add([ordered]@{
                    name         = $(if ($edid -and $edid.name) { $edid.name } else { [string]$m.FriendlyName })
                    virtual      = $virtual
                    edid         = ($null -ne $edid)
                    hdr          = $(if ($virtual) { $true } elseif ($edid) { [bool]$edid.hdr } else { $null })
                    bt2020       = $(if ($edid) { [bool]$edid.bt2020 } else { $null })
                    maxLuminance = $(if ($edid) { $edid.maxLuminance } else { $null })
                    width        = $(if ($edid) { $edid.width } else { $null })
                    height       = $(if ($edid) { $edid.height } else { $null })
                    refreshHz    = $(if ($edid) { $edid.refreshHz } else { $null })
                })
        }
    } catch { $error1 = $_.Exception.Message }
    $physical = @($outputs | Where-Object { -not $_.virtual })
    # true: a physical display can do HDR; false: none can (or there is none); null: unreadable.
    $hdrCapable = $null
    if (@($physical | Where-Object { $_.hdr -eq $true }).Count -gt 0) { $hdrCapable = $true }
    elseif (-not $error1 -and @($physical | Where-Object { $null -eq $_.hdr }).Count -eq 0) { $hdrCapable = $false }
    $caps = [ordered]@{
        hdrCapable     = $hdrCapable
        outputs        = @($outputs)
        virtualDisplay = [ordered]@{ installed = [bool](Test-TcnVirtualDisplayInstalled); hdr = [bool](Test-TcnVirtualDisplayInstalled) }
        error          = $error1
    }
    $script:DisplayCapsCache = @{ At = $now; Caps = $caps }
    return $caps
}

# Same rules as server/src/lib/colorProfile.js resolveColor(); agent/tests/color-profile.tests.ps1
# runs the same table as server/test/color-profiles.test.js.
function Resolve-TcnColor {
    param([string]$Mode, $ClientHdr, $HostHdr)
    if ($script:ColorModes -notcontains $Mode) { $Mode = 'auto' }
    if ($ClientHdr -isnot [bool]) { $ClientHdr = $null }
    if ($HostHdr -isnot [bool]) { $HostHdr = $null }
    $warnings = New-Object Collections.ArrayList
    $out = { param($e, $why) [ordered]@{ mode = $Mode; effective = $e; reason = $why; warnings = @($warnings) } }
    if ($Mode -eq 'sdr') { return (& $out 'sdr' 'chosen-sdr') }
    if ($HostHdr -eq $false) {
        if ($Mode -eq 'hdr' -or $ClientHdr -eq $true) { $null = $warnings.Add('host-sdr-only') }
        return (& $out 'sdr' 'host-sdr-only')
    }
    if ($Mode -eq 'hdr') {
        if ($ClientHdr -eq $false) { $null = $warnings.Add('hdr-unconfirmed') }
        if ($null -eq $HostHdr) { $null = $warnings.Add('host-unknown') }
        return (& $out 'hdr' $(if ($ClientHdr -eq $false) { 'hdr-unconfirmed' } else { 'chosen-hdr' }))
    }
    if ($ClientHdr -eq $true) {
        if ($null -eq $HostHdr) { $null = $warnings.Add('host-unknown') }
        return (& $out 'hdr' 'auto-hdr')
    }
    if ($ClientHdr -eq $false) { return (& $out 'sdr' 'client-sdr') }
    return (& $out 'follow-client' 'client-unknown')
}

# /session/prepare "colorProfile": checked against a fresh look at the PC. Never
# throws; changes nothing on the PC. The answer replaces the portal's guess.
function Invoke-TcnColorProfile {
    param($Requested, $DisplayResult, $SessionId)
    try {
        $caps = Get-TcnDisplayCaps -Fresh
        $virtualOn = [bool]($DisplayResult -and $DisplayResult.enabled)
        $hostHdr = $(if ($virtualOn) { $true } else { $caps.hdrCapable })
        $r = Resolve-TcnColor -Mode ([string](Get-TcnField $Requested 'mode')) -ClientHdr (Get-TcnField $Requested 'clientHdr') -HostHdr $hostHdr
        $r.hostHdr = $hostHdr
        $r.virtualDisplay = $virtualOn
        $r.outputs = @($caps.outputs | ForEach-Object { '{0}{1}' -f $_.name, $(if ($_.hdr) { ' (HDR)' } elseif ($_.hdr -eq $false) { ' (SDR)' } else { '' }) })
        # Advisory values for the player (game HDR calibration); not applied to Windows.
        foreach ($k in @(@('hdrPeakNits', 100, 10000), @('sdrWhiteNits', 80, 480))) {
            $v = Get-TcnField $Requested $k[0]
            if ($null -ne $v) {
                $n = 0
                if ([int]::TryParse([string]$v, [ref]$n) -and $n -ge $k[1] -and $n -le $k[2]) { $r[$k[0]] = $n } else { $r.warnings = @($r.warnings) + @('bad-' + $k[0]) }
            }
        }
        Write-TcnLog 'info' ('Colour profile for session {0}: mode={1} effective={2} reason={3} hostHdr={4}{5}.' -f $SessionId, $r.mode, $r.effective, $r.reason, $hostHdr, $(if ($r.warnings.Count) { ' warnings=' + ($r.warnings -join ',') } else { '' }))
        return $r
    } catch {
        Write-TcnLog 'warn' ('Colour profile for session {0} not checked: {1}' -f $SessionId, $_.Exception.Message)
        return $null
    }
}

function Invoke-TcnSessionPrepare {
    param($Body)
    $username = Assert-TcnUsername (Get-TcnField $Body 'username')
    $displayName = ConvertTo-TcnDisplayName (Get-TcnField $Body 'displayName') $username
    $sessionId = Get-TcnField $Body 'sessionId'
    if (-not (Test-TcnAdminConfigured)) {
        throw (New-TcnError 503 'ADMIN_NOT_CONFIGURED' 'admin.password is missing in agent.config.json; re-run install-agent.ps1.')
    }

    $users = Read-TcnUsers
    $entry = $users[$username]
    $local = Get-LocalUser -Name $username -ErrorAction SilentlyContinue
    if ($local) {
        if ((-not $entry) -and ($local.Description -ne $script:ManagedDescription)) {
            throw (New-TcnError 409 'USERNAME_TAKEN' "A local account '$username' exists that this agent did not create. Rename it or pick another username in the portal.")
        }
        if (Test-TcnLocalAdmin $username) {
            throw (New-TcnError 409 'USER_IS_ADMIN' "'$username' is a local administrator; players must be standard users.")
        }
    }

    $password = ''
    if ($entry -and $entry.password) {
        try { $password = Unprotect-TcnSecret $entry.password } catch { $password = '' }
    }
    if (-not $password) { $password = [TcnNative.Sig]::NewPassword(24) }
    $secure = ConvertTo-SecureString -String $password -AsPlainText -Force

    $created = $false
    if (-not $local) {
        $null = New-LocalUser -Name $username -Password $secure -FullName $displayName -Description $script:ManagedDescription `
            -PasswordNeverExpires -UserMayNotChangePassword -AccountNeverExpires
        $created = $true
        Write-TcnLog 'info' ("Created local player account '{0}' for session {1}." -f $username, $sessionId)
    } else {
        Set-LocalUser -Name $username -Password $secure -FullName $displayName -Description $script:ManagedDescription `
            -PasswordNeverExpires $true -UserMayChangePassword $false
        if (-not $local.Enabled) { Enable-LocalUser -Name $username }
    }
    Add-TcnGroupMember -Sid 'S-1-5-32-545' -UserName $username

    $now = ConvertTo-TcnIsoTime (Get-Date)
    $users[$username] = [ordered]@{
        displayName    = $displayName
        password       = Protect-TcnSecret $password
        createdAt      = $(if ($entry -and $entry.createdAt) { $entry.createdAt } else { $now })
        lastSessionId  = $sessionId
        lastPreparedAt = $now
        lastTeardownAt = $(if ($entry) { $entry.lastTeardownAt } else { '' })
        tabletMode     = [bool](Get-TcnField $Body 'tabletMode')
    }
    Write-TcnUsers $users

    # Optional (agent 1.2+): forced Windows tablet mode. The machine part goes
    # first so the player's shell starts with it; a prepare without it puts a
    # value left by an earlier session back.
    $tabletResult = $null
    if ([bool](Get-TcnField $Body 'tabletMode')) {
        $tabletResult = Set-TcnPlayerTabletMode -UserName $username -SessionId $sessionId
    } elseif (Read-TcnTabletModeState) {
        $null = Reset-TcnTabletMode -UserName $username -WasForced ([bool]($entry -and $entry.tabletMode))
    }

    # Optional (agent 1.5+): before the sign-in, so the player's desktop starts
    # with the display already there.
    $displayResult = $null
    $display = Get-TcnField $Body 'virtualDisplay'
    if ($display) { $displayResult = Enable-TcnVirtualDisplay -Requested (Get-TcnField $display 'modes') -SessionId $sessionId }
    else { $null = Disable-TcnVirtualDisplay }

    # Optional (agent 1.6+): after the virtual display, which changes what the PC can show.
    $colorResult = $null
    $color = Get-TcnField $Body 'colorProfile'
    if ($color) { $colorResult = Invoke-TcnColorProfile -Requested $color -DisplayResult $displayResult -SessionId $sessionId }

    $switch = Switch-TcnConsoleUser -UserName $username -Password $password -Users $users

    # Optional (agent 1.1+): tablet/handheld helpers for the player's account.
    $inputResult = $null
    $requestedProfile = [string](Get-TcnField $Body 'inputProfile')
    if ($requestedProfile) {
        if ($script:InputProfiles -contains $requestedProfile) {
            $inputResult = Set-TcnPlayerInputProfile -UserName $username -ProfileName $requestedProfile -SessionId $sessionId
        } else {
            Write-TcnLog 'warn' ("Ignoring unknown inputProfile '{0}' for session {1}." -f $requestedProfile, $sessionId)
        }
    }
    if ($tabletResult -and $tabletResult.applied) {
        try { $null = Set-TcnTabletModeUserValues -UserName $username -Enable $true } catch { }
    }

    return [ordered]@{
        ok           = $true
        username     = $username
        created      = $created
        switched     = [bool]$switch.switched
        activeUser   = $(if ($switch.activeUser) { $switch.activeUser } else { $null })
        inputProfile = $inputResult
        tabletMode   = $tabletResult
        virtualDisplay = $displayResult
        colorProfile = $colorResult
    }
}

function Invoke-TcnSessionTeardown {
    param($Body)
    $username = Assert-TcnUsername (Get-TcnField $Body 'username')
    $sessionId = Get-TcnField $Body 'sessionId'
    $users = Read-TcnUsers
    if (-not $users.ContainsKey($username)) {
        # Never log off or touch accounts this agent does not manage.
        Write-TcnLog 'warn' ("Teardown for unmanaged user '{0}' (session {1}) ignored." -f $username, $sessionId)
        return [ordered]@{ ok = $true; loggedOff = $false; managed = $false }
    }

    $null = Restore-TcnAdminAutoLogon
    $script:PendingAutoLogonRestore = $null
    $script:PendingInputProfiles.Remove($username)
    # Before the log-off: the player's hive is only loaded while signed in.
    $tabletReset = Reset-TcnTabletMode -UserName $username -WasForced ([bool]$users[$username].tabletMode)
    $users[$username].tabletMode = $false

    $loggedOff = $false
    foreach ($s in @([TcnNative.Wts]::Sessions() | Where-Object { $_.UserName -ieq $username })) {
        if ([TcnNative.Wts]::Logoff($s.SessionId, $false)) { $loggedOff = $true }
    }
    if ($loggedOff) {
        $deadline = (Get-Date).AddSeconds(20)
        while ((Get-Date) -lt $deadline) {
            $left = @([TcnNative.Wts]::Sessions() | Where-Object { $_.UserName -ieq $username })
            if ($left.Count -eq 0) { break }
            Start-Sleep -Milliseconds 500
        }
        Start-TcnAdminLockWindow 120
    }

    $displayOff = Disable-TcnVirtualDisplay

    if ($script:DisableBetweenSessions) {
        try { Disable-LocalUser -Name $username -ErrorAction Stop } catch { Write-TcnLog 'warn' ("Could not disable '{0}': {1}" -f $username, $_.Exception.Message) }
    }
    $users[$username].lastTeardownAt = ConvertTo-TcnIsoTime (Get-Date)
    Write-TcnUsers $users
    Write-TcnLog 'info' ("Teardown of '{0}' for session {1}: loggedOff={2}." -f $username, $sessionId, $loggedOff)
    return [ordered]@{ ok = $true; loggedOff = $loggedOff; tabletModeReset = $tabletReset; virtualDisplayOff = $displayOff }
}

# -----------------------------------------------------------------------------
# Sunshine (local HTTPS API on 47990, Basic auth, self-signed certificate)
# -----------------------------------------------------------------------------
$script:SunshineVersionCache = @{ Value = $null; At = [datetime]::MinValue }

function Test-TcnIPv4 {
    param([string]$Value)
    $ip = $null
    if (-not [Net.IPAddress]::TryParse($Value, [ref]$ip)) { return $false }
    return (($ip.AddressFamily -eq [Net.Sockets.AddressFamily]::InterNetwork) -and ($ip.ToString() -eq $Value))
}

# Sunshine 2026.x requires an X-CSRF-Token header on every state-changing call.
# Older builds have no /api/csrf-token (404/405): send no token then.
function Get-TcnSunshineCsrf {
    $r = Invoke-TcnSunshine -Method 'GET' -Path '/api/csrf-token'
    if ($r.Status -eq 404 -or $r.Status -eq 405) { return $null }
    $token = [string](Get-TcnField $r.Data 'csrf_token')
    if (-not $token) { throw (New-TcnError 502 'SUNSHINE_ERROR' ('GET /api/csrf-token returned HTTP {0} without a token.' -f $r.Status)) }
    return $token
}

function Invoke-TcnSunshine {
    param([string]$Method, [string]$Path, $Body = $null, [int]$TimeoutMs = 10000)
    if ((Test-TcnPlaceholder $script:SunshineUser) -or (Test-TcnPlaceholder $script:SunshinePassword)) {
        throw (New-TcnError 503 'SUNSHINE_NOT_CONFIGURED' 'sunshine.username / sunshine.password are not set in agent.config.json.')
    }
    $csrf = $null
    if ($Method -ne 'GET') { $csrf = Get-TcnSunshineCsrf }
    Enable-TcnModernTls
    $uri = $script:SunshineUrl.TrimEnd('/') + $Path
    $req = [Net.HttpWebRequest]::Create($uri)
    $req.Method = $Method
    $req.Timeout = $TimeoutMs
    $req.ReadWriteTimeout = $TimeoutMs
    $req.KeepAlive = $false
    $req.Accept = 'application/json'
    $req.ServerCertificateValidationCallback = [TcnNative.Tls]::Callback
    $pair = $script:SunshineUser + ':' + $script:SunshinePassword
    $req.Headers['Authorization'] = 'Basic ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($pair))
    if ($csrf) { $req.Headers['X-CSRF-Token'] = $csrf }
    if ($Method -ne 'GET') {
        $json = '{}'
        if ($null -ne $Body) { $json = ConvertTo-Json -InputObject $Body -Compress -Depth 4 }
        $bytes = [Text.Encoding]::UTF8.GetBytes($json)
        $req.ContentType = 'application/json'
        $req.ContentLength = $bytes.Length
        $stream = $req.GetRequestStream()
        try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Close() }
    }

    $resp = $null
    try {
        $resp = $req.GetResponse()
    } catch {
        $web = Get-TcnInnerException $_ ([Net.WebException])
        if ($web -and $web.Response) {
            $resp = $web.Response
        } else {
            $reason = if ($web) { $web.Message } else { $_.Exception.Message }
            throw (New-TcnError 502 'SUNSHINE_UNREACHABLE' ('Sunshine at {0} did not answer: {1}' -f $script:SunshineUrl, $reason))
        }
    }
    try {
        $status = [int]$resp.StatusCode
        $reader = New-Object IO.StreamReader($resp.GetResponseStream(), [Text.Encoding]::UTF8)
        $text = $reader.ReadToEnd()
    } finally {
        $resp.Close()
    }
    if ($status -eq 401 -or $status -eq 403) {
        throw (New-TcnError 502 'SUNSHINE_AUTH_FAILED' 'Sunshine rejected the configured username/password.')
    }
    $data = $null
    if ($text) { try { $data = $text | ConvertFrom-Json } catch { $data = $null } }
    return @{ Status = $status; Data = $data; Text = $text }
}

function Test-TcnSunshineStatusTrue {
    param($Result)
    if ($Result.Status -lt 200 -or $Result.Status -ge 300) { return $false }
    $flag = Get-TcnField $Result.Data 'status'
    return ([string]$flag -eq 'true')
}

function Test-TcnSunshineStatusFalse {
    param($Result)
    if ($Result.Status -lt 200 -or $Result.Status -ge 300) { return $true }
    $flag = Get-TcnField $Result.Data 'status'
    return ($null -ne $flag -and [string]$flag -eq 'false')
}

# Moonlight devices waiting for a PIN (Sunshine 2026.x), or $null when this
# Sunshine build has no pending list (then the PIN is posted without pairing_id).
function Get-TcnSunshinePendingPairings {
    $r = Invoke-TcnSunshine -Method 'GET' -Path '/api/pin'
    if ($r.Status -eq 404 -or $r.Status -eq 405) { return $null }
    if ($r.Status -lt 200 -or $r.Status -ge 300) {
        throw (New-TcnError 502 'SUNSHINE_ERROR' ('GET /api/pin returned HTTP {0}.' -f $r.Status))
    }
    $out = @()
    foreach ($p in @(Get-TcnField $r.Data 'pairings')) {
        if ($null -eq $p -or -not (Get-TcnField $p 'id')) { continue }
        $out += New-Object PSObject -Property @{ id = [string](Get-TcnField $p 'id'); name = [string](Get-TcnField $p 'name'); address = [string](Get-TcnField $p 'address') }
    }
    return , $out
}

# Which pending request a PIN belongs to: pairingId if given, else the one from
# the session's WireGuard address, else the only one. Mirrors
# pickPendingPairing() in server/src/adapters/sunshine.js.
function Select-TcnPendingPairing {
    param([object[]]$Pending, [string]$PairingId, [string]$PeerAddress)
    if ($Pending.Count -eq 0) { return $null }
    if ($PairingId) { return ($Pending | Where-Object { $_.id -eq $PairingId } | Select-Object -First 1) }
    if ($PeerAddress) { return ($Pending | Where-Object { $_.address -eq $PeerAddress } | Select-Object -Last 1) }
    if ($Pending.Count -eq 1) { return $Pending[0] }
    throw (New-TcnError 409 'MULTIPLE_PENDING_PAIRINGS' ('{0} devices are waiting to pair; cannot tell which one belongs to this session.' -f $Pending.Count))
}

function Get-TcnSunshineClients {
    $r = Invoke-TcnSunshine -Method 'GET' -Path '/api/clients/list'
    if ($r.Status -lt 200 -or $r.Status -ge 300) {
        throw (New-TcnError 502 'SUNSHINE_ERROR' ('GET /api/clients/list returned HTTP {0}.' -f $r.Status))
    }
    $list = Get-TcnField $r.Data 'named_certs'
    if ($null -eq $list) { $list = Get-TcnField $r.Data 'clients' }
    $out = @()
    foreach ($c in @($list)) {
        if ($null -eq $c) { continue }
        $out += New-Object PSObject -Property @{ uuid = [string](Get-TcnField $c 'uuid'); name = [string](Get-TcnField $c 'name') }
    }
    return $out
}

# Sunshine "channels" = Maximum Connected Clients (default 1). Co-op needs 2+.
# Read from sunshine.conf next to sunshine.exe (or sunshine.configPath).
$script:SunshineMaxClientsCache = @{ Value = 1; At = [datetime]::MinValue }
function Get-TcnSunshineMaxClients {
    param([string]$Exe)
    if (((Get-Date) - $script:SunshineMaxClientsCache.At).TotalMinutes -lt 5) { return $script:SunshineMaxClientsCache.Value }
    $value = 1
    try {
        $conf = $script:SunshineConfigPath
        if (-not $conf -and $Exe) { $conf = Join-Path (Split-Path -Parent $Exe) 'config\sunshine.conf' }
        if ($conf -and (Test-Path -LiteralPath $conf)) {
            foreach ($line in [IO.File]::ReadAllLines($conf)) {
                if ($line -match '^\s*channels\s*=\s*(\d+)\s*$') { $value = [int]$Matches[1] }
            }
        }
    } catch {
        Write-TcnLog 'warn' ('Could not read Sunshine channels: ' + $_.Exception.Message)
    }
    if ($value -lt 1) { $value = 1 }
    $script:SunshineMaxClientsCache = @{ Value = $value; At = (Get-Date) }
    return $value
}

function Get-TcnSunshineStatus {
    $proc = Get-Process -Name 'sunshine' -ErrorAction SilentlyContinue | Select-Object -First 1
    # The service wrapper can be "Running" while sunshine.exe crash-loops, so the
    # process is what counts.
    $running = ($null -ne $proc)
    if (((Get-Date) - $script:SunshineVersionCache.At).TotalMinutes -gt 10) {
        $version = $null
        $exe = $script:SunshineExe
        if (-not $exe -and $proc) { try { $exe = $proc.Path } catch { $exe = '' } }
        if (-not $exe) { $exe = Join-Path $env:ProgramFiles 'Sunshine\sunshine.exe' }
        if ($exe -and (Test-Path -LiteralPath $exe)) {
            $info = (Get-Item -LiteralPath $exe).VersionInfo
            $version = if ($info.ProductVersion) { $info.ProductVersion.Trim() } else { $info.FileVersion }
        }
        $script:SunshineVersionCache = @{ Value = $version; At = (Get-Date) }
        $script:SunshineExeResolved = $exe
    }
    return @{ running = [bool]$running; version = $script:SunshineVersionCache.Value; maxClients = (Get-TcnSunshineMaxClients -Exe $script:SunshineExeResolved) }
}

function Assert-TcnClientName {
    param($Value)
    $name = [string]$Value
    if ($name -notmatch '^[A-Za-z0-9._-]{1,64}$') {
        throw (New-TcnError 400 'INVALID_CLIENT_NAME' 'clientName must be 1-64 characters of A-Z, a-z, 0-9, dot, dash or underscore.')
    }
    return $name
}

# How long POST /api/pin may wait for Moonlight to finish the handshake.
$script:PinTimeoutMs = 30000

function Invoke-TcnSunshinePair {
    param($Body)
    $pin = [string](Get-TcnField $Body 'pin')
    if ($pin -notmatch '^\d{4}$') { throw (New-TcnError 400 'INVALID_PIN' 'pin must be the 4 digits Moonlight shows.') }
    $clientName = Assert-TcnClientName (Get-TcnField $Body 'clientName')
    $sessionId = Get-TcnField $Body 'sessionId'
    $wantedId = [string](Get-TcnField $Body 'pairingId')
    if ($wantedId -and $wantedId -notmatch '^[A-Za-z0-9-]{1,64}$') { throw (New-TcnError 400 'INVALID_PAIRING_ID' 'pairingId has an unexpected format.') }
    $peerAddress = [string](Get-TcnField $Body 'peerAddress')
    if ($peerAddress -and -not (Test-TcnIPv4 $peerAddress)) { throw (New-TcnError 400 'INVALID_PEER_ADDRESS' 'peerAddress must be an IPv4 address.') }

    # Sunshine 2026.x: Moonlight's request waits in GET /api/pin with a pairing_id,
    # and the PIN must name it. Wait briefly in case the PIN arrives just before
    # Moonlight's request lands.
    $body = [ordered]@{ pin = $pin; name = $clientName }
    $pending = Get-TcnSunshinePendingPairings
    if ($null -ne $pending) {
        $target = $null
        for ($i = 0; $i -lt 10; $i++) {
            $target = Select-TcnPendingPairing -Pending $pending -PairingId $wantedId -PeerAddress $peerAddress
            if ($target) { break }
            Start-Sleep -Milliseconds 1000
            $pending = Get-TcnSunshinePendingPairings
        }
        if (-not $target) {
            if ($wantedId) { throw (New-TcnError 409 'PAIRING_NOT_FOUND' 'That pairing request is no longer waiting in Sunshine.') }
            throw (New-TcnError 409 'NO_PENDING_PAIRING' 'No device of this session is waiting to pair. Select this PC in Moonlight so it shows a PIN, then submit that PIN.')
        }
        Write-TcnLog 'info' ("Pairing session {0}: pending request {1} from {2}." -f $sessionId, $target.id, $target.address)
        $body = [ordered]@{ pairing_id = $target.id; pin = $pin; name = $clientName }
    }

    # Sunshine answers only once Moonlight has finished the handshake. If the
    # Moonlight dialog was closed meanwhile, the request hangs: report that as
    # PAIRING_TIMEOUT (the user restarts pairing) instead of SUNSHINE_UNREACHABLE.
    try {
        $r = Invoke-TcnSunshine -Method 'POST' -Path '/api/pin' -Body $body -TimeoutMs $script:PinTimeoutMs
    } catch {
        $agentErr = Get-TcnInnerException $_ ([TcnNative.AgentHttpException])
        if ($agentErr -and $agentErr.Code -eq 'SUNSHINE_UNREACHABLE') {
            Write-TcnLog 'info' ("Sunshine did not finish pairing for session {0} within {1} s." -f $sessionId, [int]($script:PinTimeoutMs / 1000))
            throw (New-TcnError 409 'PAIRING_TIMEOUT' 'Moonlight did not finish pairing in time. In Moonlight, cancel, select this PC again and enter the new PIN.')
        }
        throw
    }
    if (-not (Test-TcnSunshineStatusTrue $r)) {
        $detail = ([string]$r.Text) -replace '\s+', ' '
        if ($detail.Length -gt 200) { $detail = $detail.Substring(0, 200) }
        Write-TcnLog 'info' ("Sunshine refused the PIN for session {0} (HTTP {1}): {2}" -f $sessionId, $r.Status, $detail)
        throw (New-TcnError 400 'PIN_REJECTED' 'Sunshine did not accept that PIN. Start pairing again in Moonlight and enter the new PIN.')
    }

    # Pairing finishes asynchronously; look the new client up by name.
    $clientUuid = $null
    for ($i = 0; $i -lt 10 -and -not $clientUuid; $i++) {
        try {
            $match = @(Get-TcnSunshineClients | Where-Object { $_.name -eq $clientName }) | Select-Object -Last 1
            if ($match -and $match.uuid) { $clientUuid = $match.uuid }
        } catch { }
        if (-not $clientUuid) { Start-Sleep -Milliseconds 1000 }
    }
    Write-TcnLog 'info' ("Paired Sunshine client '{0}' for session {1} (uuid {2})." -f $clientName, $sessionId, $clientUuid)
    return [ordered]@{ ok = $true; clientUuid = $clientUuid }
}

function Invoke-TcnSunshineUnpair {
    param($Body)
    $mode = [string](Get-TcnField $Body 'mode')
    if (-not $mode) { $mode = 'session-client' }
    if (@('session-client', 'all', 'client') -notcontains $mode) { throw (New-TcnError 400 'INVALID_MODE' 'mode must be "session-client", "all" or "client".') }
    $clientUuid = [string](Get-TcnField $Body 'clientUuid')
    $clientName = [string](Get-TcnField $Body 'clientName')
    $sessionId = Get-TcnField $Body 'sessionId'
    if ($mode -eq 'client' -and -not $clientUuid -and -not $clientName) {
        throw (New-TcnError 400 'CLIENT_REQUIRED' 'mode "client" needs clientUuid or clientName.')
    }

    $clients = @(Get-TcnSunshineClients)
    if ($mode -eq 'all') {
        if ($clients.Count -gt 0) {
            $r = Invoke-TcnSunshine -Method 'POST' -Path '/api/clients/unpair-all' -Body @{}
            if (Test-TcnSunshineStatusFalse $r) { throw (New-TcnError 502 'SUNSHINE_ERROR' 'Sunshine refused unpair-all.') }
        }
        Write-TcnLog 'info' ("Unpaired all {0} Sunshine clients (session {1})." -f $clients.Count, $sessionId)
        return [ordered]@{ ok = $true; removed = $clients.Count }
    }

    $targets = @()
    foreach ($c in $clients) {
        if (-not $c.uuid) { continue }
        $isSession = ($clientUuid -and $c.uuid -eq $clientUuid) -or ($clientName -and $c.name -eq $clientName)
        # mode "client" (co-op participant): never sweep others, the session owner may be streaming.
        $isStale = ($mode -ne 'client') -and $script:RemoveStaleClients -and $script:ClientPrefix -and $c.name.StartsWith($script:ClientPrefix)
        if ($isSession -or $isStale) { $targets += $c }
    }
    $removed = 0
    foreach ($t in $targets) {
        $r = Invoke-TcnSunshine -Method 'POST' -Path '/api/clients/unpair' -Body ([ordered]@{ uuid = $t.uuid })
        if (Test-TcnSunshineStatusFalse $r) { throw (New-TcnError 502 'SUNSHINE_ERROR' ("Sunshine refused to unpair client '{0}'." -f $t.name)) }
        $removed++
    }
    Write-TcnLog 'info' ("Unpaired {0} Sunshine client(s) for session {1} (mode {2})." -f $removed, $sessionId, $mode)
    return [ordered]@{ ok = $true; removed = $removed }
}

function Invoke-TcnSunshineCloseApp {
    param($Body)
    $r = Invoke-TcnSunshine -Method 'POST' -Path '/api/apps/close' -Body @{}
    if ($r.Status -lt 200 -or $r.Status -ge 300) {
        throw (New-TcnError 502 'SUNSHINE_ERROR' ('POST /api/apps/close returned HTTP {0}.' -f $r.Status))
    }
    # status:false only means nothing was running.
    return [ordered]@{ ok = $true }
}

# -----------------------------------------------------------------------------
# Sunshine apps (agent 1.4): one-tap Moonlight entries for installed launchers
# -----------------------------------------------------------------------------
# Kind:
#   app       Sunshine starts and tracks the program ("cmd"). Closing it in the
#             stream ends the stream; quitting in Moonlight closes it.
#   launcher  Started "detached", because these programs hand over to a copy that
#             is already running, restart themselves after an update or hide in the
#             tray. A tracked start would end the stream at that moment. The undo
#             command closes them when the app is quit in Moonlight.
#   store     Like launcher, for a Store app started through explorer.exe, whose
#             exit code and process say nothing about the app.
# Same: an existing entry whose command matches starts the same program, so no
# second one is added. Anchored at the end: entries for single games stay apart.
# ImageSuffix: raise it when the tile picture changes. Moonlight keeps pictures per
# app, and a new file name makes Sunshine give the app a new id.
$script:AppCatalog = @(
    @{ Id = 'xbox'; Name = 'Xbox'; Kind = 'store'; Aliases = @('Xbox App'); ImageSuffix = '-2'
       Package = 'Microsoft.GamingApp'; AppId = 'Microsoft.Xbox.App'
       Kill = @('XboxPcApp.exe', 'XboxPcAppCE.exe', 'XboxPcAppFT.exe', 'XboxPcTray.exe'); Same = 'Microsoft\.GamingApp_[^!]+![^\s"]+"?\s*$|TcnXboxMode\.exe|^"?xbox:/*"?\s*$' },
    @{ Id = 'playnite'; Name = 'Playnite'; Kind = 'app'; Aliases = @('Playnite Fullscreen'); Arguments = ''
       Paths = @('%ProgramFiles%\Playnite\Playnite.FullscreenApp.exe', '%ProgramFiles(x86)%\Playnite\Playnite.FullscreenApp.exe', '%SystemDrive%\Playnite\Playnite.FullscreenApp.exe')
       PerUser = 'AppData\Local\Playnite\Playnite.FullscreenApp.exe'
       Same = 'Playnite\.(FullscreenApp|DesktopApp)\.exe"?(\s+--startfullscreen)?\s*$' },
    @{ Id = 'retroarch'; Name = 'RetroArch'; Kind = 'app'; Aliases = @(); Arguments = '-f'
       Paths = @('%SystemDrive%\RetroArch-Win64\retroarch.exe', '%SystemDrive%\RetroArch\retroarch.exe', '%ProgramFiles%\RetroArch\retroarch.exe', '%ProgramFiles%\RetroArch-Win64\retroarch.exe')
       PerUser = 'AppData\Roaming\RetroArch\retroarch.exe'
       Same = 'retroarch\.exe"?(\s+(-f|--fullscreen))?\s*$' },
    @{ Id = 'epic'; Name = 'Epic Games Launcher'; Kind = 'launcher'; Aliases = @('Epic Games', 'Epic')
       Paths = @('%ProgramFiles(x86)%\Epic Games\Launcher\Portal\Binaries\Win64\EpicGamesLauncher.exe', '%ProgramFiles%\Epic Games\Launcher\Portal\Binaries\Win64\EpicGamesLauncher.exe', '%ProgramFiles(x86)%\Epic Games\Launcher\Portal\Binaries\Win32\EpicGamesLauncher.exe')
       Kill = @('EpicGamesLauncher.exe'); Same = 'EpicGamesLauncher\.exe"?\s*$|^"?com\.epicgames\.launcher:/*"?\s*$' },
    @{ Id = 'gog'; Name = 'GOG Galaxy'; Kind = 'launcher'; Aliases = @('GOG')
       Paths = @('%ProgramFiles(x86)%\GOG Galaxy\GalaxyClient.exe', '%ProgramFiles%\GOG Galaxy\GalaxyClient.exe')
       Kill = @('GalaxyClient.exe'); Same = 'GalaxyClient\.exe"?\s*$' },
    @{ Id = 'ea'; Name = 'EA app'; Kind = 'launcher'; Aliases = @('EA', 'EA Desktop')
       Paths = @('%ProgramFiles%\Electronic Arts\EA Desktop\EA Desktop\EALauncher.exe')
       Kill = @('EADesktop.exe', 'EALauncher.exe'); Same = '(EALauncher|EADesktop)\.exe"?\s*$' },
    @{ Id = 'ubisoft'; Name = 'Ubisoft Connect'; Kind = 'launcher'; Aliases = @('Ubisoft')
       Paths = @('%ProgramFiles(x86)%\Ubisoft\Ubisoft Game Launcher\UbisoftConnect.exe', '%ProgramFiles%\Ubisoft\Ubisoft Game Launcher\UbisoftConnect.exe')
       Kill = @('UbisoftConnect.exe', 'upc.exe'); Same = 'UbisoftConnect\.exe"?\s*$' }
)

# Xbox mode (Windows 11 gaming full screen experience) for the Xbox tile. Built on
# the PC by Install-TcnXboxModeHelper, started by Sunshine as the player:
#   on   make Xbox the player's home app, enter Xbox mode; if Windows refuses or
#        has no Xbox mode, open the normal Xbox app
#   off  back to the desktop, at most 5 s (Sunshine waits for it)
# Only the player's own registry values change. API: gamingexperience.h (SDK 26100).
# Log: %LOCALAPPDATA%\TcnicalPlay\xbox-mode.log
$script:XboxModeVersion = '1.0.0.0'
$script:XboxModeSource = @'
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.Win32;

[assembly: AssemblyTitle("tcnical Play Xbox mode")]
[assembly: AssemblyFileVersion("@VERSION@")]

static class TcnXboxMode
{
    const string Api = "api-ms-win-gaming-experience-l1-1-0.dll";
    const string Aumid = "Microsoft.GamingApp_8wekyb3d8bbwe!Microsoft.Xbox.App";
    const string ConfigKey = @"Software\Microsoft\Windows\CurrentVersion\GamingConfiguration";

    [DllImport(Api, ExactSpelling = true)] static extern int IsGamingFullScreenExperienceSupported();
    [DllImport(Api, ExactSpelling = true)] static extern int IsGamingFullScreenExperienceActive();
    [DllImport(Api, ExactSpelling = true)] static extern int CanSetGamingFullScreenExperience();
    [DllImport(Api, ExactSpelling = true)] static extern int SetGamingFullScreenExperience(int active);

    static string logFile;

    static void Log(string text)
    {
        try { File.AppendAllText(logFile, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " " + text + "\r\n"); } catch (Exception) { }
    }

    static bool Ask(Func<int> call)
    {
        try { return call() != 0; } catch (Exception) { return false; }
    }

    static bool WaitFor(Func<bool> test, int ms)
    {
        Stopwatch clock = Stopwatch.StartNew();
        while (!test())
        {
            if (clock.ElapsedMilliseconds >= ms) return false;
            Thread.Sleep(200);
        }
        return true;
    }

    // The call can sit behind a Windows prompt, so never wait for it without a limit.
    static void Switch(int on, int ms)
    {
        Thread t = new Thread(delegate()
        {
            try { Log("switch " + on + " -> 0x" + SetGamingFullScreenExperience(on).ToString("X8")); }
            catch (Exception e) { Log("switch " + on + " failed: " + e.Message); }
        });
        t.IsBackground = true;
        t.Start();
        if (!t.Join(ms)) Log("switch " + on + " still waiting after " + ms + " ms");
    }

    static void SkipPrompt(params string[] names)
    {
        using (RegistryKey k = Registry.CurrentUser.CreateSubKey(ConfigKey + @"\SystemDialogResults"))
        {
            foreach (string n in names) k.SetValue(n, 1, RegistryValueKind.DWord);
        }
    }

    static void OpenApp()
    {
        Log("opening the Xbox app");
        Process.Start("explorer.exe", @"shell:AppsFolder\" + Aumid);
    }

    static bool AppRunning()
    {
        return Process.GetProcessesByName("XboxPcApp").Length > 0;
    }

    static void On()
    {
        if (!Ask(IsGamingFullScreenExperienceSupported)) { Log("this Windows has no Xbox mode"); OpenApp(); return; }
        if (!Ask(IsGamingFullScreenExperienceActive))
        {
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey(ConfigKey))
            {
                string home = k.GetValue("GamingHomeApp") as string;
                if (String.IsNullOrEmpty(home)) { k.SetValue("GamingHomeApp", Aumid); Log("home app set to Xbox"); }
                else Log("home app: " + home);
            }
            SkipPrompt("EnterGamingPostureConfirmation_NoReboot");
            Log("can set: " + WaitFor(delegate() { return Ask(CanSetGamingFullScreenExperience); }, 5000));
            Switch(1, 15000);
        }
        bool active = WaitFor(delegate() { return Ask(IsGamingFullScreenExperienceActive); }, 10000);
        Log("active: " + active);
        // Windows opens the home app itself.
        if (!active || !WaitFor(AppRunning, 10000)) OpenApp();
    }

    static void Off()
    {
        if (!Ask(IsGamingFullScreenExperienceActive)) return;
        SkipPrompt("ExitGamingPostureConfirmation", "ExitGamingPostureConfirmation_Minimal");
        Switch(0, 3000);
        Log("left: " + WaitFor(delegate() { return !Ask(IsGamingFullScreenExperienceActive); }, 2000));
    }

    static int Main(string[] args)
    {
        try
        {
            string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "TcnicalPlay");
            Directory.CreateDirectory(dir);
            logFile = Path.Combine(dir, "xbox-mode.log");
            string mode = args.Length > 0 ? args[0] : "";
            if (mode == "on") { try { File.Delete(logFile); } catch (Exception) { } On(); }
            else if (mode == "off") Off();
            else return 2;
            return 0;
        }
        catch (Exception e)
        {
            Log("failed: " + e.Message);
            if (args.Length > 0 && args[0] == "on") { try { OpenApp(); } catch (Exception) { } }
            return 1;
        }
    }
}
'@

# Into Program Files: players can start it but not replace it, and the agent's own
# folder is closed to them. Returns the path, or '' (then the tile opens the app).
function Install-TcnXboxModeHelper {
    $path = $script:XboxModeExe
    try {
        if ((Test-Path -LiteralPath $path) -and ((Get-Item -LiteralPath $path).VersionInfo.FileVersion -eq $script:XboxModeVersion)) { return $path }
        $dir = Split-Path -Parent $path
        if (-not (Test-Path -LiteralPath $dir)) { $null = New-Item -ItemType Directory -Path $dir -Force }
        $new = Join-Path $dir 'TcnXboxMode.new.exe'
        Remove-Item -LiteralPath $new -Force -ErrorAction SilentlyContinue
        Add-Type -TypeDefinition $script:XboxModeSource.Replace('@VERSION@', $script:XboxModeVersion) -OutputAssembly $new -OutputType WindowsApplication
        Move-Item -LiteralPath $new -Destination $path -Force
        return $path
    } catch {
        Write-TcnLog 'warn' ('Xbox mode helper not built, the Xbox tile opens the normal app: {0}' -f $_.Exception.Message)
        return ''
    }
}

# Order-independent text form, to tell an untouched entry from an edited one.
# Sunshine sorts the keys when it saves.
function ConvertTo-TcnCanonical {
    param($Value)
    if ($null -eq $Value) { return 'null' }
    if ($Value -is [string]) { return ('"' + $Value.Replace('\', '\\').Replace('"', '\"') + '"') }
    if ($Value -is [bool]) { return $Value.ToString().ToLowerInvariant() }
    if ($Value -is [Collections.IDictionary]) {
        $pairs = foreach ($k in @($Value.Keys | Sort-Object)) { '"{0}":{1}' -f $k, (ConvertTo-TcnCanonical $Value[$k]) }
        return ('{' + (@($pairs) -join ',') + '}')
    }
    if ($Value -is [Collections.IEnumerable]) {
        $items = foreach ($v in $Value) { ConvertTo-TcnCanonical $v }
        return ('[' + (@($items) -join ',') + ']')
    }
    if ($Value -is [System.Management.Automation.PSCustomObject]) {
        $pairs = foreach ($p in @($Value.PSObject.Properties | Sort-Object -Property Name)) { '"{0}":{1}' -f $p.Name, (ConvertTo-TcnCanonical $p.Value) }
        return ('{' + (@($pairs) -join ',') + '}')
    }
    return [string]$Value
}

function Read-TcnAppxInfo {
    param([string]$InstallLocation, [string]$AppId)
    $info = @{ AppId = $AppId; Executable = ''; Icon = '' }
    $xml = New-Object Xml.XmlDocument
    $xml.Load((Join-Path $InstallLocation 'AppxManifest.xml'))
    $apps = @($xml.SelectNodes("//*[local-name()='Application']"))
    $app = $apps | Where-Object { $_.GetAttribute('Id') -eq $AppId } | Select-Object -First 1
    if (-not $app) { $app = $apps | Select-Object -First 1 }
    if (-not $app) { return $info }
    $info.AppId = $app.GetAttribute('Id')
    $exe = $app.GetAttribute('Executable')
    if ($exe) { $info.Executable = $exe.Split('\')[-1] }
    $visual = $app.SelectSingleNode("*[local-name()='VisualElements']")
    # The app list icon fills its picture; the 150x150 tile has a wide empty border.
    foreach ($name in @('Square44x44Logo', 'Square150x150Logo')) {
        $logo = if ($visual) { $visual.GetAttribute($name) } else { '' }
        if (-not $logo -or $info.Icon) { continue }
        $file = Join-Path $InstallLocation $logo
        # Assets\Logo.png is stored as Logo.scale-200.png and so on.
        $icon = Get-ChildItem -Path (Join-Path (Split-Path -Parent $file) ([IO.Path]::GetFileNameWithoutExtension($file) + '*.png')) -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -notmatch 'contrast|altform' } | Sort-Object -Property Length | Select-Object -Last 1
        if ($icon) { $info.Icon = $icon.FullName }
    }
    return $info
}

# State: installed, absent, or unknown (could not be checked: change nothing).
function Find-TcnApp {
    param($Def)
    $r = @{ State = 'absent'; Path = ''; Target = ''; Icon = ''; Kill = @($Def.Kill | Where-Object { $_ }); Note = '' }
    if ($Def.Kind -eq 'store') {
        try {
            $pkg = @(Get-AppxPackage -AllUsers -Name $Def.Package -ErrorAction Stop) | Sort-Object -Property { [version]$_.Version } | Select-Object -Last 1
        } catch {
            $r.State = 'unknown'; $r.Note = 'Store packages could not be read: ' + $_.Exception.Message
            return $r
        }
        if (-not $pkg) { return $r }
        $info = @{ AppId = $Def.AppId; Executable = ''; Icon = '' }
        try { $info = Read-TcnAppxInfo -InstallLocation $pkg.InstallLocation -AppId $Def.AppId } catch { $r.Note = 'app manifest not readable, using defaults' }
        $r.State = 'installed'
        $r.Target = 'shell:AppsFolder\{0}!{1}' -f $pkg.PackageFamilyName, $info.AppId
        $r.Icon = $info.Icon
        if ($info.Executable -like 'Xbox*.exe' -and $r.Kill -notcontains $info.Executable) { $r.Kill += $info.Executable }
        return $r
    }
    $candidates = @($Def.Paths)
    $override = [string](Get-TcnSetting $script:AppPaths $Def.Id '')
    if ($override) { $candidates = @($override) }
    foreach ($c in $candidates) {
        $full = [Environment]::ExpandEnvironmentVariables($c)
        if (Test-Path -LiteralPath $full -PathType Leaf) { $r.State = 'installed'; $r.Path = $full; return $r }
    }
    if ($Def.PerUser -and -not $override) {
        $own = Get-ChildItem -Path (Join-Path $env:SystemDrive ('\Users\*\' + $Def.PerUser)) -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($own) { $r.Note = 'installed in one Windows profile only, other players cannot start it; install it for all users' }
    }
    return $r
}

function New-TcnAppEntry {
    param($Def, $Found, [string]$Image, [string]$XboxMode = '')
    $e = [ordered]@{ name = $Def.Name }
    if ($Image) { $e['image-path'] = $Image }
    if ($Def.Kind -eq 'app') {
        $e['cmd'] = ('"{0}" {1}' -f $Found.Path, $Def.Arguments).Trim()
        $e['working-dir'] = Split-Path -Parent $Found.Path
        $e['auto-detach'] = $true
        $e['wait-all'] = $true
        return $e
    }
    $useMode = ($Def.Id -eq 'xbox' -and $XboxMode)
    $start = if ($useMode) { '"{0}" on' -f $XboxMode } elseif ($Def.Kind -eq 'store') { 'explorer.exe ' + $Found.Target } else { '"{0}"' -f $Found.Path }
    $e['detached'] = @($start)
    $names = @($Found.Kill | ForEach-Object { '/IM ' + $_ }) -join ' '
    $undo = @([ordered]@{ do = ''; undo = ('taskkill.exe /F /T ' + $names) })
    # Sunshine runs undo commands last to first: leave Xbox mode, then close the app.
    if ($useMode) { $undo += [ordered]@{ do = ''; undo = ('"{0}" off' -f $XboxMode) } }
    $e['prep-cmd'] = $undo
    return $e
}

# The part of an icon worth showing, as fractions of its size, and the colour of
# the plate behind the logo if it has one (then the tile takes that colour and
# the logo alone is measured). Works on a small copy: GetPixel is slow.
function Get-TcnIconArea {
    param($Icon)
    $n = 128
    $area = @{ X = 0.0; Y = 0.0; Size = 1.0; Plate = $null }
    $small = New-Object Drawing.Bitmap($n, $n)
    $g = [Drawing.Graphics]::FromImage($small)
    try { $g.DrawImage($Icon, (New-Object Drawing.Rectangle(0, 0, $n, $n))) } finally { $g.Dispose() }
    try {
        $px = New-Object 'object[,]' $n, $n
        for ($y = 0; $y -lt $n; $y++) { for ($x = 0; $x -lt $n; $x++) { $px[$x, $y] = $small.GetPixel($x, $y) } }
        foreach ($pass in 1, 2) {
            $l = $n; $t = $n; $r = -1; $b = -1
            for ($y = 0; $y -lt $n; $y++) {
                for ($x = 0; $x -lt $n; $x++) {
                    $c = $px[$x, $y]
                    if ($c.A -lt 40) { continue }
                    if ($area.Plate) {
                        $p = $area.Plate
                        if (([Math]::Abs($c.R - $p.R) + [Math]::Abs($c.G - $p.G) + [Math]::Abs($c.B - $p.B)) -lt 60) { continue }
                    }
                    if ($x -lt $l) { $l = $x }; if ($x -gt $r) { $r = $x }
                    if ($y -lt $t) { $t = $y }; if ($y -gt $b) { $b = $y }
                }
            }
            if ($r -lt 0) { return $area }
            # A square around the middle, so nothing is stretched.
            $size = [Math]::Max($r - $l, $b - $t) + 1
            $area.Size = $size / $n
            $area.X = (($l + $r + 1 - $size) / 2) / $n
            $area.Y = (($t + $b + 1 - $size) / 2) / $n
            if ($pass -eq 2) { break }
            # A plate: solid and the same colour near all four corners. A round logo
            # is transparent there.
            $in = [int]($size * 0.1)
            $corners = @($px[($l + $in), ($t + $in)], $px[($r - $in), ($t + $in)], $px[($l + $in), ($b - $in)], $px[($r - $in), ($b - $in)])
            $first = $corners[0]
            $same = @($corners | Where-Object { $_.A -gt 250 -and ([Math]::Abs($_.R - $first.R) + [Math]::Abs($_.G - $first.G) + [Math]::Abs($_.B - $first.B)) -lt 12 })
            if ($same.Count -lt 4) { break }
            $area.Plate = $first
        }
        return $area
    } finally { $small.Dispose() }
}

# 600x800 tile for Moonlight: the program's own icon and its name. Returns '' on
# any failure; Sunshine then shows its default box.
function New-TcnAppImage {
    param($Def, $Found, [string]$Path)
    if (Test-Path -LiteralPath $Path) { return $Path }
    $bmp = $null; $g = $null; $icon = $null; $handle = [IntPtr]::Zero
    try {
        Add-Type -AssemblyName System.Drawing
        if ($Found.Icon) {
            $icon = New-Object Drawing.Bitmap($Found.Icon)
        } elseif ($Found.Path) {
            $handle = [TcnNative.Icons]::Extract($Found.Path, 256)
            if ($handle -ne [IntPtr]::Zero) { $icon = ([Drawing.Icon]::FromHandle($handle)).ToBitmap() }
        }
        if (-not $icon) { return '' }
        $bmp = New-Object Drawing.Bitmap(600, 800)
        $g = [Drawing.Graphics]::FromImage($bmp)
        $g.InterpolationMode = [Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g.TextRenderingHint = [Drawing.Text.TextRenderingHint]::AntiAlias
        $area = Get-TcnIconArea $icon
        $back = if ($area.Plate) { $area.Plate } else { [Drawing.Color]::FromArgb(24, 27, 34) }
        $g.Clear($back)
        $from = New-Object Drawing.RectangleF(($area.X * $icon.Width), ($area.Y * $icon.Height), ($area.Size * $icon.Width), ($area.Size * $icon.Height))
        $g.DrawImage($icon, (New-Object Drawing.RectangleF(172, 200, 256, 256)), $from, [Drawing.GraphicsUnit]::Pixel)
        $ink = if ($back.GetBrightness() -gt 0.6) { [Drawing.Brushes]::Black } else { [Drawing.Brushes]::White }
        $font = New-Object Drawing.Font('Segoe UI', 38, [Drawing.FontStyle]::Bold, [Drawing.GraphicsUnit]::Pixel)
        $fmt = New-Object Drawing.StringFormat
        $fmt.Alignment = [Drawing.StringAlignment]::Center
        $g.DrawString($Def.Name, $font, $ink, (New-Object Drawing.RectangleF(30, 540, 540, 120)), $fmt)
        $dir = Split-Path -Parent $Path
        if (-not (Test-Path -LiteralPath $dir)) { $null = New-Item -ItemType Directory -Path $dir -Force }
        $bmp.Save($Path + '.tmp', [Drawing.Imaging.ImageFormat]::Png)
        Move-Item -LiteralPath ($Path + '.tmp') -Destination $Path -Force
        return $Path
    } catch {
        Write-TcnLog 'warn' ('No tile for {0}: {1}' -f $Def.Name, $_.Exception.Message)
        return ''
    } finally {
        if ($g) { $g.Dispose() }
        if ($bmp) { $bmp.Dispose() }
        if ($icon) { $icon.Dispose() }
        if ($handle -ne [IntPtr]::Zero) { $null = [TcnNative.Icons]::DestroyIcon($handle) }
    }
}

function Get-TcnSunshineApps {
    $r = Invoke-TcnSunshine -Method 'GET' -Path '/api/apps'
    # An empty list is fine, a missing one is not.
    $prop = if ($r.Data) { $r.Data.PSObject.Properties['apps'] } else { $null }
    if ($r.Status -ne 200 -or $null -eq $prop) { throw (New-TcnError 502 'SUNSHINE_ERROR' ('GET /api/apps returned HTTP {0} without an app list.' -f $r.Status)) }
    return , @($prop.Value | Where-Object { $_ })
}

# Entries this agent wrote: id -> canonical text. An entry that no longer matches
# was edited by somebody and is theirs from then on.
function Read-TcnAppState {
    $map = @{}
    if (Test-Path -LiteralPath $script:AppStateFile) {
        $raw = [IO.File]::ReadAllText($script:AppStateFile) | ConvertFrom-Json
        $apps = Get-TcnField $raw 'apps'
        if ($apps) { foreach ($p in @($apps.PSObject.Properties)) { $map[$p.Name] = [string]$p.Value } }
    }
    return $map
}

function Find-TcnAppIndex {
    param([object[]]$Apps, [string]$Canonical)
    for ($i = 0; $i -lt $Apps.Count; $i++) { if ((ConvertTo-TcnCanonical $Apps[$i]) -ceq $Canonical) { return $i } }
    return -1
}

function Find-TcnSameApp {
    param($Def, [object[]]$Apps)
    $names = @($Def.Name) + @($Def.Aliases)
    foreach ($a in $Apps) {
        if ($names -contains [string](Get-TcnField $a 'name')) { return $a }
        foreach ($c in (@(Get-TcnField $a 'cmd') + @(Get-TcnField $a 'detached'))) {
            if ($c -and ([string]$c -match $Def.Same)) { return $a }
        }
    }
    return $null
}

# What to do for one launcher. Action: add, update, remove, forget or none.
function Get-TcnAppDecision {
    param($Def, $Found, $Entry, [object[]]$Apps, [string]$Recorded, [bool]$Excluded)
    if ($Found.State -eq 'unknown') { return @{ Action = 'none'; Reason = $Found.Note } }
    $ours = ($Recorded -and (Find-TcnAppIndex -Apps $Apps -Canonical $Recorded) -ge 0)
    if ($Excluded -or $Found.State -eq 'absent') {
        $why = if ($Excluded) { 'excluded in agent.config.json' } elseif ($Found.Note) { $Found.Note } else { 'not installed' }
        if ($ours) { return @{ Action = 'remove'; Reason = $why } }
        if ($Recorded) { return @{ Action = 'forget'; Reason = $why } }
        return @{ Action = 'none'; Reason = $why }
    }
    if ($ours) {
        if ((ConvertTo-TcnCanonical $Entry) -ceq $Recorded) { return @{ Action = 'none'; Reason = 'up to date' } }
        return @{ Action = 'update'; Reason = 'definition changed' }
    }
    $same = Find-TcnSameApp -Def $Def -Apps $Apps
    if ($same) { return @{ Action = 'none'; Reason = ("kept your own entry '{0}'" -f (Get-TcnField $same 'name')) } }
    if ($Recorded) { return @{ Action = 'none'; Reason = 'deleted in Sunshine, not added again' } }
    return @{ Action = 'add'; Reason = 'installed' }
}

# Saving an app makes Sunshine reload its list and forget the running app, so
# never while somebody plays. Sunshine binds these UDP ports only while streaming.
function Test-TcnAppsBusy {
    if ($script:PendingAutoLogonRestore) { return $true }
    $user = [string](Get-TcnConsoleUser).UserName
    if ($user -and (Read-TcnUsers).ContainsKey($user)) { return $true }
    $ports = @(Get-NetUDPEndpoint -ErrorAction SilentlyContinue | Where-Object { @(47998, 47999, 48000) -contains [int]$_.LocalPort })
    return ($ports.Count -gt 0)
}

function Invoke-TcnAppSync {
    param([switch]$Preview)
    $state = Read-TcnAppState
    $results = @()
    foreach ($def in $script:AppCatalog) {
        $excluded = ($script:AppExclude -contains $def.Id)
        $found = Find-TcnApp $def
        $image = Join-Path $script:AppImageDir ($def.Id + $def.ImageSuffix + '.png')
        if (-not $Preview -and -not $excluded -and $found.State -eq 'installed') { $image = New-TcnAppImage -Def $def -Found $found -Path $image }
        # A tile that could not be made must not look like a change in the preview.
        if ($Preview -and $state[$def.Id] -and -not (Test-Path -LiteralPath $image)) { $image = '' }
        $entry = $null
        if ($found.State -eq 'installed') { 
            $mode = ''
            if ($def.Id -eq 'xbox' -and $script:AppXboxMode) { $mode = if ($Preview) { $script:XboxModeExe } else { Install-TcnXboxModeHelper } }
            $entry = New-TcnAppEntry -Def $def -Found $found -Image $image -XboxMode $mode
        }
        $apps = Get-TcnSunshineApps
        $recorded = [string]$state[$def.Id]
        $d = Get-TcnAppDecision -Def $def -Found $found -Entry $entry -Apps $apps -Recorded $recorded -Excluded $excluded
        $results += New-Object PSObject -Property @{ id = $def.Id; name = $def.Name; action = $d.Action; reason = $d.Reason }
        if ($Preview -or $d.Action -eq 'none') { continue }

        if ($d.Action -ne 'forget') {
            if (Test-TcnAppsBusy) { throw (New-TcnError 409 'SUNSHINE_BUSY' 'Somebody is playing; the app list was not changed.') }
            $index = -1
            if ($recorded) { $index = Find-TcnAppIndex -Apps $apps -Canonical $recorded }
            if ($d.Action -eq 'remove') {
                $r = Invoke-TcnSunshine -Method 'DELETE' -Path ('/api/apps/{0}' -f $index)
            } else {
                $body = [ordered]@{ index = $index }
                foreach ($k in @($entry.Keys)) { $body[$k] = $entry[$k] }
                $r = Invoke-TcnSunshine -Method 'POST' -Path '/api/apps' -Body $body
            }
            if (-not (Test-TcnSunshineStatusTrue $r)) { throw (New-TcnError 502 'SUNSHINE_ERROR' ('Sunshine refused to {0} {1} (HTTP {2}).' -f $d.Action, $def.Name, $r.Status)) }
        }
        if ($d.Action -eq 'add' -or $d.Action -eq 'update') { $state[$def.Id] = ConvertTo-TcnCanonical $entry } else { $state.Remove($def.Id) }
        Write-TcnJsonFile -Path $script:AppStateFile -Object ([ordered]@{ apps = $state })
        Write-TcnLog 'info' ('Sunshine app {0}: {1} ({2}).' -f $def.Name, $d.Action, $d.Reason)
    }
    return , $results
}

# Runs on the tick: once after the agent starts, as soon as nobody is playing.
$script:AppSyncAt = $null
$script:AppSyncAttempts = 0
function Update-TcnAppsWhenIdle {
    if (-not $script:AppSyncAt -or (Get-Date) -lt $script:AppSyncAt) { return }
    $script:AppSyncAt = (Get-Date).AddSeconds(60)
    if (Test-TcnAppsBusy) { return }
    $script:AppSyncAttempts++
    try {
        $null = Invoke-TcnAppSync
        $script:AppSyncAt = $null
    } catch {
        if ($script:AppSyncAttempts -ge 10) { $script:AppSyncAt = $null }
        Write-TcnLog 'warn' ('Sunshine app sync failed (attempt {0} of 10): {1}' -f $script:AppSyncAttempts, $_.Exception.Message)
    }
}

# -----------------------------------------------------------------------------
# Power: visible notice, then Stop-Computer / Restart-Computer -Force
# -----------------------------------------------------------------------------
$script:PendingPower = $null

function Send-TcnNotice {
    param([string]$Message, [int]$Seconds)
    if (-not $script:ShowPowerNotice) { return }
    $msgExe = Join-Path $env:SystemRoot 'System32\msg.exe'
    if (-not (Test-Path -LiteralPath $msgExe)) { return }
    $clean = ($Message -replace '["\r\n]', ' ').Trim()
    $time = [Math]::Max(10, [Math]::Min($Seconds, 3600))
    try {
        $null = Start-Process -FilePath $msgExe -ArgumentList @('*', "/TIME:$time", ('"{0}"' -f $clean)) -WindowStyle Hidden -PassThru
    } catch {
        Write-TcnLog 'warn' ('Could not show power notice: {0}' -f $_.Exception.Message)
    }
}

function Invoke-TcnPowerSchedule {
    param($Body, [string]$Action)
    $delay = 60
    $rawDelay = Get-TcnField $Body 'delaySeconds'
    if ($null -ne $rawDelay) {
        $parsed = 0
        if (-not [int]::TryParse([string]$rawDelay, [ref]$parsed)) { throw (New-TcnError 400 'INVALID_DELAY' 'delaySeconds must be a whole number.') }
        $delay = $parsed
    }
    $delay = [Math]::Max(0, [Math]::Min($delay, $script:MaxPowerDelay))
    $message = ConvertTo-TcnDisplayName (Get-TcnField $Body 'message') ('tcnical Play: this PC will {0}.' -f $(if ($Action -eq 'restart') { 'restart' } else { 'shut down' }))
    if ($message.Length -gt 255) { $message = $message.Substring(0, 255) }

    $at = (Get-Date).AddSeconds($delay)
    $script:PendingPower = @{ Action = $Action; At = $at; Message = $message }
    $minutes = [Math]::Ceiling($delay / 60.0)
    Send-TcnNotice -Message ('{0} ({1} in about {2} min)' -f $message, $Action, $minutes) -Seconds $delay
    Write-TcnLog 'info' ('Scheduled {0} at {1}.' -f $Action, (ConvertTo-TcnIsoTime $at))
    return [ordered]@{ ok = $true; scheduledAt = (ConvertTo-TcnIsoTime $at) }
}

function Invoke-TcnPowerShutdown { param($Body) return (Invoke-TcnPowerSchedule -Body $Body -Action 'shutdown') }

function Invoke-TcnPowerRestart { param($Body) return (Invoke-TcnPowerSchedule -Body $Body -Action 'restart') }

function Invoke-TcnPowerCancel {
    param($Body)
    $had = ($null -ne $script:PendingPower)
    if ($had) {
        Write-TcnLog 'info' ('Cancelled pending {0}.' -f $script:PendingPower.Action)
        $script:PendingPower = $null
        Send-TcnNotice -Message 'tcnical Play: the scheduled shutdown was cancelled.' -Seconds 15
    }
    return [ordered]@{ ok = $true; cancelled = $had }
}

# -----------------------------------------------------------------------------
# Health
# -----------------------------------------------------------------------------
function Invoke-TcnHealth {
    param($Body)
    $console = Get-TcnConsoleUser
    $activeUser = $null
    $idle = $null
    if ($console.UserName) {
        $activeUser = $console.UserName
        $i = [TcnNative.Wts]::IdleSeconds($console.SessionId)
        if ($i -ge 0) { $idle = $i }
    }
    $sun = Get-TcnSunshineStatus
    $pending = $null
    if ($script:PendingPower) {
        $pending = [ordered]@{ action = $script:PendingPower.Action; scheduledAt = (ConvertTo-TcnIsoTime $script:PendingPower.At) }
    }
    return [ordered]@{
        ok              = $true
        hostname        = $env:COMPUTERNAME
        version         = $AgentVersion
        uptimeSeconds   = [long][Math]::Floor(((Get-Date) - $script:BootTime).TotalSeconds)
        sunshine        = [ordered]@{ running = $sun.running; version = $sun.version; maxClients = $sun.maxClients }
        activeUser      = $activeUser
        idleSeconds     = $idle
        pendingShutdown = $pending
        capabilities    = @('input-profile', 'tablet-mode', 'coop', 'color-profile') + @(if (Test-TcnVirtualDisplayInstalled) { 'virtual-display' })
        display         = $(try { Get-TcnDisplayCaps } catch { [ordered]@{ hdrCapable = $null; outputs = @(); error = $_.Exception.Message } })
    }
}

# -----------------------------------------------------------------------------
# HTTP plumbing
# -----------------------------------------------------------------------------
$script:Nonces = @{}

function Assert-TcnAuthorized {
    param($Request, [byte[]]$BodyBytes, [string]$Path)
    $remote = $Request.RemoteEndPoint.Address
    if ($remote.IsIPv4MappedToIPv6) { $remote = $remote.MapToIPv4() }
    $remoteText = $remote.ToString()
    if (-not [Net.IPAddress]::IsLoopback($remote) -and ($script:AllowedRemotes -notcontains $remoteText)) {
        throw (New-TcnError 403 'FORBIDDEN_SOURCE' ('Requests from {0} are not allowed.' -f $remoteText))
    }

    $ts = $Request.Headers['X-Tcnical-Timestamp']
    $nonce = $Request.Headers['X-Tcnical-Nonce']
    $sig = $Request.Headers['X-Tcnical-Signature']
    if (-not $ts -or -not $nonce -or -not $sig) { throw (New-TcnError 401 'MISSING_SIGNATURE' 'X-Tcnical-Timestamp, X-Tcnical-Nonce and X-Tcnical-Signature are required.') }
    if ($ts -notmatch '^\d{1,12}$') { throw (New-TcnError 401 'BAD_TIMESTAMP' 'X-Tcnical-Timestamp must be unix seconds.') }
    if ($nonce.Length -gt 128 -or $nonce -notmatch '^[A-Za-z0-9_\-+/=]+$') { throw (New-TcnError 401 'BAD_NONCE' 'X-Tcnical-Nonce is malformed.') }

    $now = Get-TcnUnixNow
    if ([Math]::Abs($now - [long]$ts) -gt $script:ClockSkew) {
        throw (New-TcnError 401 'CLOCK_SKEW' ('Timestamp is more than {0} s away from this PC''s clock; check time sync.' -f $script:ClockSkew))
    }
    $canonical = [TcnNative.Sig]::Canonical($Request.HttpMethod, $Path, $ts, $nonce, $BodyBytes)
    $expected = [TcnNative.Sig]::HmacHex($script:AgentSecret, $canonical)
    if (-not [TcnNative.Sig]::FixedTimeEquals($expected, $sig.ToLowerInvariant())) {
        throw (New-TcnError 401 'BAD_SIGNATURE' 'Signature mismatch (wrong agent secret?).')
    }

    $keep = 2 * $script:ClockSkew + 5
    foreach ($k in @($script:Nonces.Keys)) { if (($now - $script:Nonces[$k]) -gt $keep) { $script:Nonces.Remove($k) } }
    if ($script:Nonces.ContainsKey($nonce)) { throw (New-TcnError 401 'REPLAYED_NONCE' 'This nonce was already used.') }
    $script:Nonces[$nonce] = $now
}

function Read-TcnBody {
    param($Request)
    if ($Request.ContentLength64 -gt $script:MaxBodyBytes) { throw (New-TcnError 413 'BODY_TOO_LARGE' 'Request body is too large.') }
    if (-not $Request.HasEntityBody) { return , ([byte[]]@()) }
    $ms = New-Object IO.MemoryStream
    try {
        $buf = New-Object byte[] 8192
        while ($true) {
            $n = $Request.InputStream.Read($buf, 0, $buf.Length)
            if ($n -le 0) { break }
            $ms.Write($buf, 0, $n)
            if ($ms.Length -gt $script:MaxBodyBytes) { throw (New-TcnError 413 'BODY_TOO_LARGE' 'Request body is too large.') }
        }
        return , $ms.ToArray()
    } finally {
        $ms.Dispose()
    }
}

function Send-TcnJson {
    param($Context, [int]$Status, $Body)
    $json = ConvertTo-Json -InputObject $Body -Depth 6 -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    $res = $Context.Response
    try {
        $res.StatusCode = $Status
        $res.ContentType = 'application/json; charset=utf-8'
        $res.AddHeader('Cache-Control', 'no-store')
        $res.ContentLength64 = $bytes.Length
        $res.OutputStream.Write($bytes, 0, $bytes.Length)
    } finally {
        try { $res.OutputStream.Close() } catch { }
        try { $res.Close() } catch { }
    }
}

function Invoke-TcnRequest {
    param($Context)
    $started = Get-Date
    $req = $Context.Request
    $method = $req.HttpMethod.ToUpperInvariant()
    $path = $req.RawUrl.Split('?')[0]
    $remote = $req.RemoteEndPoint.Address.ToString()
    $status = 200
    $code = ''
    try {
        $bodyBytes = [byte[]](Read-TcnBody $req)
        Assert-TcnAuthorized -Request $req -BodyBytes $bodyBytes -Path $path

        $handler = $script:Routes["$method $path"]
        if (-not $handler) {
            $known = @($script:Routes.Keys | Where-Object { $_.Split(' ')[1] -eq $path })
            if ($known.Count -gt 0) { throw (New-TcnError 405 'METHOD_NOT_ALLOWED' "$method is not allowed on $path.") }
            throw (New-TcnError 404 'NOT_FOUND' "No agent endpoint $method $path.")
        }

        $body = $null
        if ($bodyBytes.Length -gt 0) {
            try { $body = [Text.Encoding]::UTF8.GetString($bodyBytes) | ConvertFrom-Json }
            catch { throw (New-TcnError 400 'INVALID_JSON' 'Request body is not valid JSON.') }
        }
        $result = & $handler $body
        # Defensive: a stray pipeline value must never change the response shape.
        if ($result -is [array]) { $result = $result[-1] }
        Send-TcnJson -Context $Context -Status 200 -Body $result
    } catch {
        $agentErr = Get-TcnInnerException $_ ([TcnNative.AgentHttpException])
        if ($agentErr) {
            $status = $agentErr.Status
            $code = $agentErr.Code
            $message = $agentErr.Message
        } else {
            $status = 500
            $code = 'AGENT_ERROR'
            $message = $_.Exception.Message
            Write-TcnLog 'error' ('{0} {1} failed: {2} {3}' -f $method, $path, $_.Exception.Message, $_.ScriptStackTrace)
        }
        try { Send-TcnJson -Context $Context -Status $status -Body ([ordered]@{ ok = $false; error = $code; message = $message }) } catch { }
    }
    $ms = [int]((Get-Date) - $started).TotalMilliseconds
    $level = if ($status -ge 500) { 'error' } elseif ($status -ge 400) { 'warn' } else { 'info' }
    if ($path -ne '/health' -or $status -ne 200) {
        Write-TcnLog $level ('{0} {1} from {2} -> {3} {4} ({5} ms)' -f $method, $path, $remote, $status, $code, $ms)
    }
}

function Invoke-TcnTick {
    # 1. Scheduled shutdown / restart.
    if ($script:PendingPower -and ((Get-Date) -ge $script:PendingPower.At)) {
        $action = $script:PendingPower.Action
        $script:PendingPower = $null
        Write-TcnLog 'info' ('Executing scheduled {0} now.' -f $action)
        if ($action -eq 'restart') { Restart-Computer -Force } else { Stop-Computer -Force }
        return
    }

    $console = $null
    # 2. Point auto-logon back at the admin once the player's session exists.
    if ($script:PendingAutoLogonRestore) {
        $console = Get-TcnConsoleUser
        if (($console.UserName -ieq $script:PendingAutoLogonRestore.UserName) -or ((Get-Date) -gt $script:PendingAutoLogonRestore.Until)) {
            $null = Restore-TcnAdminAutoLogon
            Write-TcnLog 'info' ("Auto-logon restored to '{0}' (console user: '{1}')." -f $script:AdminUser, $console.UserName)
            $script:PendingAutoLogonRestore = $null
        }
    }

    # 3. Lock the admin "parking" session after teardown or boot if the logon task did not.
    if ((Get-Date) -lt $script:LockAdminUntil) {
        if (-not $console) { $console = Get-TcnConsoleUser }
        if (($console.UserName -ieq $script:AdminUser) -and ((Get-Date) - $script:LastLockAttempt).TotalSeconds -ge 10) {
            if (Test-TcnConsoleLocked $console.SessionId) {
                $script:LockAdminUntil = [datetime]::MinValue
            } elseif ($script:LockAttempts -ge $script:MaxLockAttempts) {
                # Something unlocks it again at once: stop instead of flashing the
                # lock screen every 10 s until the window ends.
                Write-TcnLog 'warn' ('Admin console session is still unlocked after {0} lock requests; giving up until the next boot or teardown.' -f $script:LockAttempts)
                $script:LockAdminUntil = [datetime]::MinValue
            } else {
                $script:LastLockAttempt = Get-Date
                $script:LockAttempts++
                if (Request-TcnAdminLock) { Write-TcnLog 'info' 'Requested lock of the admin console session.' }
            }
        }
    }

    # 4. Input profiles waiting for the player's sign-in (tablet & handheld mode).
    if ($script:PendingInputProfiles.Count -gt 0) { Update-TcnPendingInputProfiles }

    # 5. Forced tablet mode waiting for the player's sign-in.
    if ($script:PendingTabletModes.Count -gt 0) { Update-TcnPendingTabletModes }

    # 6. Installed launchers into Sunshine's app list, once per agent start.
    Update-TcnAppsWhenIdle
}

function Start-TcnAgent {
    $mutex = New-Object Threading.Mutex($false, 'Global\TcnicalPlayAgent')
    if (-not $mutex.WaitOne(0)) {
        Write-TcnLog 'info' 'Another agent instance is already running; exiting.'
        return
    }
    try {
        if (Test-TcnPlaceholder $script:AgentSecret) { throw 'agentSecret is not set in agent.config.json (still YOUR_AGENT_SECRET).' }
        if ($script:AgentSecret.Length -lt 32) { Write-TcnLog 'warn' 'agentSecret is shorter than 32 characters; use openssl rand -hex 32.' }
        if ($script:AllowedRemotes.Count -eq 0) { Write-TcnLog 'warn' 'allowedRemoteAddresses is empty: only loopback requests will be accepted.' }
        if (-not (Test-TcnAdminConfigured)) { Write-TcnLog 'warn' 'admin.password not set: /session/prepare will answer 503.' }
        try { Protect-TcnConfigFile } catch { Write-TcnLog 'warn' ('Could not encrypt config secrets: {0}' -f $_.Exception.Message) }

        $script:BootTime = (Get-CimInstance -ClassName Win32_OperatingSystem).LastBootUpTime
        if (((Get-Date) - $script:BootTime).TotalSeconds -lt 600) { Start-TcnAdminLockWindow 180 }

        # A crash or reboot between prepare and teardown can leave the slate
        # posture on; put it back when no managed player holds the console.
        if (Read-TcnTabletModeState) {
            $console = Get-TcnConsoleUser
            if (-not (Read-TcnUsers).ContainsKey([string]$console.UserName)) {
                $r = Set-TcnSlateMode -Enable $false
                Write-TcnLog 'info' ('Restored ConvertibleSlateMode={0} left by an earlier tablet-mode session.' -f $r.value)
            }
        }

        # Same for a virtual display left on.
        if (-not (Read-TcnUsers).ContainsKey([string](Get-TcnConsoleUser).UserName)) { $null = Disable-TcnVirtualDisplay }

        # After Sunshine had time to start.
        if ($script:AppsEnabled) { $script:AppSyncAt = (Get-Date).AddSeconds(30) }

        $listener = New-Object Net.HttpListener
        $listener.Prefixes.Add($script:Prefix)
        $listener.IgnoreWriteExceptions = $true
        $listener.Start()
        Write-TcnLog 'info' ('tcnical Play agent {0} listening on {1} (allowed: {2}).' -f $AgentVersion, $script:Prefix, ($script:AllowedRemotes -join ', '))

        $pending = $null
        try {
            while ($script:Running) {
                if ($null -eq $pending) { $pending = $listener.BeginGetContext($null, $null) }
                if ($pending.AsyncWaitHandle.WaitOne(1000)) {
                    $ctx = $null
                    try { $ctx = $listener.EndGetContext($pending) }
                    catch { Write-TcnLog 'warn' ('Accept failed: {0}' -f $_.Exception.Message) }
                    finally { $pending = $null }
                    if ($ctx) { Invoke-TcnRequest $ctx }
                }
                try { Invoke-TcnTick } catch { Write-TcnLog 'error' ('Tick failed: {0}' -f $_.Exception.Message) }
            }
        } finally {
            $listener.Stop()
            $listener.Close()
        }
    } finally {
        $mutex.ReleaseMutex()
        $mutex.Dispose()
    }
}

# -----------------------------------------------------------------------------
# Self test (used by install-agent.ps1 for verification)
# -----------------------------------------------------------------------------
function Invoke-TcnSignedLocalRequest {
    param([string]$Method, [string]$Path, [string]$Body = '')
    $ts = [string](Get-TcnUnixNow)
    $nonce = [TcnNative.Sig]::RandomToken(16)
    $bytes = [Text.Encoding]::UTF8.GetBytes($Body)
    $sig = [TcnNative.Sig]::HmacHex($script:AgentSecret, [TcnNative.Sig]::Canonical($Method, $Path, $ts, $nonce, $bytes))
    $req = [Net.HttpWebRequest]::Create(('http://127.0.0.1:{0}{1}' -f $script:Port, $Path))
    $req.Method = $Method
    $req.Timeout = 8000
    $req.Headers['X-Tcnical-Timestamp'] = $ts
    $req.Headers['X-Tcnical-Nonce'] = $nonce
    $req.Headers['X-Tcnical-Signature'] = $sig
    if ($Method -ne 'GET') {
        $req.ContentType = 'application/json'
        $req.ContentLength = $bytes.Length
        $s = $req.GetRequestStream()
        try { $s.Write($bytes, 0, $bytes.Length) } finally { $s.Close() }
    }
    $resp = $null
    try { $resp = $req.GetResponse() } catch {
        $web = Get-TcnInnerException $_ ([Net.WebException])
        if ($web -and $web.Response) { $resp = $web.Response } else { throw }
    }
    try {
        $reader = New-Object IO.StreamReader($resp.GetResponseStream(), [Text.Encoding]::UTF8)
        return @{ Status = [int]$resp.StatusCode; Text = $reader.ReadToEnd() }
    } finally { $resp.Close() }
}

function Invoke-TcnSelfTest {
    $failures = 0
    $report = {
        param([bool]$Ok, [string]$Name, [string]$Detail)
        $tag = if ($Ok) { 'PASS' } else { 'FAIL' }
        Write-Host ('[{0}] {1}{2}' -f $tag, $Name, $(if ($Detail) { ' - ' + $Detail } else { '' }))
        if (-not $Ok) { $script:SelfTestFailures++ }
    }
    $script:SelfTestFailures = 0
    $warn = { param([string]$Name, [string]$Detail) Write-Host ('[WARN] {0} - {1}' -f $Name, $Detail) }

    & $report ($PSVersionTable.PSVersion.Major -ge 5) 'PowerShell 5.1+' $PSVersionTable.PSVersion.ToString()
    & $report ([Environment]::Is64BitProcess) '64-bit PowerShell' ''

    foreach ($v in $TcnSignatureVectors) {
        $bytes = [Text.Encoding]::UTF8.GetBytes($v.Body)
        $sig = [TcnNative.Sig]::HmacHex($v.Secret, [TcnNative.Sig]::Canonical($v.Method, $v.Path, $v.Timestamp, $v.Nonce, $bytes))
        & $report ($sig -eq $v.Expected) ('HMAC vector: ' + $v.Name) 'matches server/src/core/crypto.js signAgentRequest()'
    }

    & $report (-not (Test-TcnPlaceholder $script:AgentSecret)) 'agentSecret configured' ''
    & $report ($script:AllowedRemotes.Count -gt 0) 'allowedRemoteAddresses' ($script:AllowedRemotes -join ', ')

    $adminOk = $false
    if (Test-TcnAdminConfigured) {
        try { $adminOk = Test-TcnCredential $script:AdminUser $script:AdminPassword } catch { $adminOk = $false }
    }
    & $report $adminOk ('admin credentials (' + $script:AdminUser + ')') 'validated against the local SAM'
    if ($adminOk) { & $report (Test-TcnLocalAdmin $script:AdminUser) ($script:AdminUser + ' is in Administrators') '' }

    $wl = Get-ItemProperty -Path $script:WinlogonKey
    $autoOk = ([string]$wl.AutoAdminLogon -eq '1') -and ([string]$wl.DefaultUserName -ieq $script:AdminUser) -and ($null -eq $wl.PSObject.Properties['DefaultPassword'])
    & $report $autoOk 'auto-logon parks on admin (password in LSA secret only)' ('DefaultUserName=' + $wl.DefaultUserName)

    $console = Get-TcnConsoleUser
    if ($console.UserName) {
        Write-Host ('[INFO] console session {0}: {1}, locked={2}' -f $console.SessionId, $console.UserName, (Test-TcnConsoleLocked $console.SessionId))
    } else {
        & $warn 'console' 'nobody signed in on the console; restart once so the admin auto-logon takes effect'
    }

    $sun = Get-TcnSunshineStatus
    & $report $sun.running 'Sunshine running' ([string]$sun.version)
    $svc = Get-Service -Name $script:SunshineService -ErrorAction SilentlyContinue
    if (-not $svc) { & $warn 'Sunshine service' ("service '{0}' not found; set sunshine.serviceName" -f $script:SunshineService) }
    elseif ($svc.StartType -ne 'Automatic') { & $warn 'Sunshine service' ("'{0}' start type is {1}; set it to Automatic" -f $svc.Name, $svc.StartType) }
    try {
        $clients = @(Get-TcnSunshineClients)
        & $report $true 'Sunshine API login (TLS 1.2/1.3)' ('{0} paired client(s)' -f $clients.Count)
    } catch {
        & $report $false 'Sunshine API login (TLS 1.2/1.3)' $_.Exception.Message
    }

    if ($script:AppsEnabled) {
        try {
            foreach ($a in (Invoke-TcnAppSync -Preview)) { Write-Host ('[INFO] Sunshine app {0}: {1} ({2})' -f $a.name, $a.action, $a.reason) }
        } catch { & $warn 'Sunshine apps' $_.Exception.Message }
    } else { Write-Host '[INFO] Sunshine apps: off (apps.enabled)' }

    if (Test-TcnVirtualDisplayInstalled) {
        $vd = Get-TcnVirtualDisplayDevice
        & $report ($null -ne $vd) 'virtual display device' $(if ($vd) { '{0} {1}' -f $vd.InstanceId, $vd.Problem } else { 'missing; run install-virtual-display.ps1 -Action Install' })
    } else { Write-Host '[INFO] virtual display: not installed or off' }

    try {
        $caps = Get-TcnDisplayCaps -Fresh
        foreach ($o in $caps.outputs) {
            Write-Host ('[INFO] display {0}: {1}x{2} @ {3} Hz, HDR {4}, BT.2020 {5}, peak {6} nits{7}' -f $o.name, $o.width, $o.height, $o.refreshHz, $o.hdr, $o.bt2020, $o.maxLuminance, $(if ($o.virtual) { ' (virtual)' } else { '' }))
        }
        & $report ($null -ne $caps.hdrCapable) 'display HDR detection (EDID)' ('hdrCapable={0}{1}' -f $caps.hdrCapable, $(if ($caps.error) { ' error=' + $caps.error } else { '' }))
        if ($caps.hdrCapable -eq $false) { Write-Host ('[INFO] HDR: SDR only{0}' -f $(if ($caps.virtualDisplay.installed) { '; the virtual display adds HDR when VIRTUAL_DISPLAY=true' } else { '; an HDR dummy plug or install-virtual-display.ps1 adds HDR' })) }
    } catch { & $warn 'display HDR detection (EDID)' $_.Exception.Message }

    $rules = @(Get-NetFirewallRule -Group 'tcnical Play' -ErrorAction SilentlyContinue)
    & $report ($rules.Count -gt 0) 'firewall rules (group "tcnical Play")' ('{0} rule(s)' -f $rules.Count)

    $task = Get-ScheduledTask -TaskPath '\tcnical\' -TaskName 'TcnicalAgent' -ErrorAction SilentlyContinue
    & $report ($null -ne $task) 'scheduled task \tcnical\TcnicalAgent' $(if ($task) { [string]$task.State } else { 'missing' })
    $lockTask = Get-ScheduledTask -TaskPath $script:LockTaskPath -TaskName $script:LockTaskName -ErrorAction SilentlyContinue
    & $report ($null -ne $lockTask) ('lock task ' + $script:LockTaskPath + $script:LockTaskName) ''

    try {
        $r = Invoke-TcnSignedLocalRequest -Method 'GET' -Path '/health'
        $okHealth = ($r.Status -eq 200) -and (($r.Text | ConvertFrom-Json).ok -eq $true)
        & $report $okHealth 'signed GET /health on loopback' ('HTTP {0} {1}' -f $r.Status, $r.Text)
        $bad = [Net.HttpWebRequest]::Create(('http://127.0.0.1:{0}/health' -f $script:Port))
        $bad.Timeout = 5000
        $unsignedStatus = 0
        try { $resp = $bad.GetResponse(); $unsignedStatus = [int]$resp.StatusCode; $resp.Close() } catch {
            $web = Get-TcnInnerException $_ ([Net.WebException])
            if ($web -and $web.Response) { $unsignedStatus = [int]$web.Response.StatusCode; $web.Response.Close() }
        }
        & $report ($unsignedStatus -eq 401) 'unsigned GET /health is rejected' ('HTTP {0}' -f $unsignedStatus)
    } catch {
        & $report $false 'signed GET /health on loopback' ('agent not reachable: ' + $_.Exception.Message)
    }

    Write-Host ''
    if ($script:SelfTestFailures -eq 0) { Write-Host 'Self test passed.' } else { Write-Host ('Self test: {0} check(s) failed.' -f $script:SelfTestFailures) }
    return $script:SelfTestFailures
}

# -----------------------------------------------------------------------------
# Entry point
# -----------------------------------------------------------------------------
try {
    Initialize-TcnConfig
    switch ($Mode) {
        'Run' {
            Start-TcnAgent
        }
        'SelfTest' {
            $failed = Invoke-TcnSelfTest
            exit ([Math]::Min([int]$failed, 100))
        }
        'ConfigureAdminAutoLogon' {
            if (-not (Test-TcnAdminConfigured)) { throw 'admin.password is not set in agent.config.json.' }
            if (-not (Test-TcnCredential $script:AdminUser $script:AdminPassword)) { throw "The password for '$($script:AdminUser)' is wrong." }
            Set-TcnLogonPolicies
            Set-TcnAutoLogon -UserName $script:AdminUser -Password $script:AdminPassword
            Write-TcnLog 'info' ("Auto-logon now parks on '{0}'; the password is stored as the LSA secret DefaultPassword." -f $script:AdminUser)
        }
        'ClearAutoLogon' {
            Clear-TcnAutoLogon
            Write-TcnLog 'info' 'Auto-logon switched off and the LSA secret DefaultPassword deleted.'
        }
        'ProtectConfig' {
            Protect-TcnConfigFile
            Write-TcnLog 'info' 'Secrets are DPAPI protected.'
        }
        'SyncApps' {
            if (-not $script:AppsEnabled) { Write-Host 'apps.enabled is false in agent.config.json; nothing to do.'; exit 0 }
            if (Test-TcnAppsBusy) { throw 'Somebody is playing; run SyncApps again when the PC is idle.' }
            foreach ($a in (Invoke-TcnAppSync)) { Write-Host ('{0,-20} {1,-7} {2}' -f $a.name, $a.action, $a.reason) }
        }
        'PreviewApps' {
            foreach ($a in (Invoke-TcnAppSync -Preview)) { Write-Host ('{0,-20} {1,-7} {2}' -f $a.name, $a.action, $a.reason) }
        }
    }
} catch {
    Write-TcnLog 'error' ('Fatal: {0}' -f $_.Exception.Message)
    exit 1
}
