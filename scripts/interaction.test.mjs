import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

const source = readFileSync(
  new URL("../src/interaction.ts", import.meta.url),
  "utf8",
).replace(/^import .*;\r?\n/gm, "");
const { initializeInteractions } = await import(
  `data:text/javascript;base64,${Buffer.from(
    "const Menu = { new: (...args) => globalThis.nativeMenu(...args) };\n" +
      "class LogicalPosition { constructor(x,y) { this.x=x; this.y=y; } }\n" +
      "const writeText = (...args) => globalThis.writeText(...args);\n" +
      stripTypeScriptTypes(source),
  ).toString("base64")}`
);

class Target {
  handlers = new Map();
  addEventListener(name, fn) {
    const handlers = this.handlers.get(name) ?? [];
    handlers.push(fn);
    this.handlers.set(name, handlers);
  }
  fire(name, options = {}) {
    const event = {
      target: this,
      defaultPrevented: false,
      clientX: 20,
      clientY: 30,
      preventDefault() {
        this.defaultPrevented = true;
      },
      ...options,
    };
    for (const fn of this.handlers.get(name) ?? []) fn(event);
    return event;
  }
}
class Element extends Target {
  isConnected = true;
  visible = true;
  blocked = false;
  constructor({
    parent = null,
    input = false,
    copyable = false,
    text = "",
  } = {}) {
    super();
    Object.assign(this, {
      parentElement: parent,
      input,
      copyable,
      innerText: text,
    });
  }
  closest(selector) {
    if (selector.includes("[hidden]"))
      return this.blocked
        ? this
        : (this.parentElement?.closest(selector) ?? null);
    if (selector === "[data-copyable]")
      return this.copyable
        ? this
        : (this.parentElement?.closest(selector) ?? null);
    return this.input ? this : (this.parentElement?.closest(selector) ?? null);
  }
  getClientRects() {
    return this.visible ? [{}] : [];
  }
  getBoundingClientRect() {
    return { left: 5, bottom: 10 };
  }
}
const flush = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
function setup(mac = false) {
  globalThis.Element = Element;
  globalThis.Node = Element;
  globalThis.document = new Target();
  globalThis.window = new Target();
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { platform: mac ? "MacIntel" : "Win32" },
  });
  globalThis.getComputedStyle = () => ({ visibility: "visible" });
  const body = new Element();
  const owner = new Element({
    parent: body,
    copyable: true,
    text: "诊断 <tag>\n第二行 😀",
  });
  const child = new Element({ parent: owner });
  const input = new Element({ parent: body, input: true });
  const selection = {
    isCollapsed: true,
    anchorNode: null,
    focusNode: null,
    text: "",
    toString() {
      return this.text;
    },
    removeAllRanges() {
      this.removed = true;
    },
    addRange(range) {
      this.range = range;
    },
  };
  document.activeElement = body;
  document.hidden = false;
  document.getSelection = () => selection;
  document.createRange = () => ({
    selectNodeContents(node) {
      this.node = node;
    },
  });
  const menus = [],
    writes = [],
    errors = [];
  let nextMenu = null,
    writeError = null,
    createError = null,
    popupError = null;
  globalThis.nativeMenu = async (options) => {
    if (createError) throw createError;
    const menu = {
      options,
      closed: 0,
      popup(position) {
        this.position = position;
        return popupError ? Promise.reject(popupError) : Promise.resolve();
      },
      async close() {
        this.closed++;
      },
    };
    menus.push(menu);
    if (nextMenu) await nextMenu.promise;
    return menu;
  };
  globalThis.writeText = async (text) => {
    if (writeError) throw writeError;
    writes.push(text);
  };
  const interactions = initializeInteractions((e) => errors.push(e));
  const context = (target = child) => document.fire("contextmenu", { target });
  const copy = () => {
    const values = [];
    const event = document.fire("copy", {
      clipboardData: { setData: (...args) => values.push(args) },
    });
    return { event, values };
  };
  const select = (start = child, finish = child) =>
    Object.assign(selection, {
      isCollapsed: false,
      anchorNode: start,
      focusNode: finish,
      text: "选中 😀",
    });
  return {
    body,
    owner,
    child,
    input,
    selection,
    menus,
    writes,
    errors,
    interactions,
    context,
    copy,
    select,
    delayMenu: () => (nextMenu = deferred()),
    failWrite: () => {
      writeError = Error("写入失败");
    },
    failCreate: () => {
      createError = Error("创建失败");
    },
    failPopup: () => {
      popupError = Error("弹出失败");
    },
  };
}

test("native input owns context, copy, paste and select-all even with an old log selection", async () => {
  const s = setup();
  s.select();
  document.activeElement = s.input;
  assert.equal(s.context(s.input).defaultPrevented, false);
  assert.equal(s.copy().event.defaultPrevented, false);
  for (const type of ["paste", "keydown"]) {
    assert.equal(
      document.fire(type, { target: s.input, ctrlKey: true, key: "a" })
        .defaultPrevented,
      false,
    );
  }
  await flush();
  assert.equal(s.menus.length, 0);
});
test("ordinary, hidden, inert and disabled content cannot produce a menu or page copy", async () => {
  const s = setup();
  assert.equal(s.context(s.body).defaultPrevented, true);
  s.owner.blocked = true;
  s.context();
  s.owner.blocked = false;
  s.owner.visible = false;
  s.context();
  s.input.blocked = true;
  assert.equal(s.context(s.input).defaultPrevented, true);
  await flush();
  assert.equal(s.menus.length, 0);
  assert.equal(s.copy().values.length, 0);
});
test("menu snapshots visible text and remains alive after popup resolves", async () => {
  const s = setup();
  s.context();
  await flush();
  const menu = s.menus[0];
  assert.equal(menu.closed, 0);
  s.owner.innerText = "刷新后的内容";
  document.activeElement = s.input;
  menu.options.items[0].action();
  await flush();
  assert.deepEqual(s.writes, ["诊断 <tag>\n第二行 😀"]);
  assert.equal(menu.closed, 1);
});
test("only selections fully inside the chosen region replace its complete text", async () => {
  const s = setup();
  s.select();
  s.context();
  await flush();
  s.menus[0].options.items[0].action();
  await flush();
  assert.deepEqual(s.writes, ["选中 😀"]);
  s.select(s.child, s.body);
  s.context();
  await flush();
  s.menus[1].options.items[0].action();
  await flush();
  assert.equal(s.writes[1], s.owner.innerText);
});
test("keyboard copy writes only plain text and region select-all never captures the whole app", () => {
  const s = setup();
  s.select();
  assert.deepEqual(s.copy().values, [["text/plain", "选中 😀"]]);
  document.fire("keydown", { target: s.child, ctrlKey: true, key: "a" });
  assert.equal(s.selection.range.node, s.owner);
  s.selection.isCollapsed = true;
  s.selection.range = null;
  assert.equal(
    document.fire("keydown", { target: s.body, ctrlKey: true, key: "a" })
      .defaultPrevented,
    true,
  );
  assert.equal(s.selection.range, null);
});
test("Mac Control editing, IME, Tab, Shift+Tab and business keys pass through", () => {
  const s = setup(true);
  for (const options of [
    { ctrlKey: true, key: "a" },
    { metaKey: true, key: "a", isComposing: true },
    { key: "Tab" },
    { key: "Tab", shiftKey: true },
    { key: "Escape" },
    { key: "Enter", metaKey: true },
  ]) {
    assert.equal(
      document.fire("keydown", { target: s.child, ...options })
        .defaultPrevented,
      false,
    );
  }
  assert.equal(
    document.fire("keydown", { target: s.child, metaKey: true, key: "a" })
      .defaultPrevented,
    true,
  );
});
test("a late menu creation is disposed before a newer menu and old actions cannot copy", async () => {
  const s = setup();
  const gate = s.delayMenu();
  s.context();
  await flush();
  s.context();
  gate.resolve();
  await flush();
  assert.equal(s.menus[0].closed, 1);
  assert.equal(s.menus[1].closed, 0);
  s.menus[0].options.items[0].action();
  await flush();
  assert.equal(s.writes.length, 0);
  s.menus[1].options.items[0].action();
  await flush();
  assert.equal(s.writes.length, 1);
});
test("navigation, dialog close, hide and document dismissal invalidate menu callbacks; cancelling can reopen", async () => {
  const s = setup();
  for (const cancel of [
    () => s.interactions.clear(),
    () => document.fire("close"),
    () => {
      document.hidden = true;
      document.fire("visibilitychange");
    },
    () => window.fire("pagehide"),
  ]) {
    document.hidden = false;
    s.context();
    await flush();
    const menu = s.menus.at(-1);
    cancel();
    menu.options.items[0].action();
    await flush();
    assert.equal(menu.closed, 1);
  }
  assert.equal(s.writes.length, 0);
  document.hidden = false;
  s.context();
  await flush();
  assert.equal(s.menus.at(-1).closed, 0);
});
test("clipboard, creation and popup failures are reported without changing content", async () => {
  for (const failure of ["failWrite", "failCreate", "failPopup"]) {
    const s = setup();
    s[failure]();
    s.context();
    await flush();
    if (failure === "failWrite") {
      s.menus[0].options.items[0].action();
      await flush();
    }
    assert.equal(s.errors.length, 1);
    assert.equal(s.writes.length, 0);
    assert.equal(s.owner.innerText, "诊断 <tag>\n第二行 😀");
  }
});
test("page zoom and external drops are blocked without cancelling ordinary scroll or text input", () => {
  const s = setup();
  assert.equal(
    document.fire("wheel", { ctrlKey: false }).defaultPrevented,
    false,
  );
  assert.equal(
    document.fire("wheel", { ctrlKey: true }).defaultPrevented,
    true,
  );
  assert.equal(document.fire("gesturestart").defaultPrevented, true);
  assert.equal(
    document.fire("drop", { target: s.body }).defaultPrevented,
    true,
  );
  assert.equal(
    document.fire("drop", {
      target: s.input,
      dataTransfer: { types: ["Files"] },
    }).defaultPrevented,
    true,
  );
  assert.equal(
    document.fire("drop", {
      target: s.input,
      dataTransfer: { types: ["text/plain"] },
    }).defaultPrevented,
    false,
  );
  assert.equal(
    document.fire("dragstart", { target: s.child }).defaultPrevented,
    false,
  );
});
