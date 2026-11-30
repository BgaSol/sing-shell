import "./routing.css";
import {
  core,
  type Snapshot,
  type Policy,
  type RoutingChange,
  type RemovedRule,
} from "./api";
import { element, button, errorText } from "./dom";
import { editRoutingPolicy } from "./routing-editor";
import { createRoutingSources } from "./routing-sources";
import { createRoutingRow, type RowTarget } from "./routing-row";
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
    message = "",
    networkBusy = false;
  let failure: { target: RowTarget; message: string } | null = null;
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
    snapshot.core.canEditConnection !== false &&
    !networkBusy &&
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

  const fallback = createRoutingRow(
    { kind: "default" },
    {
      exit: (exit) => {
        if (exit !== edits.routing.defaultExit)
          void action({ kind: "default", exit });
      },
    },
  );
  element("routing-rules").append(fallback.row);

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
      message = edits.refreshFailed ? "已保存，状态刷新失败，正在重试读取" : "";
    } finally {
      draw();
      if (
        document.activeElement === document.body &&
        focus.isConnected &&
        !focus.closest("[hidden]") &&
        !(focus as HTMLButtonElement).disabled
      )
        focus.focus({ preventScroll: true });
    }
  }
  async function action(change: RoutingChange) {
    try {
      await write(change);
    } catch (reason) {
      const id = "id" in change ? change.id : undefined;
      const target: RowTarget | null =
        change.kind === "default"
          ? { kind: "default" }
          : id && edits.routing.policies.some((p) => p.id === id)
            ? { kind: "policy", id }
            : null;
      if (target) failure = { target, message: errorText(reason) };
      message = edits.blocked
        ? "无法确认保存结果，恢复读取后可继续修改"
        : target
          ? "保存失败，请查看规则行提示"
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
    const entry = createRoutingRow(
      { kind: "policy", id: p.id },
      {
        exit: (exit) => {
          if (exit !== edits.routing.policies.find((v) => v.id === p.id)?.exit)
            void action({ kind: "exit", id: p.id, exit });
        },
        enabled: (enabled) =>
          void action({ kind: "enabled", id: p.id, enabled }),
        bypass: (enabled) => {
          const current = edits.routing.policies.find((v) => v.id === p.id);
          if (!current || !canBypass(current)) return;
          if (
            enabled &&
            current.match.kind === "custom" &&
            current.match.domains.some((d) => d.includeSubdomains)
          ) {
            entry.bypass.input.checked = !!current.bypassTun;
            edit(p.id, true);
          } else void action({ kind: "bypass", id: p.id, enabled });
        },
        edit: () => {
          reorder.cancel();
          if (p.match.kind === "custom") edit(p.id);
          else {
            detail!.hidden = !detail!.hidden;
            entry.editButton.setAttribute(
              "aria-expanded",
              String(!detail!.hidden),
            );
          }
        },
      },
    );
    const detail =
      p.match.kind === "source" ? sources.attach(p.match.sourceId) : null;
    const remove = detail
      ? button(
          "移除此规则",
          () => void action({ kind: "remove", id: p.id }),
          "danger quiet",
        )
      : null;
    if (detail && remove) {
      detail.append(remove);
      entry.row.append(detail);
      entry.editButton.setAttribute("aria-expanded", "false");
    }
    return {
      ...entry,
      remove,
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
      entry.update(
        p,
        p.match.kind === "source"
          ? `站点规则 · ${sources.name(p.match.sourceId) ?? p.name}`
          : `${p.match.domains.length} 个域名 · ${p.match.ipCidrs.length} 个 IP / 网段${p.match.domains[0] ? ` · ${p.match.domains[0].value}` : ""}`,
        locked,
        reorder.active ? null : index + 1,
        failure?.target.kind === "policy" && failure.target.id === p.id
          ? failure.message
          : "",
      );
      if (entry.remove) entry.remove.disabled = locked;
      if (!reorder.active && list.children[index] !== entry.row)
        list.insertBefore(entry.row, list.children[index] ?? null);
    });
    sources.update();
    if (
      document.activeElement !== focus &&
      focus?.isConnected &&
      !focus.closest("[hidden]") &&
      !(focus as HTMLButtonElement).disabled
    )
      focus.focus({ preventScroll: true });
    fallback.update(
      value.defaultExit,
      "未命中以上规则的流量",
      locked,
      value.policies.length + 1,
      failure?.target.kind === "default" ? failure.message : "",
    );
    element("routing-count").textContent = `${value.policies.length + 1} 条`;
    element("routing-state").textContent =
      snapshot?.settings.profile.mode === "externalConfig"
        ? "原始配置模式 · 分流只读"
        : message;
    for (const id of ["add-custom", "add-source"])
      element<HTMLButtonElement>(id).disabled =
        locked || value.policies.length >= 100;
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
        message = "";
      } else if (refreshFailed && !edits.pending) {
        edits.refreshFailed = false;
        message = "";
      }
      draw();
    },
    reset: () => {
      edits.reset();
      failure = removed = null;
      message = "";
    },
    setNetworkBusy(value: boolean) {
      if (networkBusy === value) return;
      networkBusy = value;
      if (value) reorder.cancel();
      draw();
    },
    cancelInteraction: reorder.cancel,
    refreshSources: sources.refresh,
    wait: async () => {
      reorder.cancel();
      if (edits.pending) await edits.pending;
      if (edits.refreshFailed)
        throw Error("分流已保存，状态尚未确认，请等待读取恢复");
      if (edits.blocked) throw Error("分流保存结果尚未确认，请等待读取恢复");
    },
  };
}
