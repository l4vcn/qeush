# HopSlate 自动更新服务端部署指南（`update.equno.com`）

HopSlate 客户端会在启动 3 秒后以及每隔 6 小时静默请求：

```text
https://update.equno.com/latest.json
```

当检测到 `version` 高于当前客户端版本时，客户端右上角会自动弹出 **`vX.Y.Z 更新`** 胶囊提示；用户点击后可查看更新内容，并选择 **「立即更新」**、**「暂不更新」** 或 **「跳过此版本」**（当 `mandatory: true` 时不可跳过）。

---

## 1. `latest.json` 示例

将以下文件放到 `https://update.equno.com/latest.json`（务必使用 HTTPS，且安装包静态文件返回 `Content-Length` 响应头）：

```json
{
  "version": "1.0.1",
  "pubDate": "2026-12-09",
  "mandatory": false,
  "notes": "### 本次更新内容\n- 新增 33 套 Termius 风格终端配色与字体/字重精细配置\n- 全面优化 SSH 终端输入响应（TCP_NODELAY + 零延迟首包刷新）\n- 新增标签栏右键管理菜单与自动更新能力",
  "notesEn": "### What's New\n- Added 33 terminal color themes and full typography controls\n- Eliminated SSH keystroke latency (TCP_NODELAY + leading-edge flush)\n- Added Tab Bar context menu and auto-update support",
  "homepage": "https://update.equno.com/",
  "platforms": {
    "macos-aarch64": {
      "url": "https://update.equno.com/releases/HopSlate_1.0.1_aarch64.dmg",
      "sha256": "<填 64 位小写 sha256，可选>"
    },
    "macos-x86_64": {
      "url": "https://update.equno.com/releases/HopSlate_1.0.1_x64.dmg",
      "sha256": "<可选>"
    },
    "windows-x86_64": {
      "url": "https://update.equno.com/releases/HopSlate_1.0.1_x64-setup.exe",
      "sha256": "<可选>"
    },
    "linux-x86_64": {
      "url": "https://update.equno.com/releases/HopSlate_1.0.1_amd64.AppImage",
      "sha256": "<可选>"
    }
  }
}
```

### 字段说明
- `version`：语义化版本号（如 `"1.0.1"` 或 `"v1.0.1"`），客户端按主/次/修订号自动比对。
- `mandatory`：设为 `true` 时会显示「重要更新」徽章并隐藏「跳过此版本」按钮。
- `notes` / `notesEn`：支持 `### 小标题` 与 `- 列表项` 格式，自动按客户端语言切换。
- `sha256`：可选；若提供 64 位 SHA-256，客户端在下载完成后会自动校验完整性，校验失败自动删除并拒绝安装。

---

## 2. 生成安装包 SHA-256

```sh
shasum -a 256 HopSlate_1.0.1_aarch64.dmg HopSlate_1.0.1_x64-setup.exe
```

---

## 3. Nginx 参考配置

```nginx
server {
    listen 443 ssl http2;
    server_name update.equno.com;

    root /var/www/hopslate-updates;

    location = /latest.json {
        default_type application/json;
        add_header Cache-Control "no-cache, max-age=60";
    }

    location /releases/ {
        add_header Cache-Control "public, max-age=31536000, immutable";
    }
}
```
