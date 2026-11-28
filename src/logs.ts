import { core, type Snapshot, type Log, type LogColor } from "./api";
import { element, el, button } from "./dom";
import { confirmedLogSession, LogReader, type LogState } from "./log-model";
const colors = new Set<LogColor>([
  "muted",
  "red",
  "green",
  "blue",
  "cyan",
  "purple",
  "yellow",
]);
export function createLogs() {
  const output = element("logs"),
    status = element("log-state"),
    follow = element<HTMLInputElement>("follow");
  let active = false,
    pointer = false,
    userScroll = false,
    lastTop = 0;
  let session: string | null = null,
    mode: string | null = null;
  let shown: Log[] = [],
    stream: string | null = null;
  const nodes: HTMLElement[] = [];
  const selection = () => {
    const selected = document.getSelection();
    return selected &&
      !selected.isCollapsed &&
      selected.containsNode(output, true)
      ? selected
      : null;
  };
  const reader = new LogReader(core.logs, render);
  const latest = button("回到最新", resume, "text-button");
  latest.classList.add("log-latest");
  latest.style.visibility = "hidden";
  element("activity-logs-view").querySelector(".toolbar")!.append(latest);
  function resume() {
    if (selection()) document.getSelection()?.removeAllRanges();
    reader.resume();
  }
  function scrollIntent() {
    userScroll = true;
  }
  function row(log: Log) {
    const node = el("span", "log-record");
    node.append(
      el(
        "span",
        "log-prefix",
        `${new Date(log.receivedAt).toLocaleTimeString()} [${log.source}] `,
      ),
    );
    for (const part of log.parts)
      node.append(
        el(
          "span",
          part.color && colors.has(part.color) ? `log-${part.color}` : "",
          part.text,
        ),
      );
    node.append(document.createTextNode("\n"));
    return node;
  }
  function render(state: LogState) {
    follow.checked = state.follow;
    latest.style.visibility = state.follow ? "hidden" : "visible";
    const message = state.error
      ? shown.length
        ? "日志读取失败，已保留当前内容"
        : "暂时无法读取日志"
      : !state.follow
        ? "已暂停跟随"
        : state.loading && (state.replace || !shown.length)
          ? "正在读取日志…"
          : "";
    if (status.textContent !== message) status.textContent = message;
    if (!state.follow || pointer || selection()) return;
    if (shown === state.items) return;
    if (state.replace || stream !== state.streamId) {
      output.replaceChildren();
      nodes.length = 0;
      shown = [];
    }
    if (!nodes.length) output.replaceChildren();
    const after = shown.at(-1)?.sequence ?? 0;
    for (const log of state.items)
      if (log.sequence > after) {
        const node = row(log);
        nodes.push(node);
        output.append(node);
      }
    while (nodes.length > state.items.length) nodes.shift()!.remove();
    shown = state.items;
    stream = state.streamId;
    if (!shown.length) output.textContent = state.loading ? "" : "暂无日志";
    userScroll = false;
    output.scrollTop = output.scrollHeight;
    lastTop = output.scrollTop;
  }
  follow.onchange = () => {
    userScroll = false;
    if (follow.checked) resume();
    else reader.pause();
  };
  output.addEventListener(
    "wheel",
    (event) => {
      scrollIntent();
      if (event.deltaY < 0) reader.pause();
      else if (
        !reader.state.follow &&
        !selection() &&
        output.scrollHeight - output.scrollTop - output.clientHeight <= 20
      )
        resume();
    },
    { passive: true },
  );
  output.addEventListener("keydown", (event) => {
    if (["ArrowUp", "PageUp", "Home"].includes(event.key)) {
      scrollIntent();
      reader.pause();
    }
    if (["ArrowDown", "PageDown", "End"].includes(event.key)) scrollIntent();
  });
  output.addEventListener("pointerdown", () => {
    pointer = true;
    userScroll = true;
    lastTop = output.scrollTop;
  });
  document.addEventListener("pointerup", () => {
    if (!pointer) return;
    pointer = false;
    userScroll = false;
    if (selection()) reader.pause();
    else render(reader.state);
  });
  document.addEventListener("selectionchange", () => {
    if (selection()) reader.pause();
  });
  output.addEventListener("scroll", () => {
    if (userScroll) {
      if (output.scrollTop < lastTop) reader.pause();
      else if (
        !reader.state.follow &&
        output.scrollTop > lastTop &&
        output.scrollHeight - output.scrollTop - output.clientHeight <= 20 &&
        !selection()
      )
        resume();
    }
    lastTop = output.scrollTop;
  });
  output.addEventListener("scrollend", () => {
    userScroll = false;
  });
  document.addEventListener("copy", (event) => {
    const selected = selection();
    if (selected && event.clipboardData) {
      event.preventDefault();
      event.clipboardData.setData("text/plain", selected.toString());
    }
  });
  function visibility() {
    reader.setActive(active && !document.hidden);
  }
  document.addEventListener("visibilitychange", visibility);
  return {
    refresh() {
      reader.refresh();
    },
    setActive(value: boolean) {
      active = value;
      visibility();
    },
    render(s: Snapshot) {
      const nextMode = s.settings.profile.mode;
      const id = confirmedLogSession(s);
      const changed =
        (mode !== null && mode !== nextMode) || (id !== null && id !== session);
      mode = nextMode;
      if (id !== null) session = id;
      if (changed) reader.reset();
    },
  };
}
