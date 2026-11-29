import { connectionReady } from "./session-model";
import { core, type Snapshot, type NodeSummary } from "./api";
import { el, element, button, empty, copyable } from "./dom";
import { importNodes } from "./node-import";
import type { Modal } from "./modal";
import { createSubscriptions } from "./node-subscriptions";
import { inSource, sourceName, visibleNodes } from "./node-model";
import { describeNode } from "./node-region";
import { protocolName, regionMark, regionName } from "./node-presentation";
export function createNodes(
  modal: Modal,
  changed: () => Promise<void>,
  error: (e: unknown) => void,
  beforeNetwork: () => Promise<void>,
) {
  let snapshot: Snapshot | null = null,
    tag = "全部",
    search = "",
    limit = 100,
    signature = "",
    busy = false;
  let source = "all",
    sourceSignature = "";
  try {
    source = localStorage.getItem("nodes-source") ?? "all";
  } catch {
    /* Browsing remains usable without local storage. */
  }
  const subscriptions = createSubscriptions(
    modal,
    changed,
    notice,
    chooseSource,
  );
  const rows = new Map<string, { element: HTMLElement; signature: string }>();
  const sourceRows = new Map<string, HTMLButtonElement>();
  function notice(message: string, failed = false) {
    const target = element("node-notice");
    target.textContent = message;
    target.hidden = !message;
    target.className = failed ? "inline-error" : "hint";
  }
  function chooseSource(id: string) {
    source = id;
    search = "";
    tag = "全部";
    limit = 100;
    element<HTMLInputElement>("node-search").value = "";
    try {
      localStorage.setItem("nodes-source", id);
    } catch {
      /* Optional browsing preference. */
    }
    draw();
  }
  async function connect(id: string) {
    if (busy) return;
    busy = true;
    draw();
    try {
      await beforeNetwork();
      await core.connect(id);
      await changed();
    } catch (e) {
      error(e);
    } finally {
      busy = false;
      draw();
    }
  }
  function edit(node: NodeSummary) {
    if (!snapshot) return;
    const revision = snapshot.settings.nodesRevision,
      name = el("input"),
      tags = el("input");
    name.value = node.name;
    name.maxLength = 128;
    tags.value = node.tags.join("，");
    tags.placeholder = "工作，备用";
    const value = () =>
        tags.value
          .split(/[,，\n]/)
          .map((s) => s.trim())
          .filter(Boolean),
      original = JSON.stringify([name.value, value()]);
    modal.show("编辑节点", {
      dirty: () => original !== JSON.stringify([name.value, value()]),
    });
    for (const [title, input] of [
      ["名称", name],
      ["标签", tags],
    ] as const) {
      const label = el("label", "", title);
      label.append(input);
      modal.content.append(label);
    }
    modal.content.append(
      copyable(
        el(
          "p",
          "hint",
          `${protocolName(node.protocol)} · ${node.server}:${node.port}`,
        ),
      ),
    );
    const save = async () => {
      const ok = await modal.run(async () => {
        await core.profileRename(node.id, name.value, value(), revision);
      });
      if (ok) {
        modal.close();
        await changed().catch((e) =>
          notice(`已保存，读取显示失败：${String(e)}`, true),
        );
      }
      return ok;
    };
    modal.onSubmit(save);
    let confirming = false;
    const remove = button(
      "删除节点",
      () => {
        if (!confirming) {
          confirming = true;
          remove.textContent = "确认删除";
          modal.content.append(
            el("p", "hint", "确认后会从本机节点库移除此节点和凭据。"),
          );
          return;
        }
        void modal
          .run(async () => {
            await core.profileDelete(node.id, revision);
            await changed();
          })
          .then((ok) => {
            if (ok) modal.close();
          });
      },
      "quiet danger",
    );
    remove.disabled =
      !!snapshot.runtime.pid ||
      snapshot.runtimeBusy ||
      snapshot.runtime.cleanupPending;
    if (remove.disabled) remove.title = "断开并完成清理后可删除";
    modal.actions.append(
      remove,
      button("取消", () => void modal.mayLeave()),
      button("保存", () => void save(), "primary"),
    );
    name.focus();
    name.select();
  }
  function draw() {
    if (!snapshot) return;
    const s = snapshot;
    const key = JSON.stringify([
      s.settings.nodesRevision,
      s.core.runningNode?.id,
      s.core.runningNodeState,
      s.core.target?.id,
      s.core.phase,
      s.runtimeBusy,
      s.settings.profile.mode,
      tag,
      search,
      limit,
      busy,
      source,
      subscriptions.task()?.phase,
      subscriptions.task()?.operationId,
      s.core.canConnect,
      s.storageError,
      s.closing,
    ]);
    if (signature === key) return;
    signature = key;
    const profile = s.settings.profile;
    if (
      !["all", "manual", ...profile.subscriptions.map((s) => s.id)].includes(
        source,
      )
    )
      source = "all";
    const nodes = profile.nodes,
      labels = [
        ...new Set(
          nodes.filter((n) => inSource(n, source)).flatMap((n) => n.tags),
        ),
      ];
    if (tag !== "全部" && !labels.includes(tag)) tag = "全部";
    const chips = element("node-tags");
    chips.replaceChildren();
    if (labels.length)
      for (const label of ["全部", ...labels]) {
        const chip = button(label, () => {
          tag = label;
          limit = 100;
          draw();
        });
        chip.setAttribute("aria-pressed", String(tag === label));
        chips.append(chip);
      }
    element("nodes-count").textContent = `${nodes.length} 个`;
    const choices = [
      { id: "all", name: "全部节点", count: nodes.length },
      ...profile.subscriptions,
      {
        id: "manual",
        name: "手动添加",
        count: nodes.filter((n) => n.origin.kind === "manual").length,
      },
    ];
    const sourceTask = subscriptions.task();
    const sourceKey = JSON.stringify([
      choices,
      source,
      s.storageError,
      s.closing,
      sourceTask?.operationId,
      sourceTask?.phase,
    ]);
    if (sourceKey !== sourceSignature) {
      sourceSignature = sourceKey;
      const sources = element("node-sources"),
        select = element<HTMLSelectElement>("node-source-select");
      select.replaceChildren();
      for (const [id, row] of sourceRows)
        if (!choices.some((c) => c.id === id)) {
          row.remove();
          sourceRows.delete(id);
        }
      let position = 0;
      for (const choice of choices) {
        let pick = sourceRows.get(choice.id);
        if (!pick) {
          pick = button("", () => chooseSource(choice.id), "node-source");
          pick.dataset.source = choice.id;
          sourceRows.set(choice.id, pick);
        }
        const label = el("span", "", choice.name);
        if (
          sourceTask?.sourceId === choice.id &&
          ["fetching", "failed"].includes(sourceTask.phase)
        )
          label.append(
            el(
              "small",
              "source-task",
              sourceTask.phase === "fetching" ? "刷新中…" : "更新失败",
            ),
          );
        pick.replaceChildren(label, el("span", "count", String(choice.count)));
        pick.setAttribute("aria-pressed", String(choice.id === source));
        if (sources.children[position] !== pick)
          sources.insertBefore(pick, sources.children[position] ?? null);
        position++;
        const option = el("option", "", `${choice.name} (${choice.count})`);
        option.value = choice.id;
        select.append(option);
      }
      select.value = source;
    }
    const subscription = profile.subscriptions.find((s) => s.id === source);
    element("node-source-name").textContent = choices.find(
      (c) => c.id === source,
    )!.name;
    element("node-source-description").textContent = subscription
      ? `${subscription.host} · ${subscription.count} 个节点 · ${subscription.updatedAt ? `最近更新 ${new Date(subscription.updatedAt).toLocaleString()}` : "尚未更新"}`
      : source === "manual"
        ? "自行导入的节点独立保留。"
        : "汇集订阅与手动添加的节点。";
    element("refresh-subscription").hidden = !subscription;
    element("manage-subscription").hidden = !subscription;
    element<HTMLButtonElement>("refresh-subscription").disabled =
      subscriptions.busy() || !!s.storageError || s.closing;
    element("cancel-subscription").hidden = !subscriptions.busy();
    element<HTMLButtonElement>("add-subscription").disabled =
      subscriptions.busy() || !!s.storageError || s.closing;
    element("nodes-mode-hint").hidden = s.settings.profile.mode === "generated";
    const list = element("node-list");
    const visible = visibleNodes(profile, source, search, tag);
    const removed =
      s.core.runningNodeState === "removed" && connectionReady(s)
        ? s.core.runningNode
        : null;
    if (removed && inSource(removed, source) && !search)
      visible.unshift(removed);
    const rendered: HTMLElement[] = [];
    for (const node of visible.slice(0, limit)) {
      const rowSignature = JSON.stringify([
        node,
        sourceName(node, profile),
        source,
        s.core.runningNode?.id,
        s.core.runningNodeState,
        s.core.target?.id,
        profile.selectedNode,
        s.runtime.pid,
        s.core.canConnect,
        busy,
      ]);
      const cached = rows.get(node.id);
      if (cached?.signature === rowSignature) {
        rendered.push(cached.element);
        continue;
      }
      const current = connectionReady(s) && s.core.runningNode?.id === node.id,
        target = s.core.target?.id === node.id;
      const row = el("div", `list-row${current ? " current" : ""}`);
      row.dataset.node = node.id;
      const info = el("div", "row-info"),
        title = el("div", "row-title");
      const description = describeNode(node.name),
        accessibleName = `${description.displayName} · ${regionName(description.region)}`;
      title.append(el("strong", "", description.displayName));
      if (current) title.append(el("span", "tag running", "使用中"));
      if (current && s.core.runningNodeState === "updated")
        title.append(el("span", "tag", "参数已更新"));
      if (current && s.core.runningNodeState === "removed")
        title.append(el("span", "tag", "已从订阅移除"));
      if (!current && target) title.append(el("span", "tag", "正在连接"));
      else if (!current && s.settings.profile.selectedNode === node.id)
        title.append(el("span", "tag", "下次连接"));
      const meta = el("div", "row-meta");
      meta.append(
        el("span", "", regionName(description.region)),
        el("span", "", protocolName(node.protocol)),
        copyable(el("span", "", `${node.server}:${node.port}`)),
      );
      if (source === "all")
        meta.append(el("span", "tag", sourceName(node, profile)));
      node.tags.forEach((t) => meta.append(el("span", "tag", t)));
      info.append(title, meta);
      const editButton = button("编辑", () => edit(node), "quiet");
      editButton.setAttribute("aria-label", `编辑 ${accessibleName}`);
      const play = button(
        current ? "重新连接" : s.runtime.pid ? "切换" : "连接",
        () => void connect(node.id),
        "play-button",
      );
      play.setAttribute(
        "aria-label",
        `${s.runtime.pid ? "切换到" : "连接"} ${accessibleName}`,
      );
      play.disabled = busy || !s.core.canConnect;
      row.append(regionMark(description.region), info);
      if (node.origin.kind === "manual") row.append(editButton);
      if (!current || s.core.runningNodeState === "updated") row.append(play);
      rows.set(node.id, { element: row, signature: rowSignature });
      rendered.push(row);
    }
    if (!visible.length)
      rendered.push(
        empty(
          nodes.length ? "没有匹配节点" : "还没有节点",
          nodes.length
            ? "换个标签或搜索词。"
            : "导入分享链接或本地文件，即可开始连接。",
        ),
      );
    for (const child of [...list.children])
      if (!rendered.includes(child as HTMLElement)) child.remove();
    rendered.forEach((row, index) => {
      if (list.children[index] !== row)
        list.insertBefore(row, list.children[index] ?? null);
    });
    for (const [id] of rows)
      if (!visible.some((n) => n.id === id)) rows.delete(id);
    element("more-nodes").hidden = visible.length <= limit;
    element<HTMLButtonElement>("import-nodes").disabled =
      !!s.storageError || s.closing;
  }
  element("import-nodes").onclick = () => {
    if (snapshot)
      void importNodes(modal, snapshot.settings.nodesRevision, changed).catch(
        error,
      );
  };
  element("add-subscription").onclick = () => subscriptions.add();
  element("refresh-subscription").onclick = () =>
    void subscriptions.refreshSource(source).then(draw);
  element("cancel-subscription").onclick = () => subscriptions.cancel();
  element("manage-subscription").onclick = () => {
    const item = snapshot?.settings.profile.subscriptions.find(
      (s) => s.id === source,
    );
    if (item) subscriptions.manage(item);
  };
  element<HTMLSelectElement>("node-source-select").onchange = (e) =>
    chooseSource((e.target as HTMLSelectElement).value);
  element<HTMLInputElement>("node-search").oninput = (e) => {
    search = (e.target as HTMLInputElement).value.trim().toLowerCase();
    limit = 100;
    draw();
  };
  element("more-nodes").onclick = () => {
    limit += 100;
    draw();
  };
  return {
    render(s: Snapshot) {
      snapshot = s;
      subscriptions.render(s);
      draw();
    },
    async refresh() {
      await subscriptions.refresh();
      draw();
    },
  };
}
