export function formatDrainingDetail(draining) {
  const n = draining?.activeCount ?? 0;
  return n > 0 ? `新版本就绪，当前 ${n} 个任务结束后自动平滑切换（可正常对话）` : "新版本就绪，即将自动平滑切换...";
}

/**
 * Resolves the effective UI connection banner state so that transient "online" signals
 * (such as SSE `hello` on refresh or Electron `desktop:service-status`) never clobber
 * an active server `draining` banner before the Watchdog restart completes.
 */
export function resolveConnectionState({ requestedState, requestedDetail = "", draining = null }) {
  if (requestedState === "online" && draining?.draining) {
    return {
      state: "reconnecting",
      detail: formatDrainingDetail(draining),
      suppressedOnline: true,
    };
  }
  return {
    state: requestedState,
    detail: requestedDetail,
    suppressedOnline: false,
  };
}
