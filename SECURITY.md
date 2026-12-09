# Security Policy

## Reporting a Vulnerability

Please report security vulnerabilities privately via GitHub **Security → Advisories** on [`l4vcn/qeush`](https://github.com/l4vcn/qeush/security/advisories). Do **not** open public issues for undisclosed security vulnerabilities.

Please include:
- Qeush version and OS/architecture
- Steps to reproduce with disposable test hosts and test credentials
- Expected vs. observed behavior

Never include real passwords, private keys, API keys, internal hostnames, or personal vault backups in issue reports.

## Security Model

- **Local-First**: Qeush has no user accounts, no telemetry, and no forced cloud sync.
- **Vault Encryption**: Saved host credentials and full-vault backups are encrypted locally with AES-256-GCM.
- **HTTPS-Only Updates**: Update manifests and downloads strictly enforce HTTPS with optional SHA-256 verification.
- **BYOK AI**: AI requests are sent directly from your machine to your chosen provider over HTTPS (or `http://127.0.0.1` for local Ollama).
