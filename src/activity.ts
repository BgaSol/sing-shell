import "./activity.css";
import { core, type Snapshot, type Connection, type SessionEvent } from "./api";
import { element, el, bytes, icon, copyable } from "./dom";
import {
  ActivityReader,
  activityNotice,
  groupConnections,
  type ActivityState,
} from "./activity-model";
import { createLogs } from "./logs";

function text(node: HTMLElement, value: string) {
  if (node.textContent !== value) node.textContent = value;
}

function createConnectionRow() {
  const node = el("details", "connection-detail");
  const heading = el("summary");
  const target = el("span", "connection-target");
  const dot = el("span", "connection-dot");
  dot.setAttribute("aria-hidden", "true");
  const name = copyable(el("span", "connection-name"));
  target.append(dot, name);
  const protocol = el("span", "connection-protocol");
  const upload = el("span", "connection-byte connection-upload");
  const download = el("span", "connection-byte");
  const chevron = icon("down");
  chevron.classList.add("connection-chevron");
  heading.append(target, protocol, upload, download, chevron);
  const detail = copyable(el("dl"));
  detail.tabIndex = 0;
  detail.setAttribute("aria-label", "连接详情");
  const fields = [
    "目标",
    "连接方式",
    "命中规则",
    "开始时间",
    "进程",
    "协议",
    "上传",
    "下载",
    "核心描述",
    "连接 ID",
    "状态说明",
  ].map((label) => {
    const value = el("dd");
    detail.append(el("dt", "", label), value);
    return value;
  });
  node.append(heading, detail);
  return {
    node,
    heading,
    update(c: Connection) {
      const exit =
        c.exit === "proxy" ? "代理" : c.exit === "direct" ? "直连" : "出口未知";
      const started = new Date(c.started);
      node.dataset.connection = c.id;
      node.dataset.sequence = String(c.sequence);
      node.classList.toggle("connection-ended", !c.active);
      text(name, c.target || "未知目标");
      text(protocol, c.protocol.toUpperCase() || "未知");
      text(upload, bytes(c.upload));
      text(download, bytes(c.download));
      heading.title = c.target || "未知目标";
      heading.setAttribute(
        "aria-label",
        `${c.target || "未知目标"}，${exit}，${c.active ? "连接中" : "已结束"}，上传 ${bytes(c.upload)}，下载 ${bytes(c.download)}`,
      );
      const values = [
        c.target || "未知目标",
        exit,
        c.policyName ?? "未知",
        Number.isNaN(started.getTime()) ? "未知" : started.toLocaleString(),
        c.process ?? "不可用",
        c.protocol.toUpperCase() || "未知",
        bytes(c.upload),
        bytes(c.download),
        c.rule || "不可用",
        c.id,
        c.active
          ? "当前采样可见"
          : "已从完整采样中消失；结束原因与最终字节可能未知",
      ];
      fields.forEach((field, i) => text(field, values[i]));
    },
  };
}

export function createActivity(clearCopyMenu: () => void) {
  let visible = false;
  let view: "connections" | "logs" = "connections";
  let context: "disconnected" | "external" | "connected" = "disconnected";
  let eventGeneration = 0,
    eventInflight = false,
    eventCursor = 0;
  let timer: number | undefined;
  let shownPage: ActivityState["page"] | undefined;
  let rowSession: string | null = null;
  const rows = new Map<number, ReturnType<typeof createConnectionRow>>();
  const events: SessionEvent[] = [];
  const logs = createLogs();
  const search = element<HTMLInputElement>("connection-search");
  const filter = element<HTMLSelectElement>("connection-filter");
  const latest = element<HTMLButtonElement>("latest-connections");
  const more = element<HTMLButtonElement>("more-connections");
  const list = element("connection-list");
  const reader = new ActivityReader(core.activity, renderConnections);

  function renderRows(state: ActivityState) {
    const page = state.page;
    if (page === shownPage && rowSession === state.query.sessionId) return;
    shownPage = page;
    const focused = document.activeElement as HTMLElement | null;
    const focusedRow = [...rows.values()].find((row) =>
      row.node.contains(focused),
    );
    const selection = document.getSelection();
    const anchor = selection?.anchorNode,
      end = selection?.focusNode;
    const selected =
      selection &&
      !selection.isCollapsed &&
      anchor &&
      end &&
      [...rows.values()].some(
        (row) => row.node.contains(anchor) || row.node.contains(end),
      )
        ? {
            anchor,
            end,
            start: selection.anchorOffset,
            finish: selection.focusOffset,
          }
        : null;
    const keep = new Set(page?.items.map((c) => c.sequence));
    let fallback: HTMLElement = search;
    if (focusedRow && rowSession === state.query.sessionId) {
      const neighbours = [...focusedRow.node.parentElement!.children];
      const index = neighbours.indexOf(focusedRow.node);
      const candidate = [
        ...neighbours.slice(index + 1),
        ...neighbours.slice(0, index).reverse(),
      ].find((node) =>
        keep.has(Number((node as HTMLElement).dataset.sequence)),
      );
      fallback = candidate?.querySelector("summary") ?? search;
    }
    for (const [key, row] of rows) {
      if (rowSession !== state.query.sessionId || !keep.has(key)) {
        row.node.remove();
        rows.delete(key);
      }
    }
    rowSession = state.query.sessionId;
    const groups = groupConnections(page?.items ?? []);
    for (const kind of ["proxy", "direct", "unknown"] as const) {
      const container = element(`connections-${kind}`);
      let position = container.firstElementChild;
      for (const c of groups[kind]) {
        let row = rows.get(c.sequence);
        if (!row) {
          row = createConnectionRow();
          rows.set(c.sequence, row);
        }
        row.update(c);
        if (row.node !== position) container.insertBefore(row.node, position);
        position = row.node.nextElementSibling;
      }
      text(element(`activity-${kind}-count`), `本页 ${groups[kind].length}`);
      element(`empty-${kind}`).hidden = groups[kind].length > 0;
    }
    element("activity-unknown").hidden = groups.unknown.length === 0;
    list.hidden = !page || page.summary.state === "unavailable";
    if (focusedRow && focused && document.activeElement !== focused) {
      (focused.isConnected ? focused : fallback).focus({ preventScroll: true });
    }
    if (selected?.anchor.isConnected && selected.end.isConnected) {
      selection?.setBaseAndExtent(
        selected.anchor,
        Math.min(selected.start, selected.anchor.textContent?.length ?? 0),
        selected.end,
        Math.min(selected.finish, selected.end.textContent?.length ?? 0),
      );
    }
  }

  function renderConnections(state: ActivityState) {
    const summary = state.page?.summary;
    const available =
      summary && summary.state !== "unavailable" && summary.sampledAt !== null;
    text(element("activity-active"), available ? String(summary.active) : "—");
    for (const [id, value] of [
      ["activity-upload-rate", summary?.uploadRate],
      ["activity-download-rate", summary?.downloadRate],
    ] as const)
      text(
        element(id),
        !available ? "—" : value == null ? "采样中" : `${bytes(value)}/s`,
      );
    text(element("activity-upload"), available ? bytes(summary.upload) : "—");
    text(
      element("activity-download"),
      available ? bytes(summary.download) : "—",
    );
    text(
      element("activity-observed"),
      `已观测 ${available ? summary.observed : "—"}${state.query.after === null ? "" : " · 正在查看更早记录"}`,
    );
    const notice = element("activity-state");
    const message = activityNotice(state, context);
    text(notice, message);
    notice.hidden = !message;
    more.hidden = state.page?.next == null;
    more.disabled = state.loading && !state.page;
    latest.hidden = state.query.after === null;
    latest.disabled = state.loading && !state.page;
    list.setAttribute("aria-busy", String(state.loading));
    renderRows(state);
  }

  function cancelSearch() {
    window.clearTimeout(timer);
    timer = undefined;
  }

  function eligibility() {
    const active = visible && !document.hidden;
    if (!active || view !== "connections") cancelSearch();
    reader.setActive(active && view === "connections");
    logs.setActive(active && view === "logs");
    eventGeneration++;
  }

  async function refreshEvents() {
    if (!visible || document.hidden || view !== "logs" || eventInflight) return;
    eventInflight = true;
    const token = eventGeneration;
    const eligible = () =>
      token === eventGeneration &&
      visible &&
      !document.hidden &&
      view === "logs";
    try {
      const incoming = await core.events(eventCursor);
      if (!eligible()) return;
      text(element("event-state"), "");
      for (const event of incoming) {
        eventCursor = Math.max(eventCursor, event.sequence);
        events.push(event);
      }
      events.splice(0, Math.max(0, events.length - 1000));
      if (incoming.length || !element("event-list").childElementCount) {
        const eventList = element("event-list");
        eventList.replaceChildren();
        for (const event of events.slice(-50).reverse()) {
          const row = copyable(el("div", "event"));
          row.append(
            el("span", "", new Date(event.at).toLocaleTimeString()),
            document.createTextNode(
              `${event.outcome === "failed" ? "失败 · " : ""}${event.message}`,
            ),
          );
          eventList.append(row);
        }
        if (!events.length) eventList.append(el("p", "hint", "尚无会话事件。"));
      }
    } catch (e) {
      if (eligible()) text(element("event-state"), String(e));
    } finally {
      eventInflight = false;
    }
  }

  function refresh() {
    logs.refresh();
    if (timer === undefined) reader.refresh();
    void refreshEvents();
  }

  function setView(next: typeof view) {
    if (next === view) return;
    clearCopyMenu();
    view = next;
    element("activity-connections-view").hidden = view !== "connections";
    element("activity-logs-view").hidden = view !== "logs";
    element("activity-stats").hidden = view !== "connections";
    element("activity-connections").setAttribute(
      "aria-pressed",
      String(view === "connections"),
    );
    element("show-logs").setAttribute("aria-pressed", String(view === "logs"));
    eligibility();
    refresh();
  }

  more.onclick = () => {
    reader.older();
    search.focus({ preventScroll: true });
    search.scrollIntoView({ block: "nearest" });
  };
  latest.onclick = () => {
    reader.latest();
    search.focus({ preventScroll: true });
    search.scrollIntoView({ block: "nearest" });
  };
  filter.onchange = () => {
    cancelSearch();
    reader.filter(
      filter.value as ActivityState["query"]["state"],
      search.value,
    );
    reader.refresh();
  };
  search.oninput = () => {
    cancelSearch();
    reader.filter(
      filter.value as ActivityState["query"]["state"],
      search.value,
    );
    timer = window.setTimeout(() => {
      timer = undefined;
      reader.refresh();
    }, 200);
  };
  element("show-logs").onclick = () => setView("logs");
  element("activity-connections").onclick = () => setView("connections");
  document.addEventListener("visibilitychange", () => {
    eligibility();
    refresh();
  });
  return {
    render(s: Snapshot) {
      logs.render(s);
      context =
        s.settings.profile.mode === "externalConfig"
          ? "external"
          : s.core.phase === "running"
            ? "connected"
            : "disconnected";
      element("activity-bypass").hidden = !s.core.runningBypass;
      const id = s.core.sessionId ?? s.core.activity?.sessionId ?? null;
      if (id !== reader.state.query.sessionId) cancelSearch();
      reader.setSession(id);
      renderConnections(reader.state);
    },
    setVisible(value: boolean) {
      visible = value;
      eligibility();
      if (visible) refresh();
    },
    refresh,
  };
}
