#!/usr/bin/env bash
set -euo pipefail

DOMAIN="update.equno.com"
WEBROOT="/var/www/eqush-update"

echo "==> 1. 安装 Nginx 与 Certbot..."
if command -v apt-get >/dev/null 2>&1; then
  apt-get update -y
  apt-get install -y nginx certbot python3-certbot-nginx python3
elif command -v dnf >/dev/null 2>&1; then
  dnf install -y nginx certbot python3-certbot-nginx python3
elif command -v yum >/dev/null 2>&1; then
  yum install -y nginx certbot python3-certbot-nginx python3
fi

echo "==> 2. 准备站点目录 ${WEBROOT}..."
mkdir -p "${WEBROOT}/releases"

cat >/etc/nginx/conf.d/update.equno.com.conf <<EOF
server {
    listen 80;
    server_name ${DOMAIN};

    root ${WEBROOT};
    index index.html;

    location = /latest.json {
        default_type application/json;
        add_header Cache-Control "no-cache, max-age=60";
        add_header Access-Control-Allow-Origin "*";
    }

    location /releases/ {
        add_header Cache-Control "public, max-age=31536000, immutable";
        autoindex off;
    }

    location / {
        try_files \$uri \$uri/ =404;
    }
}
EOF

nginx -t
systemctl enable --now nginx
systemctl reload nginx

echo "==> 3. 申请 Let's Encrypt HTTPS 证书..."
certbot --nginx -d "${DOMAIN}" --non-interactive --agree-tos --register-unsafely-without-email --redirect

echo "==> 4. 安装一键发版命令 /usr/local/bin/eqush-publish..."
cat >/usr/local/bin/eqush-publish <<'PUBEOF'
#!/usr/bin/env bash
set -euo pipefail
# 用法: eqush-publish <版本号> <更新说明> [mandatory:true|false]
# 先把 Eqush_<版本号>_aarch64.dmg 与 Eqush_<版本号>_x64-setup.exe 放到 /var/www/eqush-update/releases/
VERSION="${1:?Usage: eqush-publish <version> <notes> [mandatory]}"
NOTES="${2:-### 本次更新内容\n- 稳定性改进与体验优化}"
MANDATORY="${3:-false}"
REL_DIR="/var/www/eqush-update/releases"
DMG="${REL_DIR}/Eqush_${VERSION}_aarch64.dmg"
EXE="${REL_DIR}/Eqush_${VERSION}_x64-setup.exe"

python3 - "$VERSION" "$NOTES" "$MANDATORY" "$DMG" "$EXE" <<'PY'
import hashlib, json, os, sys, datetime
version, notes, mandatory, dmg, exe = sys.argv[1:6]
notes = notes.replace("\\n", "\n")

def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()

platforms = {}
if os.path.isfile(dmg):
    platforms["macos-aarch64"] = {
        "url": f"https://update.equno.com/releases/{os.path.basename(dmg)}",
        "sha256": sha256_file(dmg),
    }
if os.path.isfile(exe):
    platforms["windows-x86_64"] = {
        "url": f"https://update.equno.com/releases/{os.path.basename(exe)}",
        "sha256": sha256_file(exe),
    }

manifest = {
    "version": version,
    "pubDate": datetime.date.today().isoformat(),
    "mandatory": mandatory.lower() == "true",
    "notes": notes,
    "homepage": "https://update.equno.com/",
    "platforms": platforms,
}
with open("/var/www/eqush-update/latest.json", "w", encoding="utf-8") as f:
    json.dump(manifest, f, ensure_ascii=False, indent=2)
print("Published latest.json for v" + version)
PY
PUBEOF
chmod +x /usr/local/bin/eqush-publish

echo "==> 部署完成！验证：curl -fsSL https://${DOMAIN}/latest.json"
