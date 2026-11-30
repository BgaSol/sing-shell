import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
const moduleUrl = (source) =>
  `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
const urls = new Map();
function load(name) {
  if (urls.has(name)) return urls.get(name);
  const source =
    name === "api"
      ? `export const core = new Proxy({}, {get: (_, key) => (...args) => globalThis.routingTestCore[key](...args)});`
      : stripTypeScriptTypes(
          readFileSync(new URL(`../src/${name}.ts`, import.meta.url), "utf8"),
        )
          .replace(/import "\.\/[^\"]+\.css";/g, "")
          .replace(
            /from "\.\/([^\"]+)"/g,
            (_, dependency) => `from ${JSON.stringify(load(dependency))}`,
          );
  const url = moduleUrl(source);
  urls.set(name, url);
  return url;
}
const { createRouting } = await import(load("routing"));

// Only the DOM operations used by real routing rows, sources and event delegation.
class Element {
  constructor(tag = "div") {
    this.tagName = tag;
    this.children = [];
    this.attributes = new Map();
    this.dataset = {};
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.handlers = new Map();
    this.parentElement = null;
    this._text = "";
  }
  get isConnected() {
    return this === document.body || !!this.parentElement?.isConnected;
  }
  get className() {
    return this.attributes.get("class") ?? "";
  }
  set className(v) {
    this.attributes.set("class", v);
  }
  get classList() {
    return {
      contains: (c) => this.className.split(" ").includes(c),
      toggle: (c, on) => {
        const set = new Set(this.className.split(" ").filter(Boolean));
        if (on) set.add(c);
        else set.delete(c);
        this.className = [...set].join(" ");
      },
      add: (c) => {
        this.classList.toggle(c, true);
      },
      remove: (...values) =>
        values.forEach((c) => this.classList.toggle(c, false)),
    };
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    this.children.forEach((c) => (c.parentElement = null));
    this.children = [];
    this._text = v;
  }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
  }
  getAttribute(k) {
    return this.attributes.get(k) ?? null;
  }
  removeAttribute(k) {
    this.attributes.delete(k);
  }
  append(...nodes) {
    for (const node of nodes) {
      node.remove();
      node.parentElement = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    this.textContent = "";
    this.append(...nodes);
  }
  insertBefore(node, before) {
    node.remove();
    node.parentElement = this;
    this.children.splice(
      before ? this.children.indexOf(before) : this.children.length,
      0,
      node,
    );
  }
  remove() {
    if (this.parentElement)
      this.parentElement.children = this.parentElement.children.filter(
        (c) => c !== this,
      );
    this.parentElement = null;
  }
  matches(selector) {
    return selector
      .split(",")
      .some((s) =>
        s === "[hidden]"
          ? this.hidden
          : s === "[data-copyable]"
            ? this.attributes.has("data-copyable")
          : s.startsWith(".")
            ? this.classList.contains(s.slice(1))
            : s === "button:not(.routing-grip)"
              ? this.tagName === "button" &&
                !this.classList.contains("routing-grip")
              : this.tagName === s,
      );
  }
  closest(selector) {
    return this.matches(selector)
      ? this
      : (this.parentElement?.closest(selector) ?? null);
  }
  querySelectorAll(selector) {
    return this.children.flatMap((c) => [
      ...(c.matches(selector) ? [c] : []),
      ...c.querySelectorAll(selector),
    ]);
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  focus() {
    if (!this.disabled) document.activeElement = this;
  }
  addEventListener(name, fn) {
    const handlers = this.handlers.get(name) ?? [];
    handlers.push(fn);
    this.handlers.set(name, handlers);
  }
  fire(name, data = {}) {
    const event = {
      target: this,
      preventDefault() {},
      stopImmediatePropagation() {},
      ...data,
    };
    for (let node = this; node; node = node.parentElement) {
      for (const fn of node.handlers.get(name) ?? []) fn(event);
    }
  }
  scrollIntoView() {}
  hasPointerCapture() {
    return !!this.captured;
  }
  setPointerCapture() {
    this.captured = true;
  }
  releasePointerCapture() {
    this.captured = false;
  }
  getBoundingClientRect() {
    return { top: 0, bottom: 200, left: 0, right: 800, height: 60 };
  }
}
const policy = (id = "default", kind = "custom") => ({
  id,
  name: id === "default" ? "其余流量" : "普通规则",
  exit: "proxy",
  enabled: true,
  bypassTun: false,
  match:
    kind === "source"
      ? { kind, sourceId: "cn-domain" }
      : { kind, domains: [], ipCidrs: ["192.0.2.1"] },
});
const settle = () => new Promise(setImmediate);
function setup(policies = [policy()]) {
  const body = new Element("body");
  globalThis.document = {
    body,
    activeElement: body,
    hidden: false,
    createElement: (tag) => new Element(tag),
    createElementNS: (_, tag) => new Element(tag),
    addEventListener() {},
  };
  globalThis.window = { addEventListener() {}, setTimeout };
  const frames = new Map();
  let frameId = 0;
  globalThis.requestAnimationFrame = (fn) => {
    frames.set(++frameId, fn);
    return frameId;
  };
  globalThis.cancelAnimationFrame = (id) => frames.delete(id);
  const main = new Element("main");
  body.append(main);
  const elements = new Map();
  for (const id of [
    "routing-panel",
    "routing-rules",
    "policy-list",
    "routing-state",
    "routing-count",
    "add-custom",
    "add-source",
    "undo-routing-remove",
  ]) {
    const e = new Element();
    e.id = id;
    elements.set(id, e);
    main.append(e);
  }
  elements.get("routing-rules").append(elements.get("policy-list"));
  document.getElementById = (id) => elements.get(id) ?? find(body, id);
  function find(root, id) {
    if (root.id === id) return root;
    for (const c of root.children) {
      const result = find(c, id);
      if (result) return result;
    }
    return null;
  }
  let snapshot = {
    core: { canEditConnection: true },
    settings: {
      profile: {
        mode: "generated",
        routing: { policies, defaultExit: "proxy" },
      },
      routingRevision: 1,
    },
    runtime: { pid: null },
    storageError: null,
    closing: false,
  };
  const writes = [];
  let saveError = null,
    readError = false;
  globalThis.routingTestCore = {
    async sources() {
      return [
        {
          definition: {
            id: "cn-domain",
            name: "国内站点",
            repository: "test",
            license: "GPL",
          },
          preference: { automatic: true, intervalHours: 24 },
          status: { phase: "idle" },
        },
      ];
    },
    async changeRouting(change, revision) {
      writes.push({ change, revision });
      if (saveError) throw Error(saveError);
      assert.equal(revision, snapshot.settings.routingRevision);
      const routing = structuredClone(snapshot.settings.profile.routing);
      if (change.kind === "default") routing.defaultExit = change.exit;
      else if (change.kind === "reorder") {
        const index = routing.policies.findIndex((p) => p.id === change.id);
        const [moved] = routing.policies.splice(index, 1);
        const before =
          change.beforeId === null
            ? routing.policies.length
            : routing.policies.findIndex((p) => p.id === change.beforeId);
        routing.policies.splice(before, 0, moved);
      } else throw Error("unexpected write");
      snapshot = {
        ...snapshot,
        settings: {
          ...snapshot.settings,
          routingRevision: revision + 1,
          profile: { ...snapshot.settings.profile, routing },
        },
      };
      return { routing, routingRevision: revision + 1, removed: null };
    },
  };
  const routing = createRouting(
    { open: false },
    async () => {
      if (readError) throw Error("read failed");
      routing.render(snapshot);
    },
    (e) => {
      throw e;
    },
  );
  routing.render(snapshot);
  const fixed = elements.get("routing-rules").children[1];
  const radios = () =>
    fixed.querySelectorAll("input").filter((i) => i.type === "radio");
  return {
    routing,
    elements,
    fixed,
    radios,
    writes,
    frames,
    snapshot: () => snapshot,
    render(patch = {}) {
      snapshot = { ...snapshot, ...patch };
      routing.render(snapshot);
    },
    saveError(value) {
      saveError = value;
    },
    readError(value) {
      readError = value;
    },
    async choose(exit) {
      for (const radio of radios()) {
        radio.checked = radio.value === exit;
      }
      radios()
        .find((i) => i.value === exit)
        .onchange();
      await settle();
    },
  };
}

test("default shares the six-column row and keeps fixed controls disabled across snapshots", () => {
  const s = setup();
  const ordinary = s.elements.get("policy-list").children[0];
  assert.deepEqual(
    s.fixed.children.map((c) => c.tagName),
    ordinary.children.map((c) => c.tagName),
  );
  assert.equal(s.fixed.dataset.policy, undefined);
  assert.equal(s.elements.get("policy-list").children.length, 1);
  assert.equal(s.fixed.classList.contains("routing-disabled"), false);
  const switches = s.fixed
    .querySelectorAll("input")
    .filter((i) => i.type === "checkbox");
  assert.deepEqual(
    switches.map((i) => [i.checked, i.disabled]),
    [
      [false, true],
      [true, true],
    ],
  );
  assert.ok(s.fixed.querySelectorAll("button").every((b) => b.disabled));
  assert.notEqual(s.radios()[0].name, ordinary.querySelector("input").name);
  const original = s.fixed;
  s.render();
  s.render({ closing: true });
  s.render({ closing: false });
  assert.equal(s.elements.get("routing-rules").children[1], original);
  assert.ok(s.fixed.querySelectorAll("button").every((b) => b.disabled));
  assert.ok(s.radios().every((r) => !r.disabled));
  assert.equal(s.elements.get("routing-count").textContent, "2 条");
});
test("only a changed default exit reaches the existing default command", async () => {
  const s = setup();
  const ordinary = s.snapshot().settings.profile.routing.policies;
  await s.choose("direct");
  assert.deepEqual(s.writes, [
    { change: { kind: "default", exit: "direct" }, revision: 1 },
  ]);
  assert.deepEqual(s.snapshot().settings.profile.routing.policies, ordinary);
  assert.equal(s.radios().find((r) => r.value === "direct").checked, true);
  await s.choose("direct");
  assert.equal(s.writes.length, 1);
  assert.ok(s.fixed.querySelectorAll("button").every((b) => b.disabled));
});
test("default failure stays in its own row and readonly snapshots lock its exit", async () => {
  const s = setup();
  s.saveError("disk failure");
  await s.choose("direct");
  const error = s.fixed.querySelector(".routing-row-error");
  assert.equal(error.textContent, "disk failure");
  assert.equal(error.hidden, false);
  assert.equal(
    s.elements
      .get("policy-list")
      .children[0].querySelector(".routing-row-error").textContent,
    "",
  );
  assert.equal(s.radios()[0].getAttribute("aria-describedby"), error.id);
  assert.equal(s.radios().find((r) => r.value === "proxy").checked, true);
  s.render({
    settings: {
      ...s.snapshot().settings,
      profile: { ...s.snapshot().settings.profile, mode: "externalConfig" },
    },
  });
  assert.ok(s.radios().every((r) => r.disabled));
  await s.choose("direct");
  assert.equal(s.writes.length, 1);
});
test("a saved receipt survives failed refresh, while unknown results remain locked", async () => {
  const s = setup();
  s.readError(true);
  await s.choose("direct");
  assert.equal(s.radios().find((r) => r.value === "direct").checked, true);
  assert.equal(s.writes.length, 1);
  assert.match(s.elements.get("routing-state").textContent, /已保存/);
  s.saveError("receipt lost");
  await s.choose("proxy");
  assert.ok(s.radios().every((r) => r.disabled));
  assert.match(s.elements.get("routing-state").textContent, /无法确认/);
  assert.equal(
    s.fixed.querySelector(".routing-row-error").textContent,
    "receipt lost",
  );
  s.readError(false);
  s.render();
  assert.ok(s.radios().every((r) => !r.disabled));
  assert.ok(s.fixed.querySelectorAll("button").every((b) => b.disabled));
});
test("empty and full policy sets leave one fixed tail without using editable capacity", () => {
  for (const count of [0, 1, 100]) {
    const s = setup(Array.from({ length: count }, (_, i) => policy(`p-${i}`)));
    assert.equal(s.elements.get("routing-rules").children.length, 2);
    assert.equal(
      s.elements.get("routing-count").textContent,
      `${count + 1} 条`,
    );
    assert.equal(
      s.fixed.querySelector(".routing-index").textContent,
      String(count + 1),
    );
    assert.equal(s.elements.get("add-custom").disabled, count === 100);
  }
});

test("fixed-row pointer and keyboard events never enter the sortable list", () => {
  const s = setup();
  for (const pointerType of ["mouse", "touch"]) {
    for (const target of [
      s.fixed,
      s.fixed.querySelector(".row-info"),
      s.fixed.querySelector(".routing-grip"),
    ]) {
      target.fire("pointerdown", {
        button: 0,
        isPrimary: true,
        pointerId: 1,
        pointerType,
        clientX: 40,
        clientY: 20,
      });
      target.fire("pointermove", { pointerId: 1, clientX: 40, clientY: 100 });
      target.fire("pointerup", { pointerId: 1, clientX: 40, clientY: 100 });
      for (const key of [" ", "ArrowUp", "Enter"])
        target.fire("keydown", { key });
    }
  }
  assert.equal(s.elements.get("policy-list").captured, undefined);
  assert.equal(s.frames.size, 0);
  assert.equal(s.writes.length, 0);
});

test("copyable error text never starts a pointer reorder", () => {
  const s = setup([policy("a"), policy("b")]);
  const list = s.elements.get("policy-list");
  const issue = list.querySelector(".routing-row-error");
  assert.equal(issue.getAttribute("data-copyable"), "");
  issue.fire("pointerdown", { button: 0, isPrimary: true, pointerId: 1, pointerType: "mouse", clientX: 40, clientY: 20 });
  assert.equal(list.captured, undefined);
  assert.equal(s.writes.length, 0);
});

test("shared list keeps a real fixed sibling outside pointer drops and keyboard ordering", async () => {
  const s = setup([policy("a"), policy("b"), policy("c")]);
  const list = s.elements.get("policy-list");
  const first = list.children[0],
    fixed = s.fixed;
  const rect = (top, height) => ({
    top, bottom: top + height, left: 0, right: 800, height,
  });
  list.getBoundingClientRect = () => rect(0, list.children.length * 60);
  for (const row of list.children)
    row.getBoundingClientRect = () => rect(list.children.indexOf(row) * 60, 60);
  fixed.getBoundingClientRect = () => rect(list.getBoundingClientRect().bottom, 60);
  const order = () => list.children.map((row) => row.dataset.policy);
  const pointer = (name, y) =>
    list.fire(name, {
      target: first,
      button: 0,
      isPrimary: true,
      pointerId: 1,
      pointerType: "mouse",
      clientX: 40,
      clientY: y,
    });
  pointer("pointerdown", 20);
  pointer("pointermove", 175);
  assert.deepEqual(order(), ["b", "c", "a"]);
  assert.equal(s.elements.get("routing-rules").children[1], fixed);
  pointer("pointerup", fixed.getBoundingClientRect().top + 10);
  await settle();
  assert.deepEqual(order(), ["a", "b", "c"]);
  assert.equal(s.writes.length, 0);
  assert.equal(list.captured, false);
  assert.equal(s.frames.size, 0);

  const grip = first.querySelector(".routing-grip");
  for (const key of [" ", "ArrowDown", "ArrowDown", "ArrowDown"])
    grip.fire("keydown", { key });
  assert.deepEqual(order(), ["b", "c", "a"]);
  assert.equal(s.writes.length, 0);
  grip.fire("keydown", { key: " " });
  await settle();
  assert.deepEqual(s.writes, [
    { change: { kind: "reorder", id: "a", beforeId: null }, revision: 1 },
  ]);
  assert.equal(list.children[2], first);
  assert.equal(s.elements.get("routing-rules").children[1], fixed);
  assert.equal(fixed.querySelector(".routing-index").textContent, "4");
});

test("a late failure for a vanished policy remains visible in the page status", async () => {
  const s = setup([policy("source", "source")]);
  const row = s.elements.get("policy-list").children[0];
  routingTestCore.changeRouting = async () => {
    const snapshot = s.snapshot();
    s.render({
      settings: {
        ...snapshot.settings,
        routingRevision: 2,
        profile: {
          ...snapshot.settings.profile,
          routing: { policies: [], defaultExit: "proxy" },
        },
      },
    });
    throw Error("receipt lost after removal");
  };
  row
    .querySelector(".routing-source")
    .querySelectorAll("button")
    .find((b) => b.textContent === "移除此规则")
    .onclick();
  await settle();
  assert.equal(s.elements.get("policy-list").children.length, 0);
  assert.equal(
    s.elements.get("routing-state").textContent,
    "receipt lost after removal",
  );
  assert.equal(s.fixed.querySelector(".routing-row-error").hidden, true);
});
test("source details remain inspectable but their remove action stays locked", async () => {
  const s = setup([policy("source", "source")]);
  await s.routing.refreshSources();
  const row = s.elements.get("policy-list").children[0];
  const detail = row.querySelector(".routing-source");
  const remove = detail
    .querySelectorAll("button")
    .find((b) => b.textContent === "移除此规则");
  const button = row.children[5];
  s.render({ closing: true });
  assert.equal(button.disabled, false);
  assert.equal(remove.disabled, true);
  assert.ok(detail.querySelectorAll("input").every((i) => i.disabled));
  button.onclick();
  assert.equal(detail.hidden, false);
  const identity = detail;
  s.render({ closing: false });
  assert.equal(row.querySelector(".routing-source"), identity);
  assert.equal(remove.disabled, false);
  assert.ok(s.fixed.querySelectorAll("button").every((b) => b.disabled));
});

test("an in-flight default save locks other writes without enabling fixed controls", async () => {
  const s = setup();
  let complete;
  const gate = new Promise((resolve) => (complete = resolve));
  const persist = routingTestCore.changeRouting;
  routingTestCore.changeRouting = async (...args) => {
    await gate;
    return persist(...args);
  };
  await s.choose("direct");
  s.render();
  assert.ok(s.radios().every((r) => r.disabled));
  assert.ok(s.fixed.querySelectorAll("button").every((b) => b.disabled));
  assert.equal(s.elements.get("add-custom").disabled, true);
  await s.choose("proxy");
  assert.equal(s.writes.length, 0);
  complete();
  await settle();
  assert.equal(s.writes.length, 1);
  assert.deepEqual(s.writes[0].change, { kind: "default", exit: "direct" });
  assert.ok(s.radios().every((r) => !r.disabled));
  assert.ok(s.fixed.querySelectorAll("button").every((b) => b.disabled));
});
