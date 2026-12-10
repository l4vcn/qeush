# Changelog

## 1.0.2

- Added native Rust **ZMODEM (`rz` / `sz`)** support directly in the SSH byte stream (zero local `lrzsz` dependency, CRC-16/CRC-32 verification, ZDLE escaping, safe remote filename sanitization, native file/folder picker dialogs, floating terminal transfer progress bar, and clean `Ctrl+C`/cancel recovery).
- Added per-connection transfer concurrency limiting (3 concurrent transfers per SSH/FTP connection) to prevent `sshd`/`sftp-server` overload during recursive folder uploads and downloads.
- Fixed SFTP download reliability for actively growing server logs (e.g., `access.log`), increased SFTP buffer size to 128 KB with a 60s timeout, and hardened Windows atomic rename on read-only targets.
- Fixed SFTP/FTP custom download directory collision checking to inspect the actual chosen destination folder, added "Overwrite All" / "Skip All" batch actions, and added a 1-click Retry button for failed or cancelled transfers.

## 1.0.1

- Added native OS folder picker when downloading remote files or folders via SFTP/FTP (dragging directly onto the local pane still drops straight into that folder).
- Enabled drag-to-relocate on merged split-pane headers (with live directional drop preview) and added a 1-click "Undock to Standalone Tab" button without disconnecting SSH.
- Refined global dark theme surfaces to a softer, calmer carbon-slate hierarchy with taller terminal pane headers for better long-session comfort.
- Completed Qeush branding cleanup across all UI strings, deep links (`qeush://` with legacy `hopslate://` compatibility), and lazy-loaded the AI Ops Drawer to reduce initial bundle size below 500 KB.

## 1.0.0 · Qeush Open-Source Release

- Rebranded to **Qeush** with a new transparent RGBA gradient app icon and refined neutral-obsidian dark theme unified across all dialogs and controls.
- Added built-in **BYOK AI Ops Assistant** (`⌘J` / `Ctrl+J`) with presets for DeepSeek, Qwen (DashScope), Zhipu GLM, Kimi, Doubao, Tencent Hunyuan, SiliconFlow, OpenAI, local Ollama, and custom OpenAI-compatible endpoints, with optional terminal output context and dangerous-command confirmation.
- Expanded terminal themes to **33 curated dark & light palettes** (Termius, Kanagawa, Everforest, Night Owl, Rosé Pine, Tokyo Night, Dracula, Nord, etc.) with live preview, search/filter, font family, font weight, bold weight, bright-bold toggle, line height, letter spacing, and padding controls.
- Eliminated SSH typing latency via TCP `TCP_NODELAY`, leading-edge 0ms backend output flush (4ms burst coalescing), and frontend input burst coalescing.
- Added **SOCKS5 Dynamic Proxy (`-D`)**, built-in **Ed25519 SSH keypair generator**, **AES-256-GCM master-password full-vault backup/restore**, **Asciinema v2 (`.cast`) session recording**, **20-point SVG server metrics sparklines**, full **Tab Bar & Terminal right-click context menus**, **SFTP recursive folder drag-drop & visual `chmod`**, and **HTTPS auto-update** (`https://update.qeuno.com/latest.json`).
- Fixed Windows native titlebar double-click close (switched Windows to unified custom frameless titlebar with native-style window controls) and eliminated cold-start black flash via first-paint window reveal.

## 0.9.2

- Moved CPU, memory, and root disk metrics into the header of every visible Linux SSH pane, including docked splits.

## 0.9.1

- Enabled automatic reconnect after an established SSH connection drops unexpectedly, with a five-second delay and up to three attempts for transient connection failures. The countdown can be canceled and auto-reconnect can be disabled in settings.
- Merged the source host's SFTP view into the destination workspace when docking SSH tabs. File views can be switched from inside the workspace while open transfers keep their original connections.

## 0.9.0

- Added tmux session recovery in a dedicated terminal using the current SSH connection.
- Added line-by-line review before saving remote files and a reversible prior-version restore while the editor remains open.
- Added offline import of JSON command packs with parameter prompts and a single-pane insertion preview.

## 0.8.0

- Added offline Kubernetes, K3s, and Docker/Compose command references with one-click copy and search from the workspace.
- Added preview and local import of JSON server inventories exported by AWS CLI, DigitalOcean doctl, and Azure CLI.

## 0.7.0

- Added drag-to-split for connected SSH sessions and an inline server activity bar for the active Linux session.
- Moved upload and download progress into the transfer popover beside the upload button.
- Removed the dedicated bastion entry from the workspace and connection guide.

## 0.6.1

- Moved Sync Input to the terminal tab bar and made the enabled state visible when switching views.

## 0.6.0 · Stability preview

- Startup recovery shows where to restore local data and supports retrying after repair.
- Opening a saved host library protects encrypted credentials when their key is unavailable or the database cannot be safely checked.
- Added release checks, a tagged draft workflow and backup and restore guidance for upgrades.
- The previous application identifier and data locations are retained.

## 0.5.0

- Redesigned the connection guide, host form and settings.
- Added terminal presets, multiline paste review and adjustable SSH keepalive and timeouts.
- Moved language switching into the main window.
