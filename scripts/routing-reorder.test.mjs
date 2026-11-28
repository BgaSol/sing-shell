import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
const url = (source) =>
  `data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(source)).toString("base64")}`;
const modelUrl = url(
  readFileSync(new URL("../src/routing-model.ts", import.meta.url), "utf8"),
);
const { createRoutingReorder } = await import(
  url(
    readFileSync(
      new URL("../src/routing-reorder.ts", import.meta.url),
      "utf8",
    ).replace('"./routing-model"', JSON.stringify(modelUrl)),
  )
);

class Target {
  handlers = new Map();
  addEventListener(name, fn) {
    const callbacks = this.handlers.get(name) ?? [];
    callbacks.push(fn);
    this.handlers.set(name, callbacks);
  }
  fire(name, data = {}) {
    const event = {
      preventDefault() {},
      stopImmediatePropagation() {},
      ...data,
    };
    for (const fn of this.handlers.get(name) ?? []) fn(event);
  }
}
const classes = () => {
  const values = new Set();
  return {
    add: (...v) => v.forEach((v) => values.add(v)),
    remove: (...v) => v.forEach((v) => values.delete(v)),
    toggle: (v, on) => (on ? values.add(v) : values.delete(v)),
    contains: (v) => values.has(v),
  };
};
function setup() {
  globalThis.document = new Target();
  document.hidden = false;
  globalThis.window = new Target();
  window.setTimeout = setTimeout;
  const frames = new Map();
  let serial = 0;
  globalThis.requestAnimationFrame = (fn) => {
    frames.set(++serial, fn);
    return serial;
  };
  globalThis.cancelAnimationFrame = (id) => frames.delete(id);
  const list = new Target(),
    main = {
      scrollTop: 0,
      getBoundingClientRect: () => ({
        top: 0,
        bottom: 140,
        left: 0,
        right: 500,
      }),
    };
  let ids = ["a", "b", "c"],
    revision = 1,
    writable = true;
  const writes = [],
    messages = [];
  const rows = new Map(
    ids.map((id) => {
      const grip = {
        setAttribute() {},
        focus() {
          document.activeElement = grip;
        },
        closest: (selector) =>
          selector === ".routing-rule"
            ? row
            : selector === ".routing-grip"
              ? grip
              : null,
      };
      const row = {
        dataset: { policy: id },
        classList: classes(),
        querySelector: (selector) =>
          selector === ".routing-grip" ? grip : { textContent: "" },
        scrollIntoView() {
          main.scrollTop = Math.min(main.scrollTop, list.children.indexOf(row) * 40);
        },
        getBoundingClientRect: () => ({
          top: list.children.indexOf(row) * 40 - main.scrollTop,
          height: 40,
        }),
        closest: (selector) => (selector === ".routing-rule" ? row : null),
      };
      return [id, row];
    }),
  );
  list.classList = classes();
  let captured = null;
  list.hasPointerCapture = (pointer) => captured === pointer;
  list.setPointerCapture = (pointer) => {
    captured = pointer;
  };
  list.releasePointerCapture = () => {
    captured = null;
  };
  list.children = ids.map((id) => rows.get(id));
  list.closest = () => main;
  list.getBoundingClientRect = () => ({
    top: -main.scrollTop,
    bottom: 132 - main.scrollTop,
    left: 0,
    right: 500,
  });
  list.querySelectorAll = (selector) =>
    selector === ".routing-rule"
      ? [...list.children]
      : list.children.filter(
          (row) =>
            row.classList.contains("routing-dragging") ||
            row.classList.contains("routing-drop"),
        );
  list.insertBefore = (item, before) => {
    list.children = list.children.filter((row) => row !== item);
    list.children.splice(
      before ? list.children.indexOf(before) : list.children.length,
      0,
      item,
    );
  };
  const redraw = () => {
    list.children = ids.map((id) => rows.get(id));
  };
  const control = createRoutingReorder(
    list,
    () => ({ ids: [...ids], revision, writable }),
    async (id, beforeId) => {
      writes.push({ id, beforeId });
      ids = list.children.map((row) => row.dataset.policy);
      revision++;
    },
    redraw,
    (message) => messages.push(message),
  );
  const target = rows.get("a");
  const pointer = (name, x, y) =>
    list.fire(name, {
      target,
      pointerId: 1,
      button: 0,
      isPrimary: true,
      pointerType: "mouse",
      clientX: x,
      clientY: y,
    });
  const key = (key) =>
    list.fire("keydown", {
      target: target.querySelector(".routing-grip"),
      key,
    });
  return {
    list,
    main,
    control,
    writes,
    messages,
    frames,
    pointer,
    key,
    rows,
    order: () => list.children.map((row) => row.dataset.policy),
    bump: () => revision++,
    lock: () => {
      writable = false;
    },
  };
}
test("pointer preview writes once on release and does not replace stable row objects", async () => {
  const s = setup(),
    a = s.rows.get("a");
  s.pointer("pointerdown", 40, 20);
  s.pointer("pointermove", 40, 130);
  assert.equal(s.list.hasPointerCapture(1), true);
  assert.deepEqual(s.order(), ["b", "c", "a"]);
  assert.equal(s.writes.length, 0);
  s.pointer("pointerup", 40, 130);
  await new Promise(setImmediate);
  assert.deepEqual(s.writes, [{ id: "a", beforeId: null }]);
  assert.equal(s.list.children[2], a);
  assert.equal(s.frames.size, 0);
  assert.equal(s.list.hasPointerCapture(1), false);
});
test("no move, outside release, pointer cancellation, revision change and explicit cancel never save", async () => {
  for (const mode of [
    "click",
    "outside",
    "pointercancel",
    "revision",
    "cancel",
    "blur",
    "escape",
  ]) {
    const s = setup();
    s.pointer("pointerdown", 40, 20);
    if (mode !== "click") s.pointer("pointermove", 40, 130);
    if (mode === "pointercancel") s.list.fire("pointercancel");
    else if (mode === "revision") {
      s.bump();
      s.pointer("pointerup", 40, 130);
    } else if (mode === "cancel") s.control.cancel();
    else if (mode === "blur") window.fire("blur");
    else if (mode === "escape") document.fire("keydown", { key: "Escape" });
    else
      s.pointer(
        "pointerup",
        mode === "outside" ? 600 : 40,
        mode === "click" ? 20 : 130,
      );
    await new Promise(setImmediate);
    assert.equal(s.writes.length, 0, mode);
    assert.deepEqual(s.order(), ["a", "b", "c"], mode);
    assert.equal(s.frames.size, 0, mode);
  }
});
test("keyboard changes are one transaction, with Escape and Tab restoring the preview", async () => {
  const s = setup();
  s.key(" ");
  s.key("ArrowDown");
  s.key("ArrowDown");
  assert.equal(s.writes.length, 0);
  assert.deepEqual(s.order(), ["b", "c", "a"]);
  s.main.scrollTop = 60;
  s.key("Escape");
  assert.deepEqual(s.order(), ["a", "b", "c"]);
  assert.equal(s.main.scrollTop, 0);
  s.key(" ");
  s.key("ArrowDown");
  s.key("Tab");
  assert.deepEqual(s.order(), ["a", "b", "c"]);
  s.key(" ");
  s.key("ArrowDown");
  s.key(" ");
  await new Promise(setImmediate);
  assert.deepEqual(s.writes, [{ id: "a", beforeId: "c" }]);
});
test("edge scrolling runs only during the held pointer and stops on hidden or read-only state", () => {
  const s = setup();
  s.pointer("pointerdown", 40, 20);
  s.pointer("pointermove", 40, 130);
  const callback = [...s.frames.values()][0];
  s.frames.clear();
  callback();
  assert.ok(s.main.scrollTop > 0);
  document.hidden = true;
  document.fire("visibilitychange");
  assert.equal(s.frames.size, 0);
  assert.deepEqual(s.order(), ["a", "b", "c"]);
  s.lock();
  s.pointer("pointerdown", 40, 20);
  assert.equal(s.control.active, false);
});
