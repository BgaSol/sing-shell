import "./routing.css";
import {
  core,
  type Snapshot,
  type Policy,
  type RoutingChange,
  type RemovedRule,
} from "./api";
import { element, el, button, iconButton, errorText } from "./dom";
import { editRoutingPolicy } from "./routing-editor";
import { createRoutingSources } from "./routing-sources";
import { exitControl, routingSwitch } from "./routing-controls";
import { canBypass, RoutingEdits } from "./routing-model";
import { createRoutingReorder } from "./routing-reorder";
import type { Modal } from "./modal";

export function createRouting(
  modal: Modal,
  changed: () => Promise<void>,
  error: (e: unknown) => void,
) {
  let snapshot: Snapshot | null = null,
    removed: RemovedRule | null = null,
    message = "";
  let failure: { id: string; message: string } | null = null;
  const edits = new RoutingEdits(core.changeRouting, changed);
  const list = element("policy-list"),
    sources = createRoutingSources(
      () => writable() && !modal.open && !reorder.active,
      error,
    );
  const writable = () =>
    !!snapshot &&
    snapshot.settings.profile.mode === "generated" &&
    !snapshot.storageError &&
    !snapshot.closing &&
    !edits.pending &&
    !edits.blocked;
  const rows = new Map<string, ReturnType<typeof createRow>>();
  const reorder = createRoutingReorder(
    list,
    () => ({
      ids: edits.routing.policies.map((p) => p.id),
      revision: edits.revision,
      writable:
        writable() &&
        !modal.open &&
        !element("routing-panel").hidden &&
        !document.hidden,
    }),
    (id, beforeId) => action({ kind: "reorder", id, beforeId }),
    draw,
    (text) => {
      element("routing-state").textContent = text;
    },
  );

  async function write(change: RoutingChange): Promise<void> {
    if (!writable()) throw Error("当前不能修改分流，请等待状态确认");
    reorder.cancel();
    failure = null;
    message = "正在保存…";
    const focus = document.activeElement as HTMLElement;
    const task = edits.save(change);
    draw();
    try {
      const saved = await task;
      if (change.kind === "remove") removed = saved.removed;
      if (change.kind === "restore") removed = null;
      message = edits.refreshFailed
        ? "已保存，状态刷新失败，正在重试读取"
        : snapshot?.runtime.pid
          ? "已保存，应用并重连后生效"
          : "已保存，下次连接生效";
    } finally {
      draw();
      if (
        document.activeElement === document.body &&
        focus.isConnected &&
        !focus.closest("[hidden]")
      )
        focus.focus({ preventScroll: true });
    }
  }
  async function action(change: RoutingChange) {
    try {
      await write(change);
    } catch (reason) {
      const id = "id" in change ? change.id : undefined;
      if (id) failure = { id, message: errorText(reason) };
      message = edits.blocked
        ? "无法确认保存结果，恢复读取后可继续修改"
        : errorText(reason);
      draw();
    }
  }
  function edit(id?: string, enableBypass = false) {
    reorder.cancel();
    if (!writable() || modal.open) return;
    const policy = edits.routing.policies.find((p) => p.id === id),
      expected = edits.revision;
    editRoutingPolicy(
      modal,
      policy,
      () => writable() && edits.revision === expected,
      (next) => write({ kind: policy ? "edit" : "add", policy: next }),
      policy ? () => write({ kind: "remove", id: policy.id }) : undefined,
      enableBypass,
    );
  }
  function createRow(p: Policy) {
    const row = el("article", "routing-rule");
    row.dataset.policy = p.id;
    const title = el("strong"),
      description = el("p", "row-meta"),
      info = el("div", "row-info");
    info.append(title, description);
    const grip = iconButton(
      "grip",
      `拖动排序 ${p.name}`,
      () => {},
      "routing-grip icon-button",
    );
    grip.setAttribute("aria-pressed", "false");
    grip.setAttribute(
      "aria-description",
      "空格拿起，方向键移动，空格放下，Esc 取消",
    );
    const order = el("span", "routing-index");
    grip.append(order);
    const exit = exitControl(
      p.exit,
      `exit-${p.id}`,
      `${p.name} 的出口`,
      (exit) => void action({ kind: "exit", id: p.id, exit }),
    );
    const enabled = routingSwitch(
      null,
      `启用 ${p.name}`,
      (enabled) => void action({ kind: "enabled", id: p.id, enabled }),
    );
    const bypass = routingSwitch(null, `${p.name} 绕过 TUN`, (enabled) => {
      const current = edits.routing.policies.find((value) => value.id === p.id);
      if (!current || !canBypass(current)) return;
      if (
        enabled &&
        current.match.kind === "custom" &&
        current.match.domains.some((d) => d.includeSubdomains)
      ) {
        bypass.input.checked = !!current.bypassTun;
        edit(p.id, true);
      } else void action({ kind: "bypass", id: p.id, enabled });
    });
    const bypassCell = el("div", "routing-bypass"),
      unavailable = el("span", "routing-current", "—");
    bypassCell.append(bypass.wrapper, unavailable);
    const editButton = button(
      p.match.kind === "custom" ? "编辑" : "详情",
      () => {
        reorder.cancel();
        if (p.match.kind === "custom") edit(p.id);
        else {
          detail!.hidden = !detail!.hidden;
          editButton.setAttribute("aria-expanded", String(!detail!.hidden));
        }
      },
      "quiet",
    );
    const issue = el("p", "routing-row-error");
    issue.setAttribute("role", "alert");
    issue.hidden = true;
    row.append(
      grip,
      info,
      exit,
      bypassCell,
      enabled.wrapper,
      editButton,
      issue,
    );
    const detail =
      p.match.kind === "source" ? sources.attach(p.match.sourceId) : null;
    if (detail) {
      detail.append(
        button(
          "移除此规则",
          () => void action({ kind: "remove", id: p.id }),
          "danger quiet",
        ),
      );
      row.append(detail);
      editButton.setAttribute("aria-expanded", "false");
    }
    return {
      row,
      title,
      description,
      exit,
      enabled,
      bypass,
      unavailable,
      grip,
      order,
      editButton,
      issue,
      sourceId: p.match.kind === "source" ? p.match.sourceId : null,
    };
  }
  function draw() {
    const locked = !writable(),
      value = edits.routing;
    const focus = document.activeElement as HTMLElement;
    for (const [id, entry] of rows)
      if (!value.policies.some((p) => p.id === id)) {
        if (entry.sourceId) sources.detach(entry.sourceId);
        entry.row.remove();
        rows.delete(id);
      }
    value.policies.forEach((p, index) => {
      if (!rows.has(p.id)) rows.set(p.id, createRow(p));
      const entry = rows.get(p.id)!;
      if (!reorder.active) entry.order.textContent = String(index + 1);
      entry.title.textContent = p.name;
      entry.description.textContent =
        p.match.kind === "source"
          ? `站点规则 · ${sources.name(p.match.sourceId) ?? p.name}`
          : `${p.match.domains.length} 个域名 · ${p.match.ipCidrs.length} 个 IP / 网段${p.match.domains[0] ? ` · ${p.match.domains[0].value}` : ""}`;
      entry.enabled.input.checked = p.enabled;
      entry.enabled.input.setAttribute("aria-label", `启用 ${p.name}`);
      entry.bypass.input.checked = !!p.bypassTun;
      entry.bypass.input.setAttribute("aria-label", `${p.name} 绕过 TUN`);
      entry.bypass.wrapper.hidden = !canBypass(p);
      entry.unavailable.hidden = canBypass(p);
      entry.grip.setAttribute("aria-label", `拖动排序 ${p.name}`);
      entry.editButton.setAttribute(
        "aria-label",
        `${p.match.kind === "custom" ? "编辑" : "详情"} ${p.name}`,
      );
      entry.issue.textContent = failure?.id === p.id ? failure.message : "";
      entry.issue.hidden = !entry.issue.textContent;
      for (const input of entry.exit.querySelectorAll<HTMLInputElement>(
        "input",
      )) {
        input.checked = input.value === p.exit;
        input.setAttribute(
          "aria-label",
          `${p.name} 的出口：${input.value === "proxy" ? "代理" : "直连"}`,
        );
      }
      for (const b of entry.row.querySelectorAll<
        HTMLButtonElement | HTMLInputElement | HTMLSelectElement
      >("button,input,select"))
        b.disabled = locked;
      if (p.match.kind === "source") entry.editButton.disabled = false;
      entry.row.classList.toggle("routing-disabled", !p.enabled);
      if (!reorder.active && list.children[index] !== entry.row)
        list.insertBefore(entry.row, list.children[index] ?? null);
    });
    sources.update();
    if (focus?.isConnected && !focus.closest("[hidden]"))
      focus.focus({ preventScroll: true });
    element("routing-empty").hidden = value.policies.length > 0;
    element("routing-count").textContent = `${value.policies.length} 条`;
    element("routing-state").textContent =
      snapshot?.settings.profile.mode === "externalConfig"
        ? "原始配置模式 · 分流只读"
        : message;
    for (const id of ["add-custom", "add-source"])
      element<HTMLButtonElement>(id).disabled =
        locked || value.policies.length >= 100;
    const select = element<HTMLSelectElement>("routing-default");
    select.value = value.defaultExit;
    select.disabled = locked;
    element("undo-routing-remove").hidden = !removed;
    element<HTMLButtonElement>("undo-routing-remove").disabled = locked;
  }
  element("add-custom").onclick = () => edit();
  element("add-source").onclick = () => {
    reorder.cancel();
    if (!writable() || modal.open) return;
    const expected = edits.revision;
    sources.add(
      modal,
      edits.routing.policies,
      () => writable() && expected === edits.revision,
      (policies) =>
        write({
          kind: "addSources",
          ids: policies.flatMap((p) =>
            p.match.kind === "source" ? [p.match.sourceId] : [],
          ),
        }),
    );
  };
  element("undo-routing-remove").onclick = () => {
    if (removed) void action({ kind: "restore", removed });
  };
  element<HTMLSelectElement>("routing-default").onchange = (event) =>
    void action({
      kind: "default",
      exit: (event.target as HTMLSelectElement).value as "proxy" | "direct",
    });
  return {
    render(next: Snapshot) {
      snapshot = next;
      const wasBlocked = edits.blocked,
        refreshFailed = edits.refreshFailed;
      if (
        edits.observe(
          next.settings.profile.routing,
          next.settings.routingRevision,
        ) ||
        !writable() ||
        modal.open
      )
        reorder.cancel();
      if (wasBlocked && !edits.blocked) {
        failure = null;
        message = "状态已确认，请核对列表后继续";
      } else if (refreshFailed && !edits.pending) {
        edits.refreshFailed = false;
        message = snapshot.runtime.pid
          ? "已保存，应用并重连后生效"
          : "已保存，下次连接生效";
      }
      draw();
    },
    cancelInteraction: reorder.cancel,
    refreshSources: sources.refresh,
    wait: async () => {
      reorder.cancel();
      if (edits.pending) await edits.pending;
      if (edits.blocked) throw Error("分流保存结果尚未确认，请等待读取恢复");
    },
  };
}
