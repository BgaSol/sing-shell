import type { NodeSummary, Profile, NodeChanges } from "./contracts";
import { describeNode, matchesRegion } from "./node-region";
export function sourceName(node: NodeSummary, profile: Profile) {
  const origin = node.origin;
  return origin.kind === "manual"
    ? "手动添加"
    : (profile.subscriptions.find((s) => s.id === origin.id)?.name ??
        "已移除订阅");
}
export function inSource(node: NodeSummary, source: string) {
  return (
    source === "all" ||
    (source === "manual"
      ? node.origin.kind === "manual"
      : node.origin.kind === "subscription" && node.origin.id === source)
  );
}
export function visibleNodes(
  profile: Profile,
  source: string,
  search: string,
  tag = "全部",
) {
  const query = search.trim().toLocaleLowerCase();
  const order = new Map(profile.subscriptions.map((s, index) => [s.id, index]));
  return profile.nodes
    .filter(
      (n) =>
        inSource(n, source) &&
        (tag === "全部" || n.tags.includes(tag)) &&
        (`${n.name} ${n.server} ${n.protocol} ${n.tags.join(" ")}`
          .toLocaleLowerCase()
          .includes(query) ||
          matchesRegion(describeNode(n.name).region, query)),
    )
    .sort(
      (a, b) =>
        (a.origin.kind === "manual"
          ? order.size
          : (order.get(a.origin.id) ?? order.size)) -
        (b.origin.kind === "manual"
          ? order.size
          : (order.get(b.origin.id) ?? order.size)),
    );
}
export function changeMessage(changes: NodeChanges) {
  return (
    [
      [changes.added, "新增"],
      [changes.updated, "更新"],
      [changes.removed, "移除"],
    ]
      .filter(([count]) => count)
      .map(([count, label]) => `${label} ${count} 个`)
      .join("，") || "节点已是最新"
  );
}
