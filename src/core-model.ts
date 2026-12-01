import type { Snapshot } from "./api";
export function corePresentation(s: Snapshot) {
  const managed = s.settings.coreSource.mode === "managed",
    m = s.core.maintenance,
    busy = s.core.maintaining || ["checking", "downloading", "preparing"].includes(m.phase),
    installed = s.settings.managed.active?.version,
    prepared = m.preparedVersion,
    wait = s.core.adoptionWait;
  const version = managed
    ? `应用管理 · ${installed ? "sing-box " + installed : "尚未安装"}${s.runtime.pid && s.runtime.version ? ` · 正在运行 ${s.runtime.version}` : ""}`
    : `本机核心 · ${s.settings.coreSource.mode === "external" ? s.settings.coreSource.path : ""}`;
  const retrying = !!m.error || (m.phase === "paused" && !prepared);
  let state = !s.core.initialized
    ? "正在恢复核心状态"
    : !managed
      ? "本机核心由你手动管理"
      : busy
        ? m.phase === "checking"
          ? "正在查找官方核心"
          : m.phase === "downloading"
            ? `正在下载核心 · ${(m.downloadedBytes / 1048576).toFixed(1)} MiB${m.totalBytes ? ` / ${(m.totalBytes / 1048576).toFixed(1)} MiB` : ""}`
            : "正在校验并更新核心…"
        : m.error
          ? s.core.usable
            ? "更新未完成，当前核心仍可使用"
            : "核心准备未完成"
          : prepared
            ? `sing-box ${prepared} 已准备，${({
                running: "断开后更新",
                cleanup: "等待清理完成",
                busy: "等待当前操作完成",
                firstStart: "当前版本尚未成功启动，可直接使用新版",
                paused: "更新已暂停",
                automaticDisabled: "自动更新已关闭",
                sourceChanged: "核心来源已改变",
                closing: "应用正在退出",
                notPrepared: "等待校验",
              } as const)[wait ?? "notPrepared"]}`
            : m.phase === "paused"
              ? "核心维护已暂停，可明确重试"
              : s.core.usable
                ? s.runtime.pid
                  ? "当前核心运行中"
                  : s.settings.profile.mode === "generated"
                    ? "核心已就绪，首次连接需系统授权"
                    : "核心已就绪"
                : "正在准备核心";
  if (managed && !busy && !m.error && prepared && wait === null)
    state = `sing-box ${prepared} 已准备，即将更新`;
  if (
    managed && !busy && !m.error && prepared && wait === "running" &&
    (!s.settings.updatePreferences.automaticCore || m.phase === "paused" || s.settings.managed.trial)
  ) state = `sing-box ${prepared} 已准备，断开后可手动使用`;
  if (managed && !busy && !prepared && !m.error && m.phase === "idle") {
    if (m.candidate && m.candidate.version !== installed)
      state = `可更新至 sing-box ${m.candidate.version}`;
    else if (s.core.notice) state = s.core.notice;
  }
  const blocked = !!prepared && ["running", "cleanup", "busy", "sourceChanged", "closing"].includes(wait ?? "");
  return {
    version,
    state,
    busy,
    managed,
    error: managed ? (m.error ?? m.warning) : null,
    showAction: managed && !blocked && (busy || !!m.error || (!!prepared && wait !== null) || (!!m.candidate && m.candidate.version !== installed) || m.phase === "paused"),
    retry: s.core.canRetry && managed && !busy && !blocked,
    cancel: managed && busy,
    retryLabel: retrying
      ? m.failureKind === "compatibility" ? "重新校验" : "重试"
      : prepared ? "使用新版" : "更新核心",
    action: retrying ? ("retry" as const) : ("update" as const),
  };
}
