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
        POST /session/prepare     { sessionId, username, displayName, inputProfile?, tabletMode? }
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

.PARAMETER ConfigPath
    Path of agent.config.json. Default: next to this script.

.NOTES
    Windows PowerShell 5.1 compatible (also runs on PowerShell 7 for SelfTest).
    The file is pure ASCII on purpose: PowerShell 5.1 reads BOM-less scripts with
    the ANSI code page.
#>
[CmdletBinding()]
param(
    [ValidateSet('Run', 'SelfTest', 'ConfigureAdminAutoLogon', 'ClearAutoLogon', 'ProtectConfig')]
    [string]$Mode = 'Run',
    [string]$ConfigPath = ''
)

$ErrorActionPreference = 'Stop'
$AgentVersion = '1.3.0'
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

    if ($script:DisableBetweenSessions) {
        try { Disable-LocalUser -Name $username -ErrorAction Stop } catch { Write-TcnLog 'warn' ("Could not disable '{0}': {1}" -f $username, $_.Exception.Message) }
    }
    $users[$username].lastTeardownAt = ConvertTo-TcnIsoTime (Get-Date)
    Write-TcnUsers $users
    Write-TcnLog 'info' ("Teardown of '{0}' for session {1}: loggedOff={2}." -f $username, $sessionId, $loggedOff)
    return [ordered]@{ ok = $true; loggedOff = $loggedOff; tabletModeReset = $tabletReset }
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
        capabilities    = @('input-profile', 'tablet-mode', 'coop')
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
    }
} catch {
    Write-TcnLog 'error' ('Fatal: {0}' -f $_.Exception.Message)
    exit 1
}
