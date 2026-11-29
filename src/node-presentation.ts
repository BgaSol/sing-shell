import type { ImportPreview } from "./contracts";
import { el, copyable } from "./dom";
import { describeNode, type NodeDescription, type Region } from "./node-region";

export const regionHint =
  "国旗根据节点名称识别，仅供选点参考；地区未知也可正常连接。";
export const regionName = (region: Region | null) => region?.nameZh ?? "地区未知";
export function protocolName(protocol: string) {
  return ({
    shadowsocks: "SS",
    trojan: "Trojan",
    vless: "VLESS",
    vmess: "VMess",
    hysteria2: "Hysteria 2",
    tuic: "TUIC",
  } as Record<string, string>)[protocol] ?? protocol.toUpperCase();
}
export function regionMark(region: Region | null) {
  const mark = el("span", "node-region-mark");
  mark.setAttribute("aria-hidden", "true");
  const image = el("img");
  image.width = 24;
  image.height = 18;
  image.alt = "";
  image.src = region ? `/flags/${region.code.toLowerCase()}.svg` : "/flags/unknown.svg";
  image.onerror = () => {
    image.onerror = null;
    image.src = "/flags/unknown.svg";
  };
  mark.append(image);
  return mark;
}
export function nodeLabel(description: NodeDescription) {
  const label = el("span", "node-label");
  label.title = `${description.displayName} · ${regionName(description.region)}`;
  label.setAttribute("aria-label", label.title);
  label.append(
    regionMark(description.region),
    el("span", "node-label-text", description.displayName),
  );
  return label;
}
export function previewLine(
  item: ImportPreview["items"][number],
  unit: "行" | "项" = "项",
) {
  const row = copyable(el("div", "preview-line node-preview-line"));
  row.dataset.error = String(!!item.error);
  row.append(el("span", "hint", `第 ${item.line} ${unit} · `));
  if (item.error || !item.node) {
    row.append(el("span", "", item.error ?? "无法识别"));
    return row;
  }
  const node = item.node,
    description = describeNode(node.name);
  row.append(
    nodeLabel(description),
    el(
      "span",
      "hint",
      ` · ${regionName(description.region)} · ${protocolName(node.protocol)} · ${node.server}:${node.port}${item.duplicate ? "（重复，跳过）" : ""}`,
    ),
  );
  return row;
}
