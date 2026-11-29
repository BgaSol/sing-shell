import {
  core,
  type Snapshot,
  type SubscriptionSummary,
  type SubscriptionTask,
} from "./api";
import { button, el, errorText, copyable } from "./dom";
import { changeMessage } from "./node-model";
import type { Modal } from "./modal";

export function createSubscriptions(
  modal: Modal,
  changed: () => Promise<void>,
  notice: (message: string, error?: boolean) => void,
  selected: (id: string) => void,
) {
  let snapshot: Snapshot | null = null,
    task: SubscriptionTask | null = null;
  let handler: ((task: SubscriptionTask) => void) | null = null;
  let reading = false,
    reported = 0;
  async function refresh() {
    if (reading) return;
    reading = true;
    try {
      task = await core.subscriptionTask();
      handler?.(task);
      if (
        task.operationId !== reported &&
        ["succeeded", "failed", "cancelled"].includes(task.phase)
      ) {
        reported = task.operationId;
        if (!handler)
          notice(
            task.phase === "cancelled"
              ? "已取消获取，已有节点保持不变。"
              : task.phase === "failed"
                ? `${task.error ?? "更新失败"}。已有节点仍保留。`
                : `${changeMessage(task.changes!)}${task.skipped ? `；${task.skipped} 个节点未导入` : ""}。当前连接保持不变。`,
            task.phase === "failed",
          );
        if (task.phase === "succeeded")
          await changed().catch((e) =>
            notice(`已更新，读取最新显示失败：${errorText(e)}`, true),
          );
      }
    } finally {
      reading = false;
    }
  }
  async function refreshSource(id: string) {
    try {
      await core.subscriptionRefresh(id);
      notice("正在获取订阅节点…");
      await refresh();
    } catch (e) {
      notice(errorText(e), true);
    }
  }
  function edit(source?: SubscriptionSummary) {
    if (!snapshot || modal.open) return;
    const initial = snapshot;
    let owner: number | null = null,
      ticket: number | null = null,
      epoch = 0,
      fetching = false,
      committed = false,
      changing = !source;
    const name = el("input"),
      url = el("input"),
      result = el("div", "subscription-preview"),
      status = el("p", "hint");
    name.value = source?.name ?? "";
    name.maxLength = 128;
    name.placeholder = "可选，留空自动命名";
    url.type = "url";
    url.required = true;
    url.placeholder = "https://example.com/subscribe";
    url.spellcheck = false;
    url.autocomplete = "off";
    const originalName = name.value;
    modal.show(source ? "管理订阅" : "添加节点订阅", {
      dirty: () => name.value !== originalName || !!url.value || fetching,
      cleanup: () => {
        epoch++;
        handler = null;
        url.value = "";
        if (owner !== null && !committed)
          void core.subscriptionCancel(owner).catch(() => {});
      },
    });
    const token = modal.token;
    const get = button("获取节点", () => void prepare());
    const cancelFetch = button("取消获取", () => {
      invalidate();
      status.textContent = "已取消获取，可修改后重新获取。";
    });
    cancelFetch.hidden = true;
    status.setAttribute("role", "status");
    const save = button(
      source ? "保存名称" : "添加节点",
      () => void submit(),
      "primary",
    );
    save.disabled = !source;
    const urlLabel = el("label", "", "订阅地址");
    urlLabel.append(url);
    urlLabel.hidden = !changing;
    const nameLabel = el("label", "", "订阅名称（可选）");
    nameLabel.append(name);
    modal.content.append(nameLabel);
    if (source) {
      const address = el("div", "actions");
      address.append(
        el("span", "hint", source.host),
        button("更换地址", () => {
          changing = true;
          urlLabel.hidden = false;
          get.hidden = false;
          save.textContent = "保存并更新";
          save.disabled = true;
          url.focus();
        }),
      );
      modal.content.append(address);
    }
    modal.content.append(
      urlLabel,
      el("p", "hint", "仅获取节点，分流使用本机设置。"),
      get,
      cancelFetch,
      status,
      result,
    );
    get.hidden = !changing;
    if (source) {
      let confirming = false;
      const running = initial.core.runningNode;
      const inUse =
        !!initial.runtime.pid &&
        running?.origin.kind === "subscription" &&
        running.origin.id === source.id;
      const remove = button(
        "删除订阅",
        () => {
          if (!confirming) {
            confirming = true;
            remove.textContent = inUse ? "断开并删除" : "确认删除";
            status.textContent = inUse
              ? `将断开当前连接并移除 ${source.count} 个节点。其他订阅、手动节点和分流会保留。`
              : `将删除此订阅及 ${source.count} 个节点。其他来源和分流会保留。`;
            return;
          }
          void modal
            .run(async () => {
              await core.subscriptionRemove(
                source.id,
                source.revision,
                inUse,
                initial.core.sessionId,
              );
              committed = true;
            })
            .then(async (ok) => {
              if (!ok) return;
              modal.close();
              notice("订阅及其节点已删除。");
              await changed().catch((e) =>
                notice(`已删除，读取显示失败：${errorText(e)}`, true),
              );
              selected("all");
            });
        },
        "quiet danger",
      );
      remove.disabled = initial.runtimeBusy || initial.runtime.cleanupPending;
      modal.actions.append(remove);
    }
    modal.actions.append(
      button("取消", () => void modal.mayLeave()),
      save,
    );
    function invalidate() {
      epoch++;
      ticket = null;
      fetching = false;
      get.disabled = false;
      cancelFetch.hidden = true;
      if (owner !== null) {
        void core.subscriptionCancel(owner).catch(() => {});
        owner = null;
      }
      result.replaceChildren();
      status.textContent = "";
      save.disabled = changing;
      modal.error(null);
    }
    name.oninput = invalidate;
    url.oninput = invalidate;
    async function prepare() {
      if (!url.reportValidity() || !url.value.trim() || fetching) return;
      invalidate();
      const request = epoch;
      fetching = true;
      cancelFetch.hidden = false;
      get.disabled = true;
      status.textContent = "正在获取节点…";
      try {
        const receipt = await core.subscriptionPrepare(
          name.value,
          url.value,
          source?.id ?? null,
          source?.revision ?? 0,
        );
        if (!modal.valid(token) || request !== epoch) {
          await core.subscriptionCancel(receipt.operationId);
          return;
        }
        owner = receipt.operationId;
        handler = (value) => {
          if (
            !modal.valid(token) ||
            request !== epoch ||
            value.operationId !== owner
          )
            return;
          if (["failed", "cancelled"].includes(value.phase)) {
            fetching = false;
            cancelFetch.hidden = true;
            get.disabled = false;
            status.textContent = "";
            modal.error(value.error ?? "获取已取消");
          }
          if (
            value.phase !== "ready" ||
            !value.preview ||
            ticket === value.preview.ticket
          )
            return;
          fetching = false;
          cancelFetch.hidden = true;
          get.disabled = false;
          ticket = value.preview.ticket;
          const count = value.preview.items.filter(
            (i) => i.node && !i.error && !i.duplicate,
          ).length;
          status.textContent = `${count} 个可导入节点${value.skipped ? `，${value.skipped} 个未导入` : ""}`;
          result.replaceChildren();
          const details = el("details");
          details.open = true;
          details.append(el("summary", "", "节点预览"));
          for (const item of value.preview.items)
            details.append(
              copyable(
                el(
                  "div",
                  "preview-line",
                  item.error
                    ? `第 ${item.line} 项：${item.error}`
                    : `${item.node?.name ?? "节点"} · ${item.node?.protocol.toUpperCase()} · ${item.node?.server}:${item.node?.port}${item.duplicate ? "（重复，跳过）" : ""}`,
                ),
              ),
            );
          result.append(details);
          save.textContent = source
            ? `保存并更新 ${count} 个节点`
            : `添加 ${count} 个节点`;
          save.disabled = count === 0;
        };
        await refresh();
      } catch (e) {
        if (modal.valid(token) && request === epoch) {
          fetching = false;
          cancelFetch.hidden = true;
          get.disabled = false;
          status.textContent = "";
          modal.error(e);
        }
      }
    }
    async function submit() {
      if (save.disabled || fetching) return false;
      let id = source?.id;
      const ok = await modal.run(async () => {
        if (!changing && source)
          await core.subscriptionRename(source.id, name.value, source.revision);
        else {
          if (ticket === null) throw Error("请先获取最新节点预览");
          [id] = await core.subscriptionCommit(ticket);
        }
        committed = true;
      });
      if (ok) {
        modal.close();
        notice(
          source
            ? "订阅已保存，当前连接保持不变。"
            : "订阅已添加，选择节点开始连接。",
        );
        await changed().catch((e) =>
          notice(`已保存，读取显示失败：${errorText(e)}`, true),
        );
        if (id) selected(id);
      }
      return ok;
    }
    modal.onSubmit(submit, source ? "保存订阅并继续" : "添加订阅并继续");
    (source ? name : url).focus();
  }
  return {
    refresh,
    refreshSource,
    add: () => edit(),
    manage: (source: SubscriptionSummary) => edit(source),
    render(s: Snapshot) {
      snapshot = s;
    },
    busy() {
      return task?.phase === "fetching";
    },
    task: () => task,
    cancel() {
      if (task)
        void core
          .subscriptionCancel(task.operationId)
          .catch((e) => notice(errorText(e), true));
    },
  };
}
