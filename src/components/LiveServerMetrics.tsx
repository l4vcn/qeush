import { Activity, RefreshCw } from "lucide-react";
import { formatBytes } from "../lib/ipc";
import { metricPercent, retryServerMetrics, useServerMetrics } from "../lib/serverMetrics";
import { useT } from "../stores/settingsStore";

interface LiveServerMetricsProps {
  sessionId: string;
  title: string;
}

export function LiveServerMetrics({ sessionId, title }: LiveServerMetricsProps) {
  const { sessionTools: t } = useT();
  const state = useServerMetrics(sessionId);

  const sample = state.status === "ready" ? state.sample : undefined;
  const readings = [
    { label: "CPU", value: sample?.cpuPercent, detail: sample ? t.cpuBaseline : undefined },
    {
      label: t.memory,
      value: sample ? metricPercent(sample.data.memoryUsedBytes, sample.data.memoryTotalBytes) : undefined,
      detail: sample ? `${formatBytes(sample.data.memoryUsedBytes)} / ${formatBytes(sample.data.memoryTotalBytes)}` : undefined,
    },
    {
      label: t.disk,
      value: sample ? metricPercent(sample.data.diskUsedBytes, sample.data.diskTotalBytes) : undefined,
      detail: sample ? `${formatBytes(sample.data.diskUsedBytes)} / ${formatBytes(sample.data.diskTotalBytes)}` : undefined,
    },
  ];

  return (
    <div role="group" aria-label={`${t.metrics} · ${title}`} aria-busy={state.status === "loading"}
      className="terminal-pane-metrics flex min-w-0 items-center gap-1.5 text-[10px] leading-tight text-[var(--nt-text-3)]">
      <span title={t.metrics} className="shrink-0 text-[var(--nt-sky-text)]">
        <Activity size={12} aria-hidden="true" />
      </span>
      {state.status === "unsupported" || state.status === "error" ? (
        <>
          <span role="status" title={state.message} className="min-w-0 max-w-40 truncate">
            {state.status === "unsupported" ? t.metricsLinuxOnly : t.metricsUnavailable}
          </span>
          {state.status === "error" && (
            <button type="button" aria-label={t.metricsRetry} title={t.metricsRetry}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={() => retryServerMetrics(sessionId)}
              className="grid size-5 shrink-0 cursor-pointer place-items-center rounded text-[var(--nt-text-2)] hover:bg-[var(--nt-bg-hover)] focus-visible:outline-2 focus-visible:outline-sky-500">
              <RefreshCw size={11} aria-hidden="true" />
            </button>
          )}
        </>
      ) : (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          {readings.map(({ label, value, detail }) => (
            <span key={label} title={value === undefined ? (detail ?? t.loading) : (label === "CPU" ? undefined : detail)}
              className="inline-flex items-center gap-1 whitespace-nowrap">
              {label} <span className="min-w-[4ch] font-mono font-semibold tabular-nums text-[var(--nt-text-2)]">{value === undefined ? "—" : `${value}%`}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
