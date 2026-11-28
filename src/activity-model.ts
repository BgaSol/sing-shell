import type { ActivityPage, ActivityQuery, Connection } from "./contracts";

export interface ActivityState {
  query: ActivityQuery;
  page: ActivityPage | null;
  loading: boolean;
  error: string | null;
}

export function groupConnections(items: Connection[]) {
  const groups: Record<"proxy" | "direct" | "unknown", Connection[]> = {
    proxy: [],
    direct: [],
    unknown: [],
  };
  for (const c of items)
    groups[c.exit === "proxy" || c.exit === "direct" ? c.exit : "unknown"].push(
      c,
    );
  return groups;
}

export function activityNotice(
  state: ActivityState,
  context: "disconnected" | "external" | "connected",
) {
  if (state.error)
    return `${state.page ? "活动读取失败，已保留上次数据" : "暂时无法读取活动"}：${state.error}`;
  const page = state.page;
  if (!page) return state.loading ? "正在读取活动…" : "等待活动采样…";
  if (page.summary.state === "unavailable")
    return context === "external"
      ? "原始配置模式不提供连接明细，可切换到日志查看会话事件和诊断。"
      : context === "disconnected"
        ? "尚未连接节点，连接后可查看已观测连接。"
        : "当前核心没有可读取的连接明细，可切换到日志诊断。";
  if (page.truncated || page.summary.state === "overflow")
    return "采样超过上限，部分连接未展示；缺失项不会被标为失败。";
  if (page.summary.state === "stale")
    return page.summary.sampledAt
      ? `采样未更新，保留上次数据：${page.summary.error ?? "等待核心响应"}`
      : (page.summary.error ?? "等待活动采样…");
  return "";
}

export class ActivityReader {
  state: ActivityState = {
    query: {
      sessionId: null,
      after: null,
      state: "all",
      search: "",
      limit: 100,
    },
    page: null,
    loading: false,
    error: null,
  };
  private active = false;
  private generation = 0;
  private inflight = false;
  private pending = false;
  private read: (query: ActivityQuery) => Promise<ActivityPage>;
  private changed: (state: ActivityState) => void;

  constructor(
    read: (query: ActivityQuery) => Promise<ActivityPage>,
    changed: (state: ActivityState) => void,
  ) {
    this.read = read;
    this.changed = changed;
  }

  private invalidate(clear: boolean) {
    this.generation++;
    this.pending = false;
    this.state.loading = false;
    this.state.error = null;
    if (clear) this.state.page = null;
  }

  setActive(value: boolean) {
    if (this.active === value) return;
    this.active = value;
    this.invalidate(false);
    this.changed(this.state);
    if (value) this.refresh();
  }

  setSession(id: string | null) {
    if (id === this.state.query.sessionId) return;
    this.state.query = { ...this.state.query, sessionId: id, after: null };
    this.invalidate(true);
    this.changed(this.state);
    this.refresh();
  }

  filter(state: ActivityQuery["state"], search: string) {
    search = search.trim();
    if (state === this.state.query.state && search === this.state.query.search)
      return;
    this.state.query = { ...this.state.query, state, search, after: null };
    this.invalidate(true);
    this.changed(this.state);
  }

  older() {
    const next = this.state.page?.next;
    if (next == null) return;
    this.move(next);
  }

  latest() {
    if (this.state.query.after !== null) this.move(null);
  }

  private move(after: number | null) {
    this.state.query = { ...this.state.query, after };
    this.invalidate(true);
    this.changed(this.state);
    this.refresh();
  }

  refresh() {
    if (!this.active) return;
    if (this.inflight) {
      this.pending = true;
      if (!this.state.loading) {
        this.state.loading = true;
        this.changed(this.state);
      }
      return;
    }
    this.inflight = true;
    this.state.loading = true;
    this.changed(this.state);
    const token = this.generation;
    const query = { ...this.state.query };
    void this.load(query, token).finally(() => {
      this.inflight = false;
      if (this.pending) {
        this.pending = false;
        this.refresh();
      }
    });
  }

  private async load(query: ActivityQuery, token: number) {
    try {
      const page = await this.read(query);
      if (!this.active || token !== this.generation) return;
      const id = page.summary.sessionId;
      if (query.sessionId !== null && id !== null && query.sessionId !== id)
        throw Error("活动会话已改变，等待实际运行状态更新");
      if (query.sessionId === null && id !== null)
        this.state.query = { ...this.state.query, sessionId: id };
      this.state.page = page;
      this.state.error = null;
    } catch (error) {
      if (!this.active || token !== this.generation) return;
      this.state.error = String(error);
    } finally {
      if (this.active && token === this.generation) {
        this.state.loading = false;
        this.changed(this.state);
      }
    }
  }
}
