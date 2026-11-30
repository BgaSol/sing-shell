import type { ConnectionActions } from "./connection-actions";
import { authorizationLabel, connectionReady } from "./session-model";
import { core, type Snapshot } from "./api";
import { element } from "./dom";
import { describeNode } from "./node-region";
import { nodeLabel } from "./node-presentation";
export function createShell(
  changed: () => Promise<void>,
  actions: ConnectionActions,
  navigate: (page: string) => void,
  resetLocal: () => void,
) {
  let snapshot: Snapshot | null = null,
    localError: string | null = null,
    readIssue: string | null = null;
  let nodeSignature = "";
  const error = (reason: unknown) => {
    localError = String(reason);
    element("error").textContent = localError;
    element("error").hidden = false;
  };
  const action = async (task: () => Promise<unknown>) => {
    localError = null;
    try {
      await task();
      await changed();
    } catch (e) {
      error(e);
    }
  };
  element("reconnect").onclick = () =>
    void actions.connect({ action: "reconnect" });
  element("stop").onclick = () => void actions.stop();
  element("start").onclick = () => {
    if (!snapshot) return;
    if (
      snapshot.settings.profile.mode === "generated" &&
      !snapshot.settings.profile.selectedNode
    ) {
      navigate("nodes");
      return;
    }
    void actions.connect({ action: "start" });
  };
  element("reset-settings").onclick = () =>
    void action(async () => {
      const backup = await core.reset();
      resetLocal();
      element("reset-result").textContent = `已备份到 ${backup}`;
    });
  return {
    error,
    readError(reason: unknown) {
      readIssue = reason == null ? null : String(reason);
      if (snapshot) this.render(snapshot);
    },
    render(s: Snapshot) {
      snapshot = s;
      const c = s.core,
        raw = s.settings.profile.mode === "externalConfig",
        running = connectionReady(s),
        busy = s.runtimeBusy || s.closing || actions.pending;
      const label =
        c.phase === "authorizing"
          ? authorizationLabel(c.authorizationStage)
          : ((
              {
                running: raw ? "运行中" : "已连接",
                preparing: "正在准备",
                starting: "正在连接",
                stopping: "正在断开",
                stopped: "未连接",
                failed: "连接失败",
                cleanupRequired: "待清理",
                checking: "正在校验",
              } as Record<string, string>
            )[c.phase] ?? "正在读取");
      element("status").textContent = label;
      element("status").dataset.state = c.phase;
      const node = raw
        ? null
        : (c.runningNode ??
          c.target ??
          s.settings.profile.nodes.find(
            (n) => n.id === s.settings.profile.selectedNode,
          ) ??
          null);
      const nextNodeSignature = JSON.stringify([raw, node?.id, node?.name]);
      if (nextNodeSignature !== nodeSignature) {
        nodeSignature = nextNodeSignature;
        const target = element("connection-node");
        if (node) target.replaceChildren(nodeLabel(describeNode(node.name)));
        else target.textContent = raw ? "原始配置" : "选择一个节点开始";
      }
      element("connection-summary").textContent = c.reconnectBlockedReason
        ? c.reconnectBlockedReason
        : c.target && running
          ? `正在准备 ${c.target.name}，当前连接继续运行`
          : raw
            ? "原始配置 · 连接行为由配置文件控制"
            : running
              ? c.runningConnectionOptions?.ipv4Compatibility
                ? "TUN · IPv4 兼容"
                : "TUN 已就绪"
              : c.phase === "cleanupRequired"
                ? "网络尚未释放，请重试清理"
                : "TUN";
      const stop = element<HTMLButtonElement>("stop");
      stop.hidden = !c.canStop && !actions.waiting;
      stop.disabled =
        actions.action === "stop" || (!c.canStop && !actions.waiting);
      stop.textContent =
        c.phase === "cleanupRequired"
          ? "重试清理"
          : actions.waiting && !running
            ? "取消"
            : !running && busy && !c.runningNode && !s.runtime.pid
              ? "取消"
              : raw
                ? "停止"
                : "断开";
      const start = element<HTMLButtonElement>("start");
      start.hidden = c.canStop || actions.waiting;
      start.disabled =
        busy ||
        !!s.storageError ||
        (raw
          ? !c.canStart
          : s.settings.profile.selectedNode
            ? !c.canConnect
            : false);
      start.textContent = raw
        ? "启动配置"
        : s.settings.profile.selectedNode
          ? "连接"
          : "选择节点";
      const reconnect = element<HTMLButtonElement>("reconnect");
      reconnect.hidden =
        raw || (!running && c.connectionAction !== "reconnect");
      reconnect.disabled = busy || !c.canReconnect;
      reconnect.classList.toggle("primary", c.pendingChanges);
      reconnect.textContent =
        c.connectionAction === "reconnect" ||
        (actions.action === "reconnect" && !actions.waiting)
          ? "正在重连…"
          : "重新连接";
      reconnect.title =
        c.reconnectBlockedReason ??
        (c.pendingChanges
          ? "采用当前节点和连接设置的已保存更改"
          : "重新连接当前节点");
      reconnect.setAttribute(
        "aria-description",
        c.pendingChanges
          ? "有已保存的更改尚未采用，重新连接后生效"
          : "当前连接已采用保存的设置",
      );
      const issue =
        s.storageError ??
        c.configError ??
        s.runtime.error ??
        actions.issue ??
        readIssue ??
        localError;
      element("error").textContent = issue ?? "";
      element("error").hidden = !issue;
      element("storage-recovery").hidden = !s.storageError;
    },
  };
}
