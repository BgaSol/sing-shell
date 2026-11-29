export function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const result = document.getElementById(id);
  if (!result) throw new Error(`Missing element ${id}`);
  return result as T;
}
export function errorText(reason: unknown): string {
  return typeof reason === "object" && reason !== null && "message" in reason
    ? String(reason.message)
    : String(reason);
}
export function copyable<T extends HTMLElement>(node: T): T {
  node.setAttribute("data-copyable", "");
  return node;
}
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
export function button(text: string, onclick: () => void, className = "") {
  const b = el("button", className, text);
  b.type = "button";
  b.onclick = onclick;
  return b;
}
export type IconName =
  | "play"
  | "stop"
  | "edit"
  | "remove"
  | "up"
  | "down"
  | "grip"
  | "close"
  | "minimize"
  | "maximize"
  | "restore"
  | "network"
  | "settings"
  | "log"
  | "core";
type IconShape =
  | { type: "path"; d: string }
  | { type: "rect"; x: number; y: number; width: number; height: number; rx?: number }
  | { type: "circle"; cx: number; cy: number; r: number };

const iconShapes: Record<IconName, IconShape[]> = {
  play: [{ type: "path", d: "m8 5 11 7-11 7z" }],
  stop: [{ type: "path", d: "M6 6h12v12H6z" }],
  edit: [{ type: "path", d: "m14 4 6 6M4 20l5-1L20 8a2 2 0 0 0-4-4L5 15z" }],
  remove: [
    { type: "path", d: "M5 7h14M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5m4-5v5" },
  ],
  up: [{ type: "path", d: "m6 15 6-6 6 6" }],
  down: [{ type: "path", d: "m6 9 6 6 6-6" }],
  grip: [{ type: "path", d: "M9 5h.1M15 5h.1M9 12h.1M15 12h.1M9 19h.1M15 19h.1" }],
  close: [{ type: "path", d: "M6 6l12 12M18 6 6 18" }],
  minimize: [{ type: "path", d: "M6 12h12" }],
  maximize: [{ type: "rect", x: 6, y: 6, width: 12, height: 12, rx: 1 }],
  restore: [{ type: "path", d: "M8 8V5h11v11h-3M5 8h11v11H5z" }],
  network: [
    { type: "circle", cx: 12, cy: 12, r: 9 },
    { type: "path", d: "M3 12h18M12 3c5 5 5 13 0 18-5-5-5-13 0-18" },
  ],
  settings: [
    { type: "path", d: "M4 7h8m4 0h4M4 17h3m4 0h9" },
    { type: "circle", cx: 14, cy: 7, r: 2 },
    { type: "circle", cx: 9, cy: 17, r: 2 },
  ],
  log: [{ type: "path", d: "M7 3h10l3 3v15H4V3zM8 10h8M8 14h8M8 18h5" }],
  core: [
    { type: "rect", x: 4, y: 4, width: 16, height: 16, rx: 3 },
    { type: "path", d: "M9 9h6v6H9zM9 2v2m6-2v2M9 20v2m6-2v2M2 9h2m-2 6h2M20 9h2m-2 6h2" },
  ],
};

function appendShape(svg: SVGSVGElement, shape: IconShape) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", shape.type);
  if (shape.type === "path") node.setAttribute("d", shape.d);
  else if (shape.type === "rect") {
    node.setAttribute("x", String(shape.x));
    node.setAttribute("y", String(shape.y));
    node.setAttribute("width", String(shape.width));
    node.setAttribute("height", String(shape.height));
    if (shape.rx !== undefined) node.setAttribute("rx", String(shape.rx));
  } else {
    node.setAttribute("cx", String(shape.cx));
    node.setAttribute("cy", String(shape.cy));
    node.setAttribute("r", String(shape.r));
  }
  svg.append(node);
}

export function setIcon(svg: SVGSVGElement, name: IconName) {
  svg.classList.add("icon");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.dataset.icon = name;
  svg.replaceChildren();
  iconShapes[name].forEach((shape) => appendShape(svg, shape));
}

export function mountIcons(root: ParentNode = document) {
  root.querySelectorAll<SVGSVGElement>("svg[data-icon]").forEach((svg) => {
    const name = svg.dataset.icon as IconName | undefined;
    if (name && name in iconShapes) setIcon(svg, name);
  });
}

export function icon(name: IconName) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  setIcon(svg, name);
  return svg;
}
export function iconButton(
  name: IconName,
  label: string,
  onclick: () => void,
  className = "icon-button",
) {
  const b = button("", onclick, className);
  b.setAttribute("aria-label", label);
  b.title = label;
  b.append(icon(name));
  return b;
}
export function empty(title: string, description: string) {
  const row = el("div", "empty");
  row.append(el("strong", "", title), el("p", "", description));
  return row;
}
export function bytes(value: number | null) {
  if (value === null) return "采样中";
  if (value < 1024) return `${value} B`;
  if (value < 1048576) return `${(value / 1024).toFixed(1)} KiB`;
  if (value < 1073741824) return `${(value / 1048576).toFixed(1)} MiB`;
  return `${(value / 1073741824).toFixed(2)} GiB`;
}
