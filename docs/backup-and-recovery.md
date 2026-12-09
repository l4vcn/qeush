# 备份与启动恢复

## 升级前备份

1. 如果需要单独迁移工作区，先在应用里把所需工作区逐个导出为 JSON。里面包含布局、主机和跳板配置，凭据留在本机。
2. 结束文件传输，完全退出 HopSlate。
3. 把下面的整个应用数据目录复制到仅你能访问的备份位置。保留同一次备份中的 `hosts.db` 和 `vault.key`，以及目录中已有的数据库附属文件。两份主文件合用可以读取保存的密码和口令，请将它们作为凭据保管。 [SQLite 的 WAL 文件说明](https://www.sqlite.org/wal.html#the_wal_file)

| 系统 | 默认的主机库目录 |
| --- | --- |
| macOS | `~/Library/Application Support/com.nexusterm.client` |
| Windows | `%APPDATA%\com.nexusterm.client` |
| Linux | `$XDG_DATA_HOME/com.nexusterm.client`，未设定时为 `~/.local/share/com.nexusterm.client` |

主机库保存主机、分组、已信任的指纹和 SSH 连接偏好。工作区与语言、外观、终端等偏好属于系统 WebView 的应用数据，主机库备份的范围不含全部 WebView 偏好。升级时保留原安装的系统用户和 WebView 应用数据，另保留一份工作区 JSON 供跨设备迁移。 [Tauri 应用数据目录](https://v2.tauri.app/reference/javascript/api/namespacepath/#appdatadir)

## 在恢复页面处理

- **密钥缺失或损坏**。将与当前数据库配对的 `vault.key` 从备份恢复。如果要恢复整个快照，先退出 HopSlate，完整保留当前目录，再把同一备份中的目录文件一起还原。不同备份的数据库和密钥不可混用。
- **数据目录或数据库不可用**。核对页面显示的目录、访问权限和磁盘状态。若要替换数据库，先退出应用并留存原目录，以便回退。
- 修复目录或补回配对密钥后，可在恢复页面选择**重新检查**。恢复到完整目录快照时，重新打开应用即可。若找不到原密钥，请继续保留现有主机库和已有备份。新密钥无法解密旧凭据。

## 升级或还原后确认

从原用户打开 HopSlate，核对主机数量、分组、已有指纹、SSH 偏好与工作区。用测试主机验证一份已保存凭据和一次跳板连接。若需退回旧版，保留新版目录，使用升级前的同一套备份。
