import { core, type Snapshot } from "./api";
import { element } from "./dom";
export function createConnectionSettings(refresh: () => Promise<void>) {
  const box = element<HTMLInputElement>("ipv4-compatibility"),
    result = element("connection-settings-result");
  let snapshot: Snapshot | null = null,
    task: Promise<void> | null = null;
  let failure: string | null = null,
    confirmed: { revision: number; checked: boolean } | null = null,
    uncertain = false;
  function render(value: Snapshot) {
    snapshot = value;
    if (confirmed && value.settings.connectionRevision >= confirmed.revision)
      confirmed = null;
    if (!task) {
      box.checked =
        confirmed?.checked ??
        value.settings.profile.connection.ipv4Compatibility;
      uncertain = false;
    }
    box.disabled =
      !!task ||
      uncertain ||
      !value.core.initialized ||
      value.closing ||
      !!value.storageError ||
      value.settings.profile.mode !== "generated";
    box.setAttribute(
      "aria-description",
      value.settings.profile.mode === "generated"
        ? "仅使用 IPv4 访问业务网站；仅 IPv6 网站可能不可用。保存后需重新连接生效。"
        : "原始配置的 IPv4 / IPv6 行为由配置文件决定。",
    );
  }
  box.onchange = () => {
    if (!snapshot || task) return;
    const expected =
        confirmed?.revision ?? snapshot.settings.connectionRevision,
      desired = box.checked;
    box.disabled = true;
    failure = null;
    result.textContent = "正在保存…";
    task = (async () => {
      try {
        const saved = await core.saveConnection(expected, {
          ipv4Compatibility: desired,
        });
        confirmed = {
          revision: saved.connectionRevision,
          checked: saved.profile.connection.ipv4Compatibility,
        };
        box.checked = confirmed.checked;
        result.textContent = "已保存，下次连接或应用并重连后生效";
      } catch (e) {
        failure = String(e);
        uncertain = true;
        result.textContent = `保存未确认：${e}`;
      }
      try {
        await refresh();
        uncertain = false;
      } catch (e) {
        result.textContent += `；状态刷新失败：${e}`;
        failure ??= `状态刷新失败：${e}`;
      }
    })().finally(() => {
      task = null;
      if (snapshot && !uncertain) render(snapshot);
    });
  };
  return {
    render,
    beforeConnect: async () => {
      const pending = task;
      if (pending) await pending;
      if (uncertain || (pending && failure))
        throw new Error(failure ?? "连接设置尚未确认，请刷新后重试");
    },
    wait: async () => {
      if (task) await task;
    },
  };
}
