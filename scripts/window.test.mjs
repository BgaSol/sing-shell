import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

const url = (source) => `data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(source)).toString("base64")}`;
const domUrl = url(readFileSync(new URL("../src/dom.ts", import.meta.url), "utf8"));
const { icon, mountIcons, setIcon } = await import(domUrl);
const windowSource = readFileSync(new URL("../src/window.ts", import.meta.url), "utf8")
  .replace('import { getCurrentWindow } from "@tauri-apps/api/window";', 'const getCurrentWindow = () => globalThis.nativeWindow;')
  .replace('"./dom"', JSON.stringify(domUrl));
const { initializeWindow } = await import(url(windowSource));

class Element {
  attributes = new Map();
  dataset = {};
  children = [];
  classList = { add: (name) => this.attributes.set("class", name) };
  setAttribute(name, value) { this.attributes.set(name, value); }
  getAttribute(name) { return this.attributes.get(name); }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  querySelector() { return this.children[0]; }
}
function setup({ mac = false, fixture = false, native = true } = {}) {
  const elements = new Map(["window-close", "window-minimize", "window-maximize"].map(id => [id, new Element()]));
  let platform;
  globalThis.document = {
    getElementById: (id) => elements.get(id),
    createElementNS: () => new Element(),
    documentElement: { classList: { contains: () => mac, toggle: (_name, value) => { platform = value; } } },
  };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { platform: mac ? "MacIntel" : "Win32" } });
  globalThis.window = { ...(native ? { __TAURI_INTERNALS__: {} } : {}), ...(fixture ? { __SING_SHELL_FIXTURE__: true } : {}) };
  let resized, query = () => Promise.resolve(false);
  const calls = [];
  globalThis.nativeWindow = {
    close: async () => { calls.push("close"); },
    minimize: async () => { calls.push("minimize"); },
    toggleMaximize: async () => { calls.push("maximize"); },
    isMaximized: () => query(),
    onResized: async (handler) => { resized = handler; },
  };
  elements.get("window-maximize").append(icon("maximize"));
  return { elements, calls, setQuery: (next) => { query = next; }, resize: () => resized(), platform: () => fixture ? mac : platform };
}
const settle = () => new Promise(setImmediate);

test("static and dynamic icons share attributes and remount without duplication", () => {
  setup();
  const svg = icon("network");
  const root = { querySelectorAll: () => [svg] };
  mountIcons(root);
  mountIcons(root);
  assert.equal(svg.children.length, 2);
  assert.equal(svg.getAttribute("viewBox"), "0 0 24 24");
  assert.equal(svg.getAttribute("aria-hidden"), "true");
  assert.equal(svg.getAttribute("focusable"), "false");
  setIcon(svg, "close");
  assert.equal(svg.children.length, 1);
  assert.equal(svg.dataset.icon, "close");
});

test("browser and fixture set platform layout without native calls", async () => {
  for (const options of [{ mac: true, native: false }, { mac: true, fixture: true }, { native: false }]) {
    const state = setup(options);
    await initializeWindow(assert.fail);
    assert.equal(state.platform(), !!options.mac);
    assert.deepEqual(state.calls, []);
    assert.equal(state.elements.get("window-close").onclick, undefined);
  }
});

test("maximize state updates label and graphic together without replacing the button", async () => {
  const state = setup();
  state.setQuery(async () => true);
  await initializeWindow(assert.fail);
  const button = state.elements.get("window-maximize"), svg = button.children[0];
  assert.equal(button.getAttribute("aria-label"), "还原窗口");
  assert.equal(button.title, "还原窗口");
  assert.equal(svg.dataset.icon, "restore");
  state.setQuery(async () => false);
  state.resize();
  await settle();
  assert.equal(button.getAttribute("aria-label"), "最大化");
  assert.equal(svg.dataset.icon, "maximize");
  assert.equal(button.children[0], svg);
  await button.onclick();
  await state.elements.get("window-close").onclick();
  await state.elements.get("window-minimize").onclick();
  assert.deepEqual(state.calls, ["maximize", "close", "minimize"]);
});

test("late resize query cannot overwrite a newer window state and failures stay visible", async () => {
  const state = setup(), errors = [];
  await initializeWindow((error) => errors.push(error));
  let finish;
  state.setQuery(() => new Promise(resolve => { finish = resolve; }));
  state.resize();
  state.setQuery(async () => true);
  state.resize();
  await settle();
  finish(false);
  await settle();
  assert.equal(state.elements.get("window-maximize").children[0].dataset.icon, "restore");
  state.setQuery(async () => { throw Error("native read failed"); });
  state.resize();
  await settle();
  assert.equal(errors[0].message, "native read failed");
  assert.equal(state.elements.get("window-maximize").children[0].dataset.icon, "restore");
});
