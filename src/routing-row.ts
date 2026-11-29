import type { Policy, RouteAction } from "./contracts";
import { el, button, iconButton, copyable } from "./dom";
import { exitControl, routingSwitch } from "./routing-controls";
import { canBypass } from "./routing-model";

export type RowTarget = { kind: "policy"; id: string } | { kind: "default" };

export function createRoutingRow(
  target: RowTarget,
  events: {
    exit: (exit: RouteAction) => void;
    enabled?: (enabled: boolean) => void;
    bypass?: (enabled: boolean) => void;
    edit?: () => void;
  },
) {
  const fixed = target.kind === "default";
  const key = fixed ? "routing-default" : `routing-policy-${target.id}`;
  const row = el("article", "routing-rule"),
    title = el("strong"),
    description = el("p", "row-meta"),
    info = el("div", "row-info");
  if (target.kind === "policy") row.dataset.policy = target.id;
  else row.id = "routing-default";
  info.append(title, description);
  const grip = iconButton(
      "grip",
      "固定末尾",
      () => {},
      "routing-grip icon-button",
    ),
    order = el("span", "routing-index");
  grip.append(order);
  if (!fixed) {
    grip.setAttribute("aria-pressed", "false");
    grip.setAttribute(
      "aria-description",
      "空格拿起，方向键移动，空格放下，Esc 取消",
    );
  }
  const exit = exitControl("proxy", `${key}-exit`, "连接方式", (value) => {
    if (!radios[0].disabled) events.exit(value);
  });
  const radios = [...exit.querySelectorAll<HTMLInputElement>("input")];
  const enabled = routingSwitch(null, "启用", (value) => {
    if (!fixed && !enabled.input.disabled) events.enabled?.(value);
  });
  const bypass = routingSwitch(null, "绕过 TUN", (value) => {
    if (!fixed && !bypass.input.disabled) events.bypass?.(value);
  });
  const bypassCell = el("div", "routing-bypass"),
    unavailable = el("span", "routing-current", "—");
  bypassCell.append(bypass.wrapper, unavailable);
  const editButton = button(
    "编辑",
    () => {
      if (!fixed && !editButton.disabled) events.edit?.();
    },
    "quiet",
  );
  const issue = copyable(el("p", "routing-row-error"));
  issue.id = `${key}-error`;
  issue.setAttribute("role", "alert");
  issue.hidden = true;
  row.append(grip, info, exit, bypassCell, enabled.wrapper, editButton, issue);

  return {
    row,
    bypass,
    editButton,
    update(
      value: Policy | RouteAction,
      detail: string,
      locked: boolean,
      ordinal: number | null,
      error = "",
    ) {
      const policy = typeof value === "string" ? null : value;
      const name = policy?.name ?? "其余流量";
      const action = policy?.match.kind === "source" ? "详情" : "编辑";
      const route = typeof value === "string" ? value : value.exit;
      title.textContent = name;
      description.textContent = detail;
      if (ordinal !== null) order.textContent = String(ordinal);
      row.classList.toggle(
        "routing-disabled",
        policy ? !policy.enabled : false,
      );
      row.classList.toggle("routing-sortable", !fixed && !locked);
      grip.disabled = fixed || locked;
      grip.setAttribute(
        "aria-label",
        fixed ? "其余流量固定末尾" : `拖动排序 ${name}`,
      );
      grip.title = fixed ? "固定末尾" : `拖动排序 ${name}`;
      enabled.input.checked = fixed || !!policy?.enabled;
      enabled.input.disabled = fixed || locked;
      enabled.input.setAttribute(
        "aria-label",
        fixed ? "其余流量始终启用" : `启用 ${name}`,
      );
      const available = !!policy && canBypass(policy);
      bypass.wrapper.hidden = !fixed && !available;
      unavailable.hidden = fixed || available;
      bypass.input.checked = !fixed && !!policy?.bypassTun;
      bypass.input.disabled = fixed || locked || !available;
      bypass.input.setAttribute(
        "aria-label",
        fixed ? "其余流量不支持绕过 TUN" : `${name} 绕过 TUN`,
      );
      editButton.textContent = action;
      editButton.setAttribute("aria-label", `${action} ${name}`);
      editButton.disabled =
        fixed || (locked && policy?.match.kind !== "source");
      exit.setAttribute("aria-label", `${name} 的出口`);
      issue.textContent = error;
      issue.hidden = !error;
      for (const input of radios) {
        input.checked = input.value === route;
        input.disabled = locked;
        input.setAttribute(
          "aria-label",
          `${name} 的出口：${input.value === "proxy" ? "代理" : "直连"}`,
        );
      }
      for (const control of [
        grip,
        ...radios,
        enabled.input,
        bypass.input,
        editButton,
      ]) {
        if (error) control.setAttribute("aria-describedby", issue.id);
        else control.removeAttribute("aria-describedby");
      }
    },
  };
}
