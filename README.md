<p align="center">
  <img src="docs/assets/qeush-logo.png" width="112" height="112" alt="Qeush Logo" />
</p>

<h1 align="center">Qeush</h1>

<p align="center">
  <strong>开源、原生、零账号绑定的跨平台 SSH2 + SFTP + FTP/FTPS + AI 运维工作台</strong><br />
  Open-source, local-first desktop SSH, SFTP, FTP/FTPS &amp; AI Ops workspace built with Tauri 2, Rust, React &amp; xterm.js (WebGL).
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/version-1.0.0-10b981.svg" alt="Version 1.0.0" />
  <img src="https://img.shields.io/badge/stack-Tauri%202%20%2B%20Rust%20%2B%20React-38bdf8.svg" alt="Tauri 2 + Rust + React" />
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-6366f1.svg" alt="Platforms" />
</p>

---

## 核心特性（v1.0.0）

### 1. 极致丝滑的 SSH2 终端与多机协同
- **零延迟输入管线**：SSH TCP 连接默认启用 `TCP_NODELAY`，后端采用首包 0ms 自适应刷新（连续海量日志 4ms 突发合并），前端输入采用无排队突发合并队列，彻底消除打字粘滞感。
- **无闪烁无缝视图切换**：在「纯终端」与「终端 + SFTP」间实时切换，保留原连接与完整输出，零重连、零闪屏。
- **拖拽合屏与项目工作区**：将任意已连接标签拖到另一台服务器终端边缘即可自由分屏，并将主机、分屏比例与 SFTP 目录保存为可复用的项目工作区（支持脱敏 JSON 团队共享）。
- **Xshell 风格多终端同步输入**：一键开启键盘同步，支持底部命令广播栏按窗格精确勾选目标主机。
- **33 套 Termius 风格终端配色 & 精细排版**：内置 `Termius Dark/Light`、`Kanagawa`、`Everforest`、`Night Owl`、`Rosé Pine`、`Tokyo Night`、`Dracula`、`Nord` 等 33 套配色（支持深浅筛选与搜索），可自由定制字体族、常规字重、加粗字重、亮色加粗、行高、字符间距、内边距与光标样式。
- **标签栏 & 终端全范围右键管理**：支持复制会话、分屏、切换视图、选中即复制、右键粘贴、导出 `.log` 日志以及 **Asciinema v2（`.cast`）会话录制**。

### 2. 全功能 SFTP & FTP/FTPS 文件工作台
- **双栏高速传输**：本机与远端双栏浏览（支持 Windows 盘符切换）、批量上传下载、实时传输进度浮窗与随时取消。
- **文件夹递归传输与系统级拖放**：直接从 Finder / Windows 资源管理器拖入文件或整个目录上传；递归下载自动校验路径穿越与符号链接安全。
- **可视化权限修改（`chmod`）**：三组 `rwx` 勾选与八进制实时联动，自动保留 SUID / SGID / Sticky 特殊权限位。
- **带行号的远端在线编辑器**：支持 512 KiB 内 UTF-8 文本在线编辑、同步滚动行号槽、保存前 Diff 预览、原子替换与上一版一键恢复。

### 3. 内置 BYOK AI 运维助手（支持大陆主流模型 + 本机 Ollama）
- **零云端强绑定、自带 Key 本地直连**：右上角点击 **`AI`** 或按 **`⌘J` / `Ctrl+J`** 即开。
- **内置 10 类模型预设**：**DeepSeek（深度求索）**、**通义千问 Qwen（阿里云百炼）**、**智谱 GLM**、**Kimi（月之暗面）**、**豆包 Doubao（火山引擎）**、**腾讯混元**、**硅基流动 SiliconFlow**、**OpenAI**、**Ollama（本机离线模型）** 及自定义 OpenAI 兼容接口。
- **上下文诊断与安全执行**：可选自动附带当前终端最近 40 行输出排查报错；AI 生成的命令支持一键「复制」「填入终端」「执行」，对 `rm` / `mkfs` / `dd` / `reboot` 等高危命令强制弹出二次确认护盾。

### 4. 隧道转发、实时监控、密钥与加密备份
- **本地端口转发（`-L`）+ SOCKS5 动态代理（`-D`）**：单条 SSH 连接同时挂载多条 `-L` 与 RFC 1928 SOCKS5 动态代理（IPv4 / 域名 / IPv6）。
- **实时主机指标与趋势曲线**：Linux SSH 窗格实时展示 CPU / 内存 / 磁盘用量，并在监控面板提供 20 采样点实时 SVG 趋势折线图。
- **内置 Ed25519 SSH 密钥生成器**：一键生成 OpenSSH Ed25519 密钥对写入 `~/.ssh`（自动 `0600` 权限），支持口令保护与一键复制公钥。
- **主密码加密全量备份**：AES-256-GCM + 150,000 轮加盐 SHA-256 密钥派生，导出 `.hopslate-vault` 加密文件用于跨设备安全迁移。
- **自动更新与多源导入**：支持从 `https://update.qeuno.com/latest.json` 检测新版本并校验 SHA-256 下载安装；支持导入 OpenSSH `~/.ssh/config`（含 `Include` / `ProxyJump`）、PuTTY `.reg`、Xshell `.xsh` 及 AWS / DigitalOcean / Azure CLI 清单。

---

## 下载安装

前往官方更新与分发中心下载最新安装包：[https://update.qeuno.com/](https://update.qeuno.com/)

| 平台 | 架构 | 安装包 |
| --- | --- | --- |
| macOS | Apple Silicon (`aarch64`) | `Qeush_1.0.0_aarch64.dmg` |
| Windows | x64 (`x86_64`) | `Qeush_1.0.0_x64-setup.exe`（NSIS 双语安装器，自动引导 WebView2） |

---

## 从源码构建

需要 **Node.js 20+**、**Rust stable** 以及当前平台的 [Tauri 2 构建依赖](https://v2.tauri.app/start/prerequisites/)：

```sh
npm ci
npm run tauri dev
```

运行测试与构建检查：

```sh
npm run build
cargo test --manifest-path src-tauri/Cargo.toml
```

更多文档：
- 贡献指南：[CONTRIBUTING.md](CONTRIBUTING.md)
- 安全策略与漏洞反馈：[SECURITY.md](SECURITY.md)
- 更新日志：[CHANGELOG.md](CHANGELOG.md)
- 本机数据备份与恢复：[docs/backup-and-recovery.md](docs/backup-and-recovery.md)
- 自建自动更新服务：[docs/auto-update-server.md](docs/auto-update-server.md)

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
