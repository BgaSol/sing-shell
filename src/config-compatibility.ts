import { core, type Snapshot } from "./api";
import { element } from "./dom";
import type { Modal } from "./modal";

export function createConfigCompatibility(
  modal: Modal,
  refresh: () => Promise<void>,
) {
  let snapshot: Snapshot | null = null,
    task: Promise<void> | null = null,
    wasRaw = false;
  const result = element("compatibility-result");
  function run(action: () => Promise<unknown>) {
    if (!snapshot || task) return;
    result.textContent = "正在处理…";
    task = (async () => {
      try {
        await action();
        result.textContent = "";
      } catch (e) {
        result.textContent = String(e);
      }
      try {
        await refresh();
      } catch (e) {
        result.textContent += ` 状态刷新失败：${e}`;
      }
    })().finally(() => {
      task = null;
      if (snapshot) render(snapshot);
    });
    if (snapshot) render(snapshot);
  }
  element("choose-config").onclick = () => run(() => core.choose("config"));
  element("choose-core").onclick = () => run(() => core.choose("core"));
  element("return-tun").onclick = () =>
    run(async () => {
      if (!snapshot) return;
      const expected = snapshot.settings.nodesRevision;
      if (
        snapshot.runtime.pid ||
        snapshot.settings.coreSource.mode === "external"
      ) {
        if (
          (await modal.decision(
            "返回 TUN 连接",
            "当前连接将断开，并使用官方受管核心。外部配置和核心文件保持原样。",
          )) !== "save"
        )
          return;
      }
      await core.useTun(expected);
    });
  function render(s: Snapshot) {
    snapshot = s;
    const raw = s.settings.profile.mode === "externalConfig";
    const details = element<HTMLDetailsElement>("config-compatibility");
    if (raw && !wasRaw) details.open = true;
    wasRaw = raw;
    element("compatibility-state").textContent = raw
      ? "当前使用原始配置"
      : "默认使用 TUN；仅在需要完整 sing-box 配置时使用。";
    element("external-config-row").hidden = !raw;
    element("return-tun").hidden = !raw;
    element("config-path").textContent = s.settings.pendingConfigPath
      ? `${s.settings.pendingConfigPath} · 等待校验`
      : (s.settings.configPath ?? "尚未选择配置");
    element("external-core-path").textContent =
      s.settings.coreSource.mode === "external"
        ? s.settings.coreSource.path
        : "应用管理的官方 sing-box";
    for (const id of ["choose-config", "choose-core"])
      element<HTMLButtonElement>(id).disabled = !!task || !s.core.canImport;
    element<HTMLButtonElement>("return-tun").disabled =
      !!task || s.runtimeBusy || s.closing || !!s.storageError;
  }
  return {
    render,
    wait: async () => {
      if (task) await task;
    },
  };
}
