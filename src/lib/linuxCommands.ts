import type { ResolvedLocale } from "../i18n";

export const linuxCommandCategories = ["logs", "system", "files", "dev"] as const;
export const linuxCommandComponents = ["kubernetes", "k3s", "docker"] as const;
export const linuxCommandGroups = [...linuxCommandCategories, ...linuxCommandComponents] as const;
export type LinuxCommandCategory = (typeof linuxCommandGroups)[number];

type CommandHint = {
  category: LinuxCommandCategory;
  command: string;
  zh: { title: string; detail: string };
  en: { title: string; detail: string };
};

const catalog: readonly CommandHint[] = [
  {
    category: "logs", command: "tail -n 80 -- ./app.log",
    zh: { title: "查看最新日志", detail: "只读查看文件最后 80 行。" },
    en: { title: "Read the latest log lines", detail: "Show the last 80 lines of a log file." },
  },
  {
    category: "logs", command: "grep -Einm 100 -- 'error|fatal|exception|failed|timeout' ./app.log",
    zh: { title: "查找文件中的报错", detail: "忽略大小写，最多显示 100 处匹配及行号。" },
    en: { title: "Find errors in a log file", detail: "Ignore letter case and show up to 100 matching lines with line numbers." },
  },
  {
    category: "logs", command: "tail -n 50 -F -- ./app.log",
    zh: { title: "跟随日志更新", detail: "先看最后 50 行，再查看新增内容。按 Ctrl+C 停止。" },
    en: { title: "Follow a log file", detail: "Show the last 50 lines and follow new output. Press Ctrl+C to stop." },
  },
  {
    category: "logs", command: "journalctl --since '30 min ago' -p warning -n 100 --no-pager",
    zh: { title: "查看最近的系统告警", detail: "在 systemd 系统上，最多显示最近 30 分钟的 100 条警告及更严重的日志。" },
    en: { title: "Check recent system warnings", detail: "On systemd, show up to 100 warnings or more severe messages from the last 30 minutes." },
  },
  {
    category: "logs", command: "journalctl -u my-app.service -n 80 --no-pager",
    zh: { title: "定位某个服务的日志", detail: "将 my-app.service 改成实际服务名，查看最近 80 条记录。" },
    en: { title: "Read one service’s logs", detail: "Replace my-app.service with the real unit name to show its latest 80 entries." },
  },
  {
    category: "system", command: "systemctl --no-pager status my-app.service",
    zh: { title: "检查服务运行状态", detail: "查看 systemd 服务是否运行，以及近期退出信息。" },
    en: { title: "Check a service’s status", detail: "Check whether a systemd service is running and see recent exit details." },
  },
  {
    category: "system", command: "df -h",
    zh: { title: "检查磁盘空间", detail: "查看已挂载文件系统的剩余空间和使用率。" },
    en: { title: "Check free disk space", detail: "Show available space and usage for mounted filesystems." },
  },
  {
    category: "system", command: "free -h",
    zh: { title: "检查内存", detail: "优先查看 available 列估计可用内存。" },
    en: { title: "Check memory", detail: "Look at the available column to estimate how much memory can still be used." },
  },
  {
    category: "system", command: "uptime",
    zh: { title: "检查运行时长和负载", detail: "显示服务器运行时间及最近 1、5、15 分钟的平均负载。" },
    en: { title: "Check uptime and load", detail: "Show uptime and load averages over the last 1, 5 and 15 minutes." },
  },
  {
    category: "system", command: "ss -ltn",
    zh: { title: "查看服务器监听的端口", detail: "列出当前服务器监听的 TCP 地址和端口。" },
    en: { title: "Check listening ports", detail: "List the current server’s listening TCP addresses and ports." },
  },
  {
    category: "files", command: "pwd",
    zh: { title: "确认当前目录", detail: "显示终端所在位置，改文件前可先核对。" },
    en: { title: "Check the current directory", detail: "See your shell’s location before working with files." },
  },
  {
    category: "files", command: "ls -lah -- .",
    zh: { title: "列出当前目录的文件", detail: "显示隐藏文件、大小和权限。" },
    en: { title: "List files in this directory", detail: "Show hidden files, sizes, and permissions." },
  },
  {
    category: "files", command: "ls -ld -- ./app.log",
    zh: { title: "核对文件权限和归属", detail: "仅查看指定路径本身的权限、所有者和文件类型。" },
    en: { title: "Inspect file permissions and owner", detail: "Show the specified path’s permissions, owner, and type." },
  },
  {
    category: "files", command: "head -n 80 -- ./app.log",
    zh: { title: "查看文件的前几行", detail: "读出前 80 行，适合先预览配置或日志。" },
    en: { title: "Preview the start of a text file", detail: "Print the first 80 lines of a config or log file." },
  },
  {
    category: "dev", command: "command -v node",
    zh: { title: "检查命令能否找到", detail: "把 node 改成要找的命令。有输出时可看到其位置或名称。" },
    en: { title: "Check if a command is available", detail: "Replace node with the command you need. If available, the shell prints its path or name." },
  },
  {
    category: "dev", command: "git --no-pager log -5 --oneline",
    zh: { title: "查看最近提交", detail: "在 Git 项目目录查看最近 5 次提交。" },
    en: { title: "Read recent commits", detail: "Show the last five commits in the current Git project." },
  },
  {
    category: "dev", command: "git --no-optional-locks --no-pager diff --stat --no-ext-diff",
    zh: { title: "查看未暂存的改动", detail: "显示文件及增删行数，便于测试前核对。" },
    en: { title: "Summarize unstaged changes", detail: "List changed files and line counts before testing." },
  },
  {
    category: "kubernetes", command: "kubectl config current-context",
    zh: { title: "确认当前集群上下文", detail: "显示 kubectl 当前选择的上下文名称。" },
    en: { title: "Check the current context", detail: "Show the context kubectl is configured to use." },
  },
  {
    category: "kubernetes", command: "kubectl get nodes",
    zh: { title: "查看节点状态", detail: "检查节点是否 Ready，以及使用的 Kubernetes 版本。" },
    en: { title: "Check node status", detail: "Check node readiness and Kubernetes versions." },
  },
  {
    category: "kubernetes", command: "kubectl get pods -n my-namespace -o wide",
    zh: { title: "查看命名空间的 Pod", detail: "查看 Pod 状态、重启次数和所在节点。" },
    en: { title: "List Pods in a namespace", detail: "Check status, restart counts, and assigned nodes." },
  },
  {
    category: "kubernetes", command: "kubectl describe pod my-pod -n my-namespace",
    zh: { title: "检查 Pod 详情和事件", detail: "排查调度失败、镜像拉取失败或探针异常。" },
    en: { title: "Inspect a Pod and its events", detail: "Look for scheduling, image pull, or probe problems." },
  },
  {
    category: "kubernetes", command: "kubectl logs -n my-namespace my-pod -c my-container --tail=100",
    zh: { title: "读取容器最新日志", detail: "读取选中容器的最近 100 行日志。" },
    en: { title: "Read recent container logs", detail: "Show the last 100 log lines for the selected container." },
  },
  {
    category: "kubernetes", command: "kubectl logs -n my-namespace my-pod -c my-container --previous --tail=100",
    zh: { title: "读取重启前的日志", detail: "若上一实例日志仍保留，可查看容器退出前的报错。" },
    en: { title: "Read logs from before a restart", detail: "Check the prior container instance’s last lines if those logs are available." },
  },
  {
    category: "kubernetes", command: "kubectl get events -n my-namespace --field-selector type=Warning --sort-by=.metadata.creationTimestamp",
    zh: { title: "查看命名空间告警", detail: "只显示 Warning 事件，按创建时间排序。" },
    en: { title: "Check namespace warnings", detail: "List Warning events sorted by creation time." },
  },
  {
    category: "kubernetes", command: "kubectl rollout status deployment/my-app -n my-namespace --watch=false",
    zh: { title: "核对部署发布状态", detail: "查看 Deployment 的当前进度，命令返回后即可继续操作。" },
    en: { title: "Check deployment rollout status", detail: "Show the current Deployment rollout status without waiting for completion." },
  },
  {
    category: "k3s", command: "k3s --version",
    zh: { title: "查看 K3s 版本", detail: "显示当前节点上的 K3s 命令版本。" },
    en: { title: "Check the K3s version", detail: "Show the version of K3s installed on this node." },
  },
  {
    category: "k3s", command: "k3s kubectl get nodes",
    zh: { title: "查看 K3s 节点状态", detail: "通过 K3s 自带的 kubectl 查看节点是否就绪。" },
    en: { title: "Check K3s node status", detail: "Check node readiness using the kubectl bundled with K3s." },
  },
  {
    category: "k3s", command: "k3s kubectl get pods -n kube-system",
    zh: { title: "检查 K3s 系统 Pod", detail: "查看 kube-system 中各组件的状态和重启次数。" },
    en: { title: "Check K3s system Pods", detail: "See status and restart counts for Pods in kube-system." },
  },
  {
    category: "k3s", command: "systemctl --no-pager status k3s",
    zh: { title: "检查 K3s 服务端状态", detail: "适用于使用默认 systemd 服务名的 K3s 服务端。" },
    en: { title: "Check the K3s server service", detail: "Show the status of the default K3s server systemd service." },
  },
  {
    category: "k3s", command: "journalctl -u k3s -n 100 --no-pager",
    zh: { title: "读取 K3s 服务端日志", detail: "查看默认 systemd 服务 k3s 的最后 100 条记录。" },
    en: { title: "Read K3s server logs", detail: "Show the last 100 journal entries for the default k3s service." },
  },
  {
    category: "k3s", command: "journalctl -u k3s-agent -n 100 --no-pager",
    zh: { title: "读取 K3s Agent 日志", detail: "在 Agent 节点查看默认服务 k3s-agent 的最后 100 条记录。" },
    en: { title: "Read K3s agent logs", detail: "On an agent node, show the last 100 entries for the default k3s-agent service." },
  },
  {
    category: "docker", command: "docker ps -a",
    zh: { title: "查看所有容器状态", detail: "同时列出运行中和已停止的容器。" },
    en: { title: "List all containers", detail: "Show both running and stopped containers." },
  },
  {
    category: "docker", command: "docker logs --tail 100 my-container",
    zh: { title: "读取 Docker 容器日志", detail: "将示例容器名改为实际名称或 ID，查看最后 100 行。" },
    en: { title: "Read Docker container logs", detail: "Use a real container name or ID to show its last 100 log lines." },
  },
  {
    category: "docker", command: "docker stats --no-stream my-container",
    zh: { title: "查看一次容器资源占用", detail: "查看运行中容器的 CPU、内存等指标快照。" },
    en: { title: "Take one container usage snapshot", detail: "Sample CPU, memory, and other metrics for a running container." },
  },
  {
    category: "docker", command: "docker system df",
    zh: { title: "查看 Docker 磁盘用量", detail: "汇总镜像、容器、卷和构建缓存的磁盘用量。" },
    en: { title: "Check Docker disk usage", detail: "Summarize disk usage from images, containers, volumes, and build cache." },
  },
  {
    category: "docker", command: "docker compose ps --all",
    zh: { title: "查看 Compose 服务状态", detail: "列出当前 Compose 项目的容器，包括已停止的容器。" },
    en: { title: "Check Compose service status", detail: "List the current Compose project’s containers, including stopped ones." },
  },
  {
    category: "docker", command: "docker compose logs --tail 100 my-service",
    zh: { title: "读取 Compose 服务日志", detail: "改用实际服务名，查看每个服务容器最后 100 行日志。" },
    en: { title: "Read Compose service logs", detail: "Use a real service name to show the last 100 lines from each service container." },
  },
];

const componentKeywords: Partial<Record<LinuxCommandCategory, string>> = {
  kubernetes: "kubernetes k8s 集群",
  k3s: "k3s 轻量集群",
  docker: "docker 容器",
};

export function findLinuxCommands(query: string, category: LinuxCommandCategory | "all", locale: ResolvedLocale) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return catalog.filter((hint) => {
    if (category !== "all" && hint.category !== category) return false;
    const text = `${componentKeywords[hint.category] ?? ""} ${hint.command} ${hint.zh.title} ${hint.zh.detail} ${hint.en.title} ${hint.en.detail}`.toLowerCase();
    return terms.every((term) => text.includes(term));
  }).map((hint) => ({ category: hint.category, command: hint.command, ...hint[locale] }));
}
