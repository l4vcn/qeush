# Contributing to Qeush

Thank you for your interest in contributing to **Qeush**!

## Development Setup

Install **Node.js 20+**, **Rust stable**, and the platform dependencies listed in the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/).

```sh
npm ci
npm run tauri dev
```

## Verification Before Opening a Pull Request

```sh
npm run build
cargo test --manifest-path src-tauri/Cargo.toml
```

- Test SSH, SFTP, and recovery changes against a local or disposable test server with disposable files.
- Never commit real credentials, private keys, API keys, hostnames, or local SQLite vaults.
- Describe the platform(s) you tested and note any platform behavior left unverified in your PR description.

For bug reports or feature requests, please use the templates under `.github/ISSUE_TEMPLATE/`. For security vulnerabilities, see [SECURITY.md](SECURITY.md).
