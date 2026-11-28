import { orderBefore } from "./routing-model";

interface Held {
  id: string;
  revision: number;
  original: string[];
  order: string[];
  active: boolean;
  pointer?: {
    id: number;
    x: number;
    y: number;
    startX: number;
    startY: number;
    capture: HTMLElement;
  };
  validDrop: boolean;
}

export function createRoutingReorder(
  list: HTMLElement,
  current: () => { ids: string[]; revision: number; writable: boolean },
  submit: (id: string, beforeId: string | null) => Promise<void>,
  redraw: () => void,
  announce: (message: string) => void,
) {
  let held: Held | null = null,
    saving = false,
    frame = 0,
    suppressClick = false;
  const scroller = list.closest("main")!;
  const row = (id: string) =>
    [...list.querySelectorAll<HTMLElement>(".routing-rule")].find(
      (e) => e.dataset.policy === id,
    )!;
  const focus = (id: string) =>
    row(id)
      ?.querySelector<HTMLButtonElement>(".routing-grip")
      ?.focus({ preventScroll: true });
  function paint() {
    if (!held?.active) return;
    const items = new Map(
      [...list.querySelectorAll<HTMLElement>(".routing-rule")].map((item) => [
        item.dataset.policy!,
        item,
      ]),
    );
    for (const [index, id] of held.order.entries()) {
      const item = items.get(id)!;
      if (list.children[index] !== item)
        list.insertBefore(item, list.children[index] ?? null);
      item.querySelector(".routing-index")!.textContent = String(index + 1);
    }
    row(held.id).classList.add("routing-dragging");
    row(held.id).classList.toggle("routing-drop", held.validDrop);
    row(held.id)
      .querySelector(".routing-grip")!
      .setAttribute("aria-pressed", "true");
  }
  function release() {
    const previous = held;
    held = null;
    cancelAnimationFrame(frame);
    frame = 0;
    list.classList.remove("routing-sorting");
    for (const item of list.querySelectorAll(".routing-dragging,.routing-drop"))
      item.classList.remove("routing-dragging", "routing-drop");
    if (previous) {
      row(previous.id)
        ?.querySelector(".routing-grip")
        ?.setAttribute("aria-pressed", "false");
      const p = previous.pointer;
      if (p?.capture.hasPointerCapture(p.id))
        p.capture.releasePointerCapture(p.id);
    }
    return previous;
  }
  function cancel(restoreFocus = false) {
    const previous = release();
    if (!previous) return;
    redraw();
    if (restoreFocus) {
      focus(previous.id);
      row(previous.id)?.scrollIntoView({ block: "nearest" });
    }
    if (previous.active) announce("已取消排序");
  }
  async function finish() {
    const previous = release();
    if (!previous) return;
    const now = current();
    const changed = previous.order.some((id, i) => id !== previous.original[i]);
    if (
      !previous.active ||
      !previous.validDrop ||
      !now.writable ||
      now.revision !== previous.revision ||
      !changed
    ) {
      redraw();
      if (previous.active) focus(previous.id);
      return;
    }
    const beforeId =
      previous.order[previous.order.indexOf(previous.id) + 1] ?? null;
    saving = true;
    try {
      await submit(previous.id, beforeId);
    } finally {
      saving = false;
      redraw();
      focus(previous.id);
    }
  }
  function pointerPosition() {
    if (!held?.pointer || !held.active) return;
    const p = held.pointer,
      bounds = list.getBoundingClientRect(),
      viewport = scroller.getBoundingClientRect();
    held.validDrop =
      p.x >= bounds.left &&
      p.x <= bounds.right &&
      p.y >= Math.max(bounds.top, viewport.top) &&
      p.y <= Math.min(bounds.bottom, viewport.bottom);
    if (held.validDrop) {
      const before =
        [...list.querySelectorAll<HTMLElement>(".routing-rule")].find(
          (item) => {
            if (item.dataset.policy === held!.id) return false;
            const rect = item.getBoundingClientRect();
            return p.y < rect.top + rect.height / 2;
          },
        )?.dataset.policy ?? null;
      held.order = orderBefore(held.order, held.id, before);
    }
    paint();
  }
  function scroll() {
    frame = 0;
    if (!held?.active || !held.pointer) return;
    const p = held.pointer,
      rect = scroller.getBoundingClientRect();
    if (
      p.x >= rect.left &&
      p.x <= rect.right &&
      p.y >= rect.top &&
      p.y <= rect.bottom
    ) {
      const distance =
        p.y < rect.top + 40 ? -8 : p.y > rect.bottom - 40 ? 8 : 0;
      if (distance) scroller.scrollTop += distance;
    }
    pointerPosition();
    frame = requestAnimationFrame(scroll);
  }
  list.addEventListener("pointerdown", (event) => {
    const target = event.target as HTMLElement;
    const item = target.closest<HTMLElement>(".routing-rule");
    if (!item || event.button !== 0 || !event.isPrimary || saving) return;
    if (
      target.closest(
        "input,select,textarea,a,.routing-source,.routing-row-error,label,button:not(.routing-grip)",
      )
    )
      return;
    if (event.pointerType === "touch" && !target.closest(".routing-grip"))
      return;
    cancel();
    const now = current();
    if (!now.writable) return;
    held = {
      id: item.dataset.policy!,
      revision: now.revision,
      original: now.ids,
      order: [...now.ids],
      active: false,
      validDrop: false,
      pointer: {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        startX: event.clientX,
        startY: event.clientY,
        capture: list,
      },
    };
    list.setPointerCapture(event.pointerId);
  });
  list.addEventListener("pointermove", (event) => {
    const p = held?.pointer;
    if (!p || p.id !== event.pointerId) return;
    p.x = event.clientX;
    p.y = event.clientY;
    if (!held!.active && Math.hypot(p.x - p.startX, p.y - p.startY) > 5) {
      held!.active = true;
      list.classList.add("routing-sorting");
      announce("松开以放置规则，Esc 取消");
      frame = requestAnimationFrame(scroll);
    }
    pointerPosition();
  });
  list.addEventListener("pointerup", (event) => {
    if (held?.pointer?.id !== event.pointerId) return;
    held.pointer.x = event.clientX;
    held.pointer.y = event.clientY;
    suppressClick = held.active;
    window.setTimeout(() => {
      suppressClick = false;
    }, 0);
    pointerPosition();
    void finish();
  });
  list.addEventListener("pointercancel", () => cancel());
  list.addEventListener("lostpointercapture", () => cancel());
  list.addEventListener(
    "click",
    (event) => {
      if (suppressClick) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    },
    true,
  );
  list.addEventListener("keydown", (event) => {
    if (event.key === "Tab" && held) cancel();
    if (event.key === "Escape" && held) {
      event.preventDefault();
      cancel(true);
      return;
    }
    const grip = (event.target as HTMLElement).closest(".routing-grip");
    if (!grip || saving || !current().writable) return;
    const id = grip.closest<HTMLElement>(".routing-rule")!.dataset.policy!;
    if (event.key === " " || event.key === "Enter") {
      event.preventDefault();
      if (held) {
        void finish();
        return;
      }
      const now = current();
      held = {
        id,
        revision: now.revision,
        original: now.ids,
        order: [...now.ids],
        active: true,
        validDrop: true,
      };
      list.classList.add("routing-sorting");
      paint();
      announce("已拿起规则，方向键移动，空格放下，Esc 取消");
    } else if (
      held &&
      !held.pointer &&
      ["ArrowUp", "ArrowDown"].includes(event.key)
    ) {
      event.preventDefault();
      const index = held.order.indexOf(id),
        next = index + (event.key === "ArrowUp" ? -1 : 1);
      if (next < 0 || next >= held.order.length) return;
      const remaining = held.order.filter((value) => value !== id);
      held.order = orderBefore(held.order, id, remaining[next] ?? null);
      paint();
      focus(id);
      row(id).scrollIntoView({ block: "nearest" });
      announce(`第 ${next + 1} 条，空格放下`);
    }
  });
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (held && !(event.target as HTMLElement).closest(".routing-grip"))
        cancel();
    },
    true,
  );
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) cancel();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && held) {
      event.preventDefault();
      cancel(true);
    }
  });
  window.addEventListener("blur", () => cancel());
  return {
    cancel,
    get active() {
      return !!held || saving;
    },
  };
}
