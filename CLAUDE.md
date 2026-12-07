# Project: tcnical Play (`https://play.tcnical.com`)

## Brand & Domain
- Brand name: **tcnical** (tcnical Play)
- Primary URL: `https://play.tcnical.com`
- Google OAuth callback: `https://play.tcnical.com/auth/google/callback`

## Network & Isolation Architecture
- Gaming VLAN & WireGuard VPN Subnet: `10.10.50.0/24` (Gateway `10.10.50.1`)
- Static Gaming PC IPs: `10.10.50.10`, `10.10.50.11`, etc.
- WireGuard Client Peer Pool: `10.10.50.100` to `10.10.50.250` (`/32` per active session)
- Firewall isolation rule: WireGuard clients may reach ONLY their assigned gaming PC on Sunshine/Moonlight ports and must be blocked from all other internal subnets.

## Security & Execution Rules
- **ZERO DIRECT ACCESS:** Never ask for or assume SSH, RDP, WebUI, or credential access to my router or Windows gaming PCs.
- **NO HARDCODED SECRETS:** Store all credentials as placeholders in `.env.example` (`YOUR_OPNSENSE_IP`, `YOUR_OPNSENSE_API_KEY`, `YOUR_OPNSENSE_API_SECRET`, `YOUR_GOOGLE_CLIENT_ID`, `YOUR_GOOGLE_CLIENT_SECRET`, `YOUR_AGENT_SECRET`).
- **DELIVERABLES:** Provide runnable Linux shell commands and PowerShell 5.1+ scripts (`agent.ps1`, `setup-firewall.ps1`, `install-agent.ps1`) with verification steps for every installation stage.