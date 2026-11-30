import type {
  Policy,
  Routing,
  RoutingChange,
  RoutingResult,
} from "./contracts";
export function setExit(
  policy: Pick<Policy, "exit" | "bypassTun">,
  exit: Policy["exit"],
) {
  const cleared = exit === "proxy" && !!policy.bypassTun;
  policy.exit = exit;
  if (exit === "proxy") policy.bypassTun = false;
  return cleared;
}
export const canBypass = (policy: Policy) =>
  policy.match.kind === "custom" && policy.exit === "direct";
export const bypassDomains = (policy: Policy) =>
  policy.bypassTun && policy.match.kind === "custom"
    ? policy.match.domains.flatMap((d, i) => (d.includeSubdomains ? [i] : []))
    : [];

export function orderBefore(
  ids: readonly string[],
  id: string,
  beforeId: string | null,
) {
  if (
    !ids.includes(id) ||
    beforeId === id ||
    (beforeId !== null && !ids.includes(beforeId))
  )
    throw Error("排序目标已改变");
  const order = ids.filter((value) => value !== id);
  order.splice(
    beforeId === null ? order.length : order.indexOf(beforeId),
    0,
    id,
  );
  return order;
}

// Confirmed routing stays separate from a temporary drag and from a later failed refresh.
export class RoutingEdits {
  routing: Routing = { defaultExit: "proxy", policies: [] };
  revision = -1;
  pending: Promise<RoutingResult> | null = null;
  blocked = false;
  refreshFailed = false;
  private persist: (
    change: RoutingChange,
    revision: number,
  ) => Promise<RoutingResult>;
  private refresh: () => Promise<void>;
  constructor(
    persist: (
      change: RoutingChange,
      revision: number,
    ) => Promise<RoutingResult>,
    refresh: () => Promise<void>,
  ) {
    this.persist = persist;
    this.refresh = refresh;
  }
  reset() {
    this.revision = -1;
    this.blocked = this.refreshFailed = false;
  }
  observe(routing: Routing, revision: number) {
    if (this.pending && revision < this.revision) return false;
    const changed = revision !== this.revision;
    this.routing = routing;
    this.revision = revision;
    this.blocked = false;
    return changed;
  }
  save(change: RoutingChange): Promise<RoutingResult> {
    if (this.pending || this.blocked)
      return Promise.reject(Error("请等待分流状态确认后重试"));
    const revision = this.revision;
    this.refreshFailed = false;
    this.pending = Promise.resolve()
      .then(async () => {
        let saved: RoutingResult;
        try {
          saved = await this.persist(change, revision);
        } catch (reason) {
          this.blocked = true;
          try {
            await this.refresh();
          } catch {
            /* The next successful snapshot unlocks writes. */
          }
          throw reason;
        }
        this.observe(saved.routing, saved.routingRevision);
        try {
          await this.refresh();
        } catch {
          this.refreshFailed = true;
        }
        return saved;
      })
      .finally(() => {
        this.pending = null;
      });
    return this.pending;
  }
}
