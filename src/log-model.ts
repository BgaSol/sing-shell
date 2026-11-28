import type { Log, LogCursor, LogReadPage, Snapshot } from "./contracts";
export function confirmedLogSession(s: Snapshot): string | null {
  if (s.core.phase !== "running") return null;
  return s.settings.profile.mode === "generated"
    ? s.core.sessionId
    : s.runtime.pid === null
      ? null
      : `raw-${s.runtime.pid}`;
}
export interface LogState {
  items: Log[];
  streamId: string | null;
  loading: boolean;
  follow: boolean;
  error: boolean;
  replace: boolean;
}
export class LogReader {
  state: LogState = {
    items: [],
    streamId: null,
    loading: false,
    follow: true,
    error: false,
    replace: false,
  };
  private active = false;
  private generation = 0;
  private inflight = false;
  private pending = false;
  private fresh = true;
  private cursor: LogCursor | null = null;
  private read: (
    cursor: LogCursor | null,
    until: number | null,
  ) => Promise<LogReadPage>;
  private changed: (state: LogState) => void;
  constructor(
    read: (
      cursor: LogCursor | null,
      until: number | null,
    ) => Promise<LogReadPage>,
    changed: (state: LogState) => void,
  ) {
    this.read = read;
    this.changed = changed;
  }
  setActive(value: boolean) {
    if (this.active === value) return;
    this.active = value;
    this.invalidate();
    if (value) this.refresh();
  }
  private invalidate() {
    this.generation++;
    this.state.loading = false;
    this.pending = false;
  }
  pause() {
    if (!this.state.follow) return;
    this.invalidate();
    this.state.follow = false;
    this.changed(this.state);
  }
  resume() {
    this.invalidate();
    this.state.follow = true;
    this.fresh = true;
    this.state.error = false;
    this.changed(this.state);
    this.refresh();
  }
  reset() {
    this.cursor = null;
    this.fresh = true;
    this.resume();
  }
  refresh() {
    if (!this.active || !this.state.follow) return;
    if (this.inflight) {
      this.pending = true;
      return;
    }
    this.inflight = true;
    const token = this.generation;
    void this.load(token).finally(() => {
      this.inflight = false;
      if (this.pending) {
        this.pending = false;
        this.refresh();
      }
    });
  }
  private async load(token: number) {
    const eligible = () =>
      token === this.generation && this.active && this.state.follow;
    let cursor = this.fresh ? null : this.cursor;
    let until: number | null = null;
    let stream = cursor?.streamId ?? null;
    let incoming: Log[] = [];
    let replace = this.fresh;
    this.state.loading = true;
    this.state.replace = replace;
    this.changed(this.state);
    try {
      // Even the worst encoded record fits a page; one advancing item per page is the bound.
      for (let pages = 0; pages < 1000; pages++) {
        const result = await this.read(cursor, until);
        if (!eligible()) return;
        const p = result.page;
        if (stream !== result.streamId) {
          if (until !== null) throw Error("日志来源已改变");
          stream = result.streamId;
          replace = true;
          incoming = [];
          cursor = null;
        }
        if (
          !Number.isSafeInteger(p.until) ||
          !Number.isSafeInteger(p.next) ||
          p.items.length > 100 ||
          p.next > p.until ||
          (until !== null && until !== p.until)
        )
          throw Error("日志分页边界无效");
        const previous = cursor?.sequence ?? 0;
        let sequence = previous;
        for (const log of p.items) {
          if (
            !Number.isSafeInteger(log.sequence) ||
            log.sequence <= sequence ||
            log.sequence > p.until ||
            log.parts.length > 64
          )
            throw Error("日志顺序无效");
          sequence = log.sequence;
        }
        if (
          (p.items.length && sequence !== p.next) ||
          (p.more && (!p.items.length || p.next <= previous))
        )
          throw Error("日志分页没有推进");
        if (p.gap) replace = true;
        incoming.push(...p.items);
        incoming = incoming.slice(-1000);
        cursor = { streamId: result.streamId, sequence: p.next };
        until = p.until;
        if (!p.more) {
          if (!eligible()) return;
          this.cursor = cursor;
          this.fresh = false;
          this.state.items = (
            replace ? incoming : [...this.state.items, ...incoming]
          ).slice(-1000);
          this.state.streamId = stream;
          this.state.replace = replace;
          this.state.error = false;
          this.state.loading = false;
          this.changed(this.state);
          return;
        }
      }
      throw Error("日志读取超过有界窗口");
    } catch {
      if (eligible()) {
        this.state.error = true;
        this.state.loading = false;
        this.changed(this.state);
      }
    }
  }
}
