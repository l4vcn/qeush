import { invoke } from "@tauri-apps/api/core";
import { useCallback, useSyncExternalStore } from "react";

interface ServerMetrics {
  cpuTotalTicks: number;
  cpuIdleTicks: number;
  memoryTotalBytes: number;
  memoryUsedBytes: number;
  diskTotalBytes: number;
  diskUsedBytes: number;
}

export interface ServerMetricsSample {
  data: ServerMetrics;
  cpuPercent?: number;
  sampledAt: number;
}

type MetricsState =
  | { status: "loading" }
  | { status: "ready"; sample: ServerMetricsSample }
  | { status: "unsupported" | "error"; message: string };

interface MetricsPoll {
  sessionId: string;
  listeners: Set<() => void>;
  snapshot: MetricsState;
  pending: boolean;
  previous?: ServerMetricsSample;
  nextSampleAt: number;
  timer?: ReturnType<typeof setTimeout>;
  onVisibilityChange: () => void;
}

const SAMPLE_INTERVAL_MS = 10_000;
const CPU_BASELINE_INTERVAL_MS = 1_500;
const MAX_ACTIVE_SAMPLES = 4;
const MAX_CACHED_SESSIONS = 24;
const LOADING: MetricsState = { status: "loading" };
const polls = new Map<string, MetricsPoll>();
const queuedPolls = new Set<MetricsPoll>();
let activeSamples = 0;

export function metricPercent(used: number, total: number) {
  return Math.max(0, Math.min(100, Math.round(used * 100 / total)));
}

function cpuPercent(data: ServerMetrics, previous: ServerMetrics) {
  const ticks = data.cpuTotalTicks - previous.cpuTotalTicks;
  const idle = data.cpuIdleTicks - previous.cpuIdleTicks;
  if (ticks > 0 && idle >= 0 && idle <= ticks) {
    return metricPercent(ticks - idle, ticks);
  }
}

function canSample(poll: MetricsPoll) {
  return poll.listeners.size > 0 && !document.hidden && !poll.pending
    && (poll.snapshot.status === "loading" || poll.snapshot.status === "ready");
}

function schedule(poll: MetricsPoll) {
  clearTimeout(poll.timer);
  poll.timer = undefined;
  if (!canSample(poll)) {
    queuedPolls.delete(poll);
    return;
  }
  const delay = poll.nextSampleAt - Date.now();
  if (delay > 0) {
    queuedPolls.delete(poll);
    poll.timer = setTimeout(() => schedule(poll), delay);
  } else {
    queuedPolls.add(poll);
    dispatchQueuedSamples();
  }
}

function dispatchQueuedSamples() {
  for (const poll of queuedPolls) {
    if (activeSamples >= MAX_ACTIVE_SAMPLES) break;
    queuedPolls.delete(poll);
    if (canSample(poll)) void sample(poll);
  }
}

function notify(poll: MetricsPoll) {
  for (const listener of poll.listeners) listener();
}

function trimCache() {
  if (polls.size <= MAX_CACHED_SESSIONS) return;
  for (const [id, poll] of polls) {
    if (poll.listeners.size === 0 && !poll.pending) polls.delete(id);
    if (polls.size <= MAX_CACHED_SESSIONS) return;
  }
}

async function sample(poll: MetricsPoll) {
  poll.pending = true;
  activeSamples += 1;
  try {
    const data = await invoke<ServerMetrics>("sample_server_metrics", { sessionId: poll.sessionId });
    const sampledAt = Date.now();
    const previous = poll.previous;
    const hasRecentBaseline = previous && sampledAt - previous.sampledAt <= 2 * SAMPLE_INTERVAL_MS;
    const reading = { data, sampledAt, cpuPercent: hasRecentBaseline ? cpuPercent(data, previous.data) : undefined };
    poll.previous = reading;
    poll.snapshot = { status: "ready", sample: reading };
    poll.nextSampleAt = sampledAt + (hasRecentBaseline ? SAMPLE_INTERVAL_MS : CPU_BASELINE_INTERVAL_MS);
  } catch (cause) {
    const message = String(cause);
    const status = message.includes("Metrics require a remote Linux host") ? "unsupported" : "error";
    poll.snapshot = { status, message };
    poll.previous = undefined;
  } finally {
    poll.pending = false;
    activeSamples -= 1;
    notify(poll);
    schedule(poll);
    dispatchQueuedSamples();
    trimCache();
  }
}

function subscribe(sessionId: string, listener: () => void) {
  let poll = polls.get(sessionId);
  if (!poll) {
    const created: MetricsPoll = {
      sessionId,
      listeners: new Set(),
      snapshot: LOADING,
      pending: false,
      nextSampleAt: 0,
      onVisibilityChange: () => schedule(created),
    };
    polls.set(sessionId, created);
    poll = created;
  }

  const current = poll;
  current.listeners.add(listener);
  if (current.listeners.size === 1) {
    document.addEventListener("visibilitychange", current.onVisibilityChange);
    schedule(current);
  }
  trimCache();
  return () => {
    current.listeners.delete(listener);
    if (current.listeners.size === 0) {
      document.removeEventListener("visibilitychange", current.onVisibilityChange);
      schedule(current);
      trimCache();
    }
  };
}

export function useServerMetrics(sessionId: string | null | undefined, enabled = true) {
  // The inline strip and tools use the same sampler. Switching away removes its timer.
  const listen = useCallback((listener: () => void) => {
    if (sessionId && enabled) return subscribe(sessionId, listener);
    return () => {};
  }, [sessionId, enabled]);
  const read = useCallback(() => sessionId ? polls.get(sessionId)?.snapshot ?? LOADING : LOADING, [sessionId]);
  return useSyncExternalStore(listen, read, () => LOADING);
}

export function retryServerMetrics(sessionId: string) {
  const poll = polls.get(sessionId);
  if (poll?.snapshot.status !== "unsupported" && poll?.snapshot.status !== "error") return;
  poll.snapshot = LOADING;
  poll.nextSampleAt = 0;
  notify(poll);
  schedule(poll);
}
