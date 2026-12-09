# 构建和发布

## 在 GitHub 运行

仓库需先由维护者确认开源许可证和安全联系渠道。将源码纳入仓库时，检查提交历史和示例数据中是否有真实私钥、数据库、内网地址或测试账户。请保留 JavaScript 和 Rust 的锁文件。

| 入口 | 产物 |
| --- | --- |
| Pull Request 或默认分支更新 | Windows、macOS、Linux 分别运行前端构建和锁版本的 Rust 测试 |
| 手动运行 **Desktop preview and release drafts** | 三端预览安装包，可从该次 Actions 运行记录下载 |
| 推送匹配项目版本的标签，例如 `v0.9.2` | 从同一提交构建三端安装包，生成 GitHub Release 草稿和 `SHA256SUMS` |

标签应指向默认分支历史中的提交。运行 `node .github/scripts/release-version.mjs --tag v0.9.2` 可在本地核对这次标签对应的版本。0.x 标签及带有 beta 或 rc 等预发布后缀的标签生成预发布草稿。维护者可在验收通过后从 Releases 发布草稿。 [GitHub Release 文档](https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository)

## 产物和签名

- **Windows x64** 使用 MSVC 构建 NSIS 安装程序。目前安装程序未签名，运行依赖系统已有的 WebView2 Runtime。离线机器缺少 WebView2 时，先准备并安装微软的独立运行时。 [WebView2 下载](https://developer.microsoft.com/en-us/microsoft-edge/webview2)
- **macOS Universal** 提供 Apple Silicon 和 Intel 的 DMG。预览使用临时签名。稳定标签生成草稿时，工作流使用 `APPLE_CERTIFICATE`、`APPLE_CERTIFICATE_PASSWORD`、`APPLE_ID`、`APPLE_PASSWORD`、`APPLE_TEAM_ID` 完成 Developer ID 签名和 Apple 公证，并验证 DMG 的公证凭证。 [Tauri macOS 签名文档](https://v2.tauri.app/distribute/sign/macos/)
- **Linux x86-64** 提供 AppImage 和 deb。以实际验收过的发行版和依赖版本为准，在发行说明中列明。给隔离环境准备系统依赖时，使用相应发行版的可信软件包。

在发行说明中记录各包的实际体积、签名状态和已验证的系统版本。下载单个包时，将计算出的 SHA-256 与 `SHA256SUMS` 里的同名文件比对。macOS 可用 `shasum -a 256`，Linux 可用 `sha256sum`，Windows PowerShell 可用 `Get-FileHash -Algorithm SHA256`。

## 候选版验收

用 Release 草稿中的实际产物进行下列检查。操作系统和架构以发行说明的支持范围为准。

| 场景 | 通过条件 |
| --- | --- |
| 干净环境安装 | 装好并打开工作台，确认安装要求与发行说明一致 |
| 断开公网 | 应用能使用本地工具，并可连接同一内网中的测试服务器 |
| 连接与传输 | 原有指纹核对、SSH 直连与跳板、断开重连、日志搜索、SFTP 传输与编辑均符合预期 |
| 升级 | 从原系统用户的旧版本升级，主机、指纹、凭据、SSH 偏好和工作区均能继续使用 |
| 本地数据恢复 | 用隔离的测试数据断开密钥配对，确认恢复页可打开，补回匹配的备份后能继续使用，原数据保留 |

需要恢复或回退时按[备份与启动恢复](backup-and-recovery.md)操作。
