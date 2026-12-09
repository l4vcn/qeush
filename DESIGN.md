# Termius 技术栈分析与自研架构设计方案

## 一、Termius 技术栈与核心实现解析

Termius 是一款覆盖 **macOS / Windows / Linux / iOS / Android** 的全平台现代 SSH/SFTP 客户端。其核心工程设计围绕**跨端一致性、高吞吐终端渲染、复杂网络拓扑抽象、零知识端到端加密同步**四大支柱展开。

```mermaid
flowchart TD
    UI["UI 与工作区层 (Workspace / Split View / SFTP / Vault UI)"]
    Term["终端仿真与渲染引擎 (定制高性能渲染 / VT 解析 / 回滚缓冲)"]
    Sec["本地安全与同步层 (客户端 E2EE 加解密 / 密钥库 / 增量同步)"]
    Proto["核心协议引擎 (SSH2 / SFTP / Mosh / Telnet / ProxyJump)"]
    Net["OS 与网络层 (Socket / UDP / FIDO2 / Keychain)"]

    UI --> Term
    UI --> Sec
    Term --> Proto
    Sec --> Proto
    Proto --> Net
```

### 1. 各层技术栈拆解

1. **桌面应用容器与前端框架**
   - 桌面端长期基于 **Electron（Chromium + Node.js）** 构建跨平台壳层与界面（Web 技术栈演进包含 Angular / React 等组件体系），实现三端桌面 UI 统一与快速迭代；移动端（iOS / Android）则采用原生开发以保证触控键盘、后台保活与系统级安全特性。
2. **终端仿真与渲染层**
   - 业界 Electron 终端（如 Tabby、Hyper、VS Code 集成终端）普遍采用 **xterm.js**（结合 Canvas/WebGL 渲染器）。
   - Termius 在演进过程中针对大量日志输出、长回滚缓冲（Scrollback）和丝滑滚动做了**深度定制的终端渲染优化**，避免主线程在高频 ANSI 转义流下掉帧。
3. **底层协议与网络引擎**
   - **SSH2 & SFTP**：支持密钥认证、密码、Keyboard-Interactive、Agent 转发及 **SSH ID（基于 FIDO2/Passkey 硬件或设备密钥）**、后量子密钥交换等现代标准。
   - **Mosh（Mobile Shell）**：基于 UDP 的状态同步协议，在网络切换、IP 变更或高丢包弱网环境下保持会话不断线、本地回显低延迟。
   - **网络拓扑抽象**：将传统 `~/.ssh/config` 中的 `ProxyJump`（多跳跳板机，Host Chains）和 `-L / -R / -D` 端口转发（Local / Remote / SOCKS5 Dynamic）可视化、结构化地绑定到 Host 或 Group 上。
4. **零知识端到端加密（Zero-Knowledge E2EE）**
   - 主机信息、私钥、密码、Snippets 在**客户端本地完成加密**后再上传至云端同步服务；云端仅存储密文 Blob 与元数据索引，服务端无法解密用户凭据。
   - 团队版（Team Vaults）进一步通过非对称密钥信封加密实现细粒度 RBAC 授权与成员离职秒级权限回收。

---

## 二、自研方案：技术选型对比

如果要自己搓一个体验接近甚至在轻量度上超越 Termius 的桌面客户端，主流有三条技术路线：

| 维度 | 方案 A：Tauri 2 + Rust + React + xterm.js（推荐） | 方案 B：Electron + Node.js + React + xterm.js | 方案 C：本地 Daemon (Go/Rust) + 浏览器 Web UI |
| :--- | :--- | :--- | :--- |
| **系统架构** | Rust 后端 (`russh` / `portable-pty`) + OS WebView | Node.js 主进程 (`ssh2` / `node-pty`) + Chromium | 后台 HTTP/WebSocket 服务 + 任意浏览器 |
| **内存占用** | **极低**（基础约 40~80 MB） | 较高（空载通常 180~300+ MB） | 极低（依赖用户浏览器标签页） |
| **安装包体积** | **极小**（约 10~20 MB） | 较大（约 100~150 MB） | 最小（单二进制文件） |
| **协议生态** | `russh` + `russh-sftp`（纯 Rust 异步 Tokio，无 C/OpenSSL 依赖烦恼） | `ssh2`（JS 实现，成熟稳定）或 `libssh2` N-API 原生绑定 | Go `golang.org/x/crypto/ssh` + `pkg/sftp`（极其成熟） |
| **多跳/隧道** | 原生支持 Channel 嵌套转发（`direct-tcpip`） | 原生支持 `forwardOut` / `forwardIn` | 原生支持，Go 写多跳和 SOCKS5 极快 |
| **桌面原生感** | **强**（原生菜单、系统钥匙串、文件拖拽、全局快捷键） | **强**（生态最全，跨平台渲染一致性最高） | 弱（受限于浏览器快捷键冲突，如 `Ctrl+W`/`Ctrl+T`） |
| **开发效率** | 中高（Rust 协议层需要严谨的异步与所有权设计） | **最高**（全栈 TypeScript，开发极快） | 高（Go 后端极简单，但桌面集成体验略逊） |

> [!TIP]
> **选型建议**：
> - 追求**高性能、低内存、接近原生应用的手感**：首选 **方案 A（Tauri 2 + Rust + React + xterm.js WebGL）**。
> - 追求**以最快速度先跑出全功能可用版本**：可选 **方案 B（Electron + `ssh2` + React + xterm.js）**，核心功能与 UI 层几乎全部可复用。

---

## 三、推荐架构详细设计（Tauri 2 + Rust + React）

### 1. 进程模型与数据流

为了防止大量日志刷屏（如 `cat` 大文件或 `tail -f`）阻塞 UI，必须引入**背压控制（Backpressure）与帧合并（Batching）**：

```mermaid
sequenceDiagram
    participant User as 用户 (xterm.js WebGL)
    participant FE as 前端状态层 (Zustand / React)
    participant IPC as Tauri IPC / Channel
    participant Core as Rust 核心引擎 (Tokio + russh)
    participant Remote as 远端 SSH Server

    User->>FE: 键盘输入 / 粘贴 / Resize
    FE->>IPC: send_input(sessionId, bytes) / resize(cols, rows)
    IPC->>Core: 写入对应 Session 的 mpsc::Sender
    Core->>Remote: SSH Channel Data / WindowAdjust

    Remote-->>Core: 加密数据流返回
    Core->>Core: 解密并写入 4ms/16ms 环形缓冲合并批处理
    Core-->>IPC: Channel::send(BatchChunk) 限流推送
    IPC-->>FE: 接收二进制流 (Uint8Array)
    FE-->>User: term.write(chunk) 触发 WebGL 渲染
```

**关键性能设计点**：
- **Tauri Channel 流式传输**：Tauri 2 的 `tauri::ipc::Channel` 专为高频流式数据设计，比传统 `emit` 事件开销更低。
- **输出节流与合并**：Rust 端对单个 Session 设置约 `8ms~16ms`（或 64KB 上限）的合并窗口，将高频零碎数据包合并后一次性推给前端 `xterm.js`，避免触发成百上千次 React/IPC 上下文切换。
- **WebGL 渲染加速**：启用 `@xterm/addon-webgl`、`@xterm/addon-fit`、`@xterm/addon-search`、`@xterm/addon-web-links`，保证 60fps 滚动体验与 Unicode/Nerd Font 图标精准排版。

---

### 2. 核心功能模块设计

#### 模块一：工作区与多窗格分屏引擎（Workspace & Split Tree）
- **数据结构**：使用**二叉树（Binary Split Tree）**描述每个 Tab 内的布局，叶子节点为 `TerminalPane` 或 `SftpPane`，非叶子节点为 `SplitNode { direction: 'horizontal' | 'vertical', ratio: number, left, right }`。
- **焦点与广播**：支持快捷键切换焦点窗格、最大化当前窗格（Focus Mode）、以及**Broadcast Mode（命令广播）**——在多个服务器分屏间同步敲同一条运维命令。

#### 模块二：SSH 连接与 Host Chains（多跳跳板机）
- **状态机设计**：连接请求接受一条有序 `hopList: Host[]`：
  1. 连接第 1 跳 `Hop[0]`，完成认证（私钥 / 密码 / 本地 `ssh-agent`）。
  2. 在已建立的 `Handle` 上调用 `channel_open_direct_tcpip(Hop[1].host, Hop[1].port, ...)` 获取嵌套 TCP 流。
  3. 将该 `ChannelStream` 作为底层传输流喂给下一跳的 `russh::client::connect_stream`，递归完成 N 跳握手。
- **断线重连与心跳**：内置 `keepalive_interval` 探测与指数退避重连弹窗，保留终端历史输出。

#### 模块三：端口转发引擎（Port Forwarding）
- **Local (`-L`)**：Rust 端 `TcpListener::bind(local_addr)` 接收本地连接，桥接到 SSH `direct-tcpip` 通道。
- **Remote (`-R`)**：向远端发送 `tcpip-forward` 请求，远端接入后通过回调转回本地目标地址。
- **Dynamic (`-D` / SOCKS5)**：内置轻量 SOCKS5 握手解析器，将浏览器的代理目标解析后经 `direct-tcpip` 转发到远端内网。

#### 模块四：SFTP 双栏/单栏文件管理器
- **能力清单**：
  - 与当前活动 SSH 会话**共享连接或复用会话通道**，无需重复输入密码。
  - **路径跟随（Follow Terminal）**：点击按钮可一键读取终端当前 CWD 并切换 SFTP 面板目录（通过 OSC 7 序列或执行 `pwd`）。
  - **并发传输队列**：独立调度上传/下载任务，支持进度条、速率显示、断点续传（`seek` 偏移写入）及任务取消。
  - **快捷编辑**：双击远端小文件（如 `.conf`, `.yaml`）拉取到临时目录并用内置编辑器或系统编辑器打开，保存后自动回传。

#### 模块五：Snippets 与 `~/.ssh/config` 导入
- **Snippets**：支持分组、变量占位符（如 `{{service_name}}`）及一键填入或直接执行。
- **无痛迁移**：内置 `~/.ssh/config` 与 `known_hosts` 解析器，支持首次打开一键导入既有服务器配置与私钥路径。

---

### 3. 安全架构与本地加密存储（Vault）

即便前期不做云端账号体系，**本地存储的密码与私钥也绝不能明文落盘**：

1. **主密钥派生**：用户设置 Master Password（支持结合 macOS Touch ID / Keychain 解锁），使用 **Argon2id** 派生 256-bit Data Encryption Key (DEK) 或 Key Encryption Key (KEK)。
2. **存储引擎**：本地采用 **SQLite**，敏感字段（私钥 PEM、密码、Passphrase、Snippet 密文）在 Rust 端通过 **AES-256-GCM** 或 **XChaCha20-Poly1305** 加密存储，每条记录带独立随机 Nonce 与认证标签。
3. **云同步预留接口**：所有实体采用 `UUID v4` + `updated_at` + `deleted_at`（软删除墓碑）+ `version` 字段；未来只需把加密后的记录包同步到 **WebDAV / S3 / 自建同步 API**，即可天然实现零知识多端同步。

#### 核心数据表结构（ER 概览）

```mermaid
erDiagram
    GROUPS ||--o{ GROUPS : "parent_id"
    GROUPS ||--o{ HOSTS : "contains"
    IDENTITIES ||--o{ HOSTS : "authenticates"
    HOSTS ||--o{ PORT_FORWARDS : "configures"
    HOSTS ||--o{ HOST_CHAINS : "jump_order"
    SNIPPETS }o--o{ GROUPS : "tagged"

    GROUPS {
        string id PK
        string name
        string parent_id
        int sort_order
    }
    HOSTS {
        string id PK
        string label
        string address
        int port
        string identity_id FK
        string jump_host_id FK
        string startup_command
        string theme_override
        datetime updated_at
    }
    IDENTITIES {
        string id PK
        string label
        string username
        string auth_type
        blob encrypted_secret
        string nonce
    }
    PORT_FORWARDS {
        string id PK
        string host_id FK
        string mode
        string bind_addr
        int bind_port
        string target_addr
        int target_port
    }
    SNIPPETS {
        string id PK
        string title
        string content
        string tags
    }
```

---

## 四、分阶段实施路线图

| 阶段 | 目标定位 | 核心交付内容 |
| :--- | :--- | :--- |
| **Phase 1: MVP** | 跑通单机可用闭环 | 1. Tauri 2 + React + `xterm.js` (WebGL) 骨架与暗色主题 UI<br>2. Host 列表与分组管理（SQLite + 基础本地加密）<br>3. 核心 SSH2 会话（密码/私钥/Agent）+ 本地 Shell<br>4. 多 Tab 与基本左右/上下分屏<br>5. SFTP 基础浏览器（列表、上传、下载、重命名、删除） |
| **Phase 2: 效率进阶** | 对标 Termius 高频主力功能 | 1. Host Chains（多跳跳板机）<br>2. 端口转发（Local / Remote / SOCKS5）<br>3. Snippets 片段库与多窗格广播输入（Broadcast）<br>4. `~/.ssh/config` 一键导入与全局 Command Palette (`Cmd+K`) |
| **Phase 3: 高级与同步** | 长期演进能力 | 1. E2EE 同步引擎（支持 WebDAV / S3 / 自建服务端）<br>2. 会话录制与回放（asciinema v2 格式）<br>3. 系统级安全增强（Touch ID 解锁 Vault、FIDO2 Key） |

---

## 五、MVP 详细工程设计（聚焦：SSH 管理 + SFTP/FTP 传输 + 高颜值 UI）

基于你的最新需求确认：**Tauri 2 + Rust (`russh` / `russh-sftp` / `suppaftp`) + React + Tailwind CSS + shadcn/ui + `xterm.js`**，核心聚焦 **SSH 主机管理 + SFTP/FTP 双栏文件传输**，以 **高颜值暗色现代桌面 UI** 为第一优先级。

### 1. 高颜值 UI 视觉与布局设计（macOS 质感 + Termius 现代美学）

```text
+-----------------------------------------------------------------------------------+
| ● ● ●   [+ Quick Connect]     [Tab1: prod-web-01] [Tab2: SFTP: prod-db]  [⚙]      | <- macOS 沉浸式标题栏 (Overlay)
+-----------------+-----------------------------------------------------------------+
| Hosts        +  |  SSH Terminal  |  SFTP Transfer (左右双栏 / 一键切换视图)        |
| 🔍 Search (⌘K)  |----------------+------------------------------------------------|
|                 | [Local: ~/Downloads]         | [Remote: /var/www/app]         |
| ▼ Production    |  ▸ build.tar.gz   12.4 MB    |  ▸ index.html         4.2 KB   |
|   ● web-01      |  ▸ deploy.sh       1.8 KB    |  ▸ assets/            --       |
|   ● db-master   |                              |  ▸ nginx.conf         3.1 KB   |
| ▼ Staging       |       [ 拖拽上传 ⇄ ]         |                                |
|   ○ test-api    |------------------------------+--------------------------------|
|                 | ⬇ Transfer Queue: build.tar.gz [████████░░ 80% · 14.2 MB/s]     |
| 🔑 Keychain     |----------------------------------------------------------------|
| 🕒 Recent       | $ tail -f /var/log/nginx/access.log   (下方/右侧可联动终端)    |
+-----------------+-----------------------------------------------------------------+
```

- **视觉规范**：
  - **配色系统**：采用深邃石墨暗色主题（Slate/Zinc 基底 `#0F1117` / `#161922`），搭配低饱和度柔和边框（`1px solid rgba(255,255,255,0.08)`）与在线状态呼吸灯（绿/灰/红）。
  - **Mac 原生沉浸感**：`titleBarStyle: "Overlay"`，红绿灯窗口按钮融入左侧边栏顶部；侧边栏支持半透明视觉层次与平滑折叠动画。
  - **终端配色方案**：内置 **Tokyo Night / Catppuccin Mocha / Dracula / One Dark** 主题切换，支持 **JetBrains Mono / Menlo** 字体与连字（Ligatures）。
  - **高效交互细节**：`Cmd+K` 全局命令面板（秒搜主机、秒连、切换视图）；终端与 SFTP 面板支持**左右分栏联动**或**单视图一键切换**，且支持一键「Follow Terminal CWD」同步当前路径。

### 2. 项目目录结构

```text
nexus-term/
├── package.json
├── vite.config.ts
├── src/                          # React + TypeScript + Tailwind + shadcn/ui 前端
│   ├── main.tsx
│   ├── App.tsx
│   ├── stores/
│   │   ├── hostStore.ts          # SSH / FTP 主机分组、标签、历史记录与认证凭据管理
│   │   ├── workspaceStore.ts     # Tabs、分屏树及 Terminal/SFTP 联动视图状态
│   │   └── transferStore.ts      # SFTP/FTP 传输队列、进度条、速率统计
│   ├── components/
│   │   ├── TitleBar/             # macOS Overlay 沉浸式顶栏 + 多标签页
│   │   ├── HostSidebar/          # 树形分组主机列表 + 快速连接弹窗 + 搜索
│   │   ├── HostDrawer/           # 新建/编辑主机（SSH 密码/私钥、FTP/FTPS 配置）
│   │   ├── TerminalView/         # xterm.js + WebGL + Fit + Search + 主题切换
│   │   ├── FileBrowser/          # 本地/远端双栏文件管理器（拖拽上传、右键菜单、快捷键）
│   │   ├── TransferBar/          # 底部可折叠文件传输队列（暂停/取消/重试）
│   │   └── CommandPalette/       # Cmd+K 快速搜索主机与命令
│   └── lib/
│       └── ipc.ts                # Tauri invoke / Channel 类型安全封装
└── src-tauri/                    # Rust 核心后端
    ├── Cargo.toml
    ├── tauri.conf.json
    └── src/
        ├── main.rs
        ├── lib.rs                # Tauri Builder & State 注册
        ├── session/
        │   ├── manager.rs        # DashMap 会话管理器
        │   ├── ssh_client.rs     # russh 异步 SSH2 会话（密码/私钥/Agent/指纹确认）
        │   └── local_pty.rs      # portable-pty 本地 Shell（后续/辅助可用）
        ├── transfer/
        │   ├── mod.rs            # 统一 FileTransfer Trait (list/mkdir/rename/rm/upload/download)
        │   ├── sftp.rs           # russh-sftp 实现（复用 SSH 连接，流式分块传输）
        │   └── ftp.rs            # suppaftp 实现（支持标准 FTP / FTPS 显式/隐式加密）
        ├── storage/
        │   ├── vault.rs          # AES-256-GCM + Argon2 本地密钥库加解密
        │   └── hosts.rs          # SQLite 主机、分组与连接记录持久化
        └── commands.rs           # Tauri #[tauri::command] 接口定义
```

### 3. 核心依赖选型

- **Rust (`src-tauri/Cargo.toml`)**：
  - `tauri` (v2)：跨平台窗口、原生文件拖拽事件、macOS Overlay 标题栏
  - `tokio`：异步运行时
  - `russh` + `russh-keys` + `russh-sftp`：纯 Rust 异步 SSH2 与 SFTP 协议栈（免去 C 依赖烦恼）
  - `suppaftp`：纯 Rust 异步 FTP / FTPS 客户端（若需支持传统 FTP 服务器）
  - `rusqlite` (bundled) + `aes-gcm` + `argon2`：本地主机配置与密码/私钥安全存储
- **前端 (`package.json`)**：
  - `react` + `typescript` + `zustand`
  - `tailwindcss` + `radix-ui` (shadcn/ui 风格高质量组件) + `lucide-react`
  - `@xterm/xterm` + `@xterm/addon-webgl` + `@xterm/addon-fit` + `@xterm/addon-search`

### 4. 前后端 IPC 通信契约

```typescript
// 1. SSH 会话接口
connectSsh(hostId: string, cols: number, rows: number, onEvent: Channel<SessionEvent>): Promise<string>
writeSession(sessionId: string, data: Uint8Array): Promise<void>
resizeSession(sessionId: string, cols: number, rows: number): Promise<void>
closeSession(sessionId: string): Promise<void>

// 2. 统一 SFTP / FTP 文件管理接口
listRemoteDir(connId: string, path: string): Promise<RemoteFileEntry[]>
listLocalDir(path: string): Promise<LocalFileEntry[]>
startTransfer(task: { connId: string; direction: 'upload' | 'download'; localPath: string; remotePath: string }, onProgress: Channel<TransferProgress>): Promise<string>
cancelTransfer(taskId: string): Promise<void>
remoteMkdir(connId: string, path: string): Promise<void>
remoteRename(connId: string, oldPath: string, newPath: string): Promise<void>
remoteDelete(connId: string, path: string, isDir: boolean): Promise<void>
```

