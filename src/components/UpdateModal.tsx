import {
  AlertCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  X,
} from "lucide-react";
import { useEffect } from "react";
import { formatBytes } from "../lib/ipc";
import { useSettingsStore } from "../stores/settingsStore";
import { useUpdateStore } from "../stores/updateStore";

function renderReleaseNotes(raw: string) {
  const lines = raw
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd());

  return lines.map((line, idx) => {
    const trimmed = line.trim();
    if (!trimmed) return <div key={idx} className="h-2" />;
    if (trimmed.startsWith("### ")) {
      return (
        <h4 key={idx} className="mt-2 mb-1 text-xs font-semibold text-[var(--nt-text-1)]">
          {trimmed.slice(4)}
        </h4>
      );
    }
    if (trimmed.startsWith("## ")) {
      return (
        <h4 key={idx} className="mt-2 mb-1 text-[13px] font-semibold text-[var(--nt-text-1)]">
          {trimmed.slice(3)}
        </h4>
      );
    }
    if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
      return (
        <div key={idx} className="flex items-start gap-2 text-xs leading-relaxed text-[var(--nt-text-2)]">
          <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-[var(--nt-sky-text)]" />
          <span>{trimmed.slice(2)}</span>
        </div>
      );
    }
    return (
      <p key={idx} className="text-xs leading-relaxed text-[var(--nt-text-2)]">
        {trimmed}
      </p>
    );
  });
}

export function UpdateModal() {
  const locale = useSettingsStore((s) => s.resolvedLocale);
  const isZh = locale === "zh";
  const {
    status,
    info,
    modalOpen,
    downloading,
    progress,
    downloadedPath,
    errorMessage,
    closeModal,
    checkForUpdate,
    skipCurrentUpdate,
    startDownload,
  } = useUpdateStore();

  useEffect(() => {
    if (!modalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !downloading) closeModal();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [modalOpen, downloading, closeModal]);

  if (!modalOpen) return null;

  const notesText =
    (!isZh && info?.notesEn?.trim()) ||
    info?.notes?.trim() ||
    (isZh ? "包含稳定性改进与体验优化。" : "Includes stability improvements and bug fixes.");

  const stageLabel = () => {
    if (!progress) return "";
    switch (progress.stage) {
      case "connecting":
        return isZh ? "正在连接更新服务器..." : "Connecting to update server...";
      case "downloading":
        return isZh ? "正在下载安装包..." : "Downloading installer...";
      case "verifying":
        return isZh ? "正在校验 SHA-256 完整性..." : "Verifying SHA-256 checksum...";
      case "launching":
        return isZh ? "正在打开安装程序..." : "Launching installer...";
      default:
        return progress.stage;
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-center bg-[var(--nt-backdrop)] p-4 backdrop-blur-sm"
      onClick={(e) => {
        if (e.target === e.currentTarget && !downloading) closeModal();
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        className="w-full max-w-[460px] overflow-hidden rounded-2xl border border-[var(--nt-border-strong)] bg-[var(--nt-bg-modal)] shadow-2xl"
      >
        <header className="flex items-center gap-2.5 border-b border-[var(--nt-border-subtle)] px-5 py-3.5">
          <span className="grid size-8 place-items-center rounded-xl bg-[var(--nt-sky-bg)] text-[var(--nt-sky-text)]">
            <Sparkles size={16} />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-[var(--nt-text-1)]">
              {status === "available"
                ? isZh
                  ? `发现新版本 v${info?.latestVersion}`
                  : `Update Available: v${info?.latestVersion}`
                : isZh
                  ? "软件更新"
                  : "Software Update"}
            </h2>
            <p className="text-[11px] text-[var(--nt-text-3)]">update.qeuno.com</p>
          </div>
          {!downloading && (
            <button
              type="button"
              onClick={closeModal}
              aria-label={isZh ? "关闭" : "Close"}
              className="chrome-icon"
            >
              <X size={16} />
            </button>
          )}
        </header>

        <div className="space-y-4 px-5 py-4">
          {status === "checking" && (
            <div className="flex flex-col items-center justify-center gap-2.5 py-8 text-center">
              <Loader2 size={24} className="animate-spin text-[var(--nt-sky-text)]" />
              <div className="text-xs font-medium text-[var(--nt-text-1)]">
                {isZh ? "正在从 update.qeuno.com 检查更新..." : "Checking update.qeuno.com for updates..."}
              </div>
            </div>
          )}

          {status === "up-to-date" && info && (
            <div className="flex flex-col items-center justify-center gap-2 py-6 text-center">
              <CheckCircle2 size={28} className="text-[var(--nt-emerald-text)]" />
              <div className="text-sm font-semibold text-[var(--nt-text-1)]">
                {isZh ? "当前已是最新版本" : "You're Up to Date"}
              </div>
              <p className="text-xs text-[var(--nt-text-3)]">
                Qeush v{info.currentVersion}
              </p>
            </div>
          )}

          {status === "error" && (
            <div className="space-y-3 py-2">
              <div className="flex items-start gap-2.5 rounded-xl border border-[var(--nt-rose-border)] bg-[var(--nt-rose-bg)] p-3 text-xs text-[var(--nt-rose-text)]">
                <AlertCircle size={16} className="mt-0.5 shrink-0" />
                <div className="min-w-0 flex-1 break-words">
                  <div className="font-semibold">
                    {isZh ? "检查更新失败" : "Update Check Failed"}
                  </div>
                  <div className="mt-0.5 opacity-90">{errorMessage}</div>
                </div>
              </div>
            </div>
          )}

          {status === "available" && info && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--nt-border)] bg-[var(--nt-bg-input)] px-3.5 py-2.5">
                <div className="flex items-center gap-2 text-xs">
                  <span className="font-mono text-[var(--nt-text-3)]">v{info.currentVersion}</span>
                  <span className="text-[var(--nt-text-3)]">→</span>
                  <span className="rounded-md bg-[var(--nt-sky-bg)] px-2 py-0.5 font-mono font-semibold text-[var(--nt-sky-text)]">
                    v{info.latestVersion}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {info.mandatory && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-[var(--nt-amber-bg)] px-2 py-0.5 text-[10px] font-semibold text-[var(--nt-amber-text)]">
                      <ShieldAlert size={11} />
                      {isZh ? "重要更新" : "Important"}
                    </span>
                  )}
                  {info.pubDate && (
                    <span className="text-[11px] text-[var(--nt-text-3)]">{info.pubDate}</span>
                  )}
                </div>
              </div>

              <div>
                <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--nt-text-3)]">
                  {isZh ? "更新内容" : "Release Notes"}
                </div>
                <div className="max-h-52 overflow-y-auto rounded-xl border border-[var(--nt-border)] bg-[var(--nt-bg-input)] p-3.5 space-y-1">
                  {renderReleaseNotes(notesText)}
                </div>
              </div>

              {downloading && progress && (
                <div className="space-y-1.5 rounded-xl border border-[var(--nt-sky-border)] bg-[var(--nt-sky-bg)] p-3">
                  <div className="flex items-center justify-between text-xs font-medium text-[var(--nt-text-1)]">
                    <span className="flex items-center gap-1.5">
                      <Loader2 size={13} className="animate-spin text-[var(--nt-sky-text)]" />
                      {stageLabel()}
                    </span>
                    <span className="font-mono text-[11px] text-[var(--nt-sky-text)]">
                      {progress.percent !== null && progress.percent !== undefined
                        ? `${progress.percent}%`
                        : formatBytes(progress.downloadedBytes)}
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--nt-bg-elevated)]">
                    <div
                      className="h-full rounded-full bg-sky-500 transition-all duration-150"
                      style={{ width: `${progress.percent ?? 15}%` }}
                    />
                  </div>
                  {progress.totalBytes && (
                    <div className="text-right font-mono text-[10px] text-[var(--nt-text-3)]">
                      {formatBytes(progress.downloadedBytes)} / {formatBytes(progress.totalBytes)}
                    </div>
                  )}
                </div>
              )}

              {downloadedPath && !downloading && (
                <div className="flex items-start gap-2 rounded-xl border border-[var(--nt-emerald-border)] bg-[var(--nt-emerald-bg)] p-3 text-xs text-[var(--nt-emerald-text)]">
                  <CheckCircle2 size={15} className="mt-0.5 shrink-0" />
                  <div className="min-w-0 flex-1 break-all">
                    {isZh
                      ? `安装包已下载并启动：${downloadedPath}`
                      : `Installer downloaded and launched: ${downloadedPath}`}
                  </div>
                </div>
              )}

              {errorMessage && !downloading && (
                <div className="flex items-start gap-2 rounded-xl border border-[var(--nt-rose-border)] bg-[var(--nt-rose-bg)] p-3 text-xs text-[var(--nt-rose-text)]">
                  <AlertCircle size={15} className="mt-0.5 shrink-0" />
                  <div className="min-w-0 flex-1 break-words">{errorMessage}</div>
                </div>
              )}
            </>
          )}
        </div>

        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--nt-border-subtle)] bg-[var(--nt-bg-subtle)] px-5 py-3">
          {status === "available" && info ? (
            <>
              <div className="flex items-center gap-2">
                {!info.mandatory && (
                  <button
                    type="button"
                    disabled={downloading}
                    onClick={skipCurrentUpdate}
                    className="rounded-lg px-2.5 py-1.5 text-xs text-[var(--nt-text-3)] hover:bg-[var(--nt-bg-hover)] hover:text-[var(--nt-text-1)] disabled:opacity-40 cursor-pointer"
                  >
                    {isZh ? "跳过此版本" : "Skip Version"}
                  </button>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={downloading}
                  onClick={closeModal}
                  className="rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--nt-text-2)] hover:text-[var(--nt-text-1)] disabled:opacity-40 cursor-pointer"
                >
                  {isZh ? "暂不更新" : "Not Now"}
                </button>
                {info.downloadUrl ? (
                  <button
                    type="button"
                    disabled={downloading}
                    onClick={() => void startDownload()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm hover:bg-sky-400 disabled:opacity-50 cursor-pointer"
                  >
                    {downloading ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
                    {downloading
                      ? isZh
                        ? "下载中..."
                        : "Downloading..."
                      : isZh
                        ? "立即更新"
                        : "Update Now"}
                  </button>
                ) : info.homepage ? (
                  <a
                    href={info.homepage}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm hover:bg-sky-400"
                  >
                    <ExternalLink size={13} />
                    {isZh ? "前往下载" : "Download Page"}
                  </a>
                ) : null}
              </div>
            </>
          ) : (
            <>
              <div />
              <div className="flex items-center gap-2">
                {status === "error" && (
                  <button
                    type="button"
                    onClick={() => void checkForUpdate(true)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--nt-border)] bg-[var(--nt-bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--nt-text-1)] hover:border-[var(--nt-sky-border)] cursor-pointer"
                  >
                    <RefreshCw size={12} />
                    {isZh ? "重试" : "Retry"}
                  </button>
                )}
                <button
                  type="button"
                  onClick={closeModal}
                  className="rounded-lg bg-sky-500 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-sky-400 cursor-pointer"
                >
                  {isZh ? "知道了" : "Done"}
                </button>
              </div>
            </>
          )}
        </footer>
      </section>
    </div>
  );
}
