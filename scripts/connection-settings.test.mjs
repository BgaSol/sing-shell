import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

const source = stripTypeScriptTypes(
  readFileSync(
    new URL("../src/connection-settings.ts", import.meta.url),
    "utf8",
  ),
)
  .replace(
    /import \{[^}]*\} from "\.\/api";/,
    "const core = { saveConnection: (...args) => globalThis.connectionTest.save(...args) };",
  )
  .replace(
    'import { element } from "./dom";',
    "const element = id => globalThis.connectionTest.elements[id];",
  );
const { createConnectionSettings } = await import(
  `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
);
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};
function fixture() {
  let snapshot = {
    core: { initialized: true },
    settings: {
      connectionRevision: 0,
      profile: { mode: "generated", connection: { ipv4Compatibility: false } },
    },
  };
  const box = { checked: false, setAttribute() {} },
    result = { textContent: "" };
  const saved = deferred();
  let failRefresh = false;
  globalThis.connectionTest = {
    elements: {
      "ipv4-compatibility": box,
      "connection-settings-result": result,
    },
    save: () => saved.promise,
  };
  const controller = createConnectionSettings(async () => {
    if (failRefresh) throw Error("read failed");
    controller.render(snapshot);
  });
  controller.render(snapshot);
  return {
    box,
    result,
    saved,
    controller,
    update(value) {
      snapshot = {
        ...snapshot,
        settings: {
          ...snapshot.settings,
          connectionRevision: snapshot.settings.connectionRevision + 1,
          profile: {
            ...snapshot.settings.profile,
            connection: { ipv4Compatibility: value },
          },
        },
      };
      return snapshot.settings;
    },
    refreshFails() {
      failRefresh = true;
    },
    render() {
      controller.render(snapshot);
    },
    change() {
      box.checked = true;
      box.onchange();
    },
  };
}
test("connection waits for the accepted save and polling does not overwrite its input", async () => {
  const f = fixture();
  f.change();
  f.render();
  assert.equal(f.box.checked, true);
  assert.equal(f.box.disabled, true);
  let connected = false;
  const pending = f.controller.beforeConnect().then(() => {
    connected = true;
  });
  await Promise.resolve();
  assert.equal(connected, false);
  f.saved.resolve(f.update(true));
  await pending;
  assert.equal(f.box.checked, true);
  assert.equal(f.box.disabled, false);
});
test("failed save aborts the waiting connection, reconciles, and permits a later explicit connection", async () => {
  const f = fixture();
  f.change();
  const pending = assert.rejects(f.controller.beforeConnect(), /conflict/);
  f.saved.reject(Error("conflict"));
  await pending;
  assert.equal(f.box.checked, false);
  assert.match(f.result.textContent, /保存未确认/);
  await f.controller.beforeConnect();
});
test("saved preference survives refresh failure without claiming that the write failed", async () => {
  const f = fixture();
  f.refreshFails();
  f.change();
  const pending = assert.rejects(f.controller.beforeConnect(), /read failed/);
  f.saved.resolve(f.update(true));
  await pending;
  assert.equal(f.box.checked, true);
  assert.match(f.result.textContent, /^已保存.*状态刷新失败/);
  await f.controller.wait();
});
test("an unknown write stays locked and blocks connecting until an authoritative read", async () => {
  const f = fixture();
  f.refreshFails();
  f.change();
  f.saved.reject(Error("transport interrupted"));
  await f.controller.wait();
  assert.equal(f.box.disabled, true);
  await assert.rejects(f.controller.beforeConnect(), /transport interrupted/);
  f.update(true);
  f.render();
  assert.equal(f.box.checked, true);
  assert.equal(f.box.disabled, false);
  await f.controller.beforeConnect();
});
test("raw configuration and initialization keep the global control disabled", () => {
  const f = fixture();
  const snapshot = {
    core: { initialized: false },
    settings: {
      connectionRevision: 0,
      profile: { mode: "generated", connection: { ipv4Compatibility: false } },
    },
  };
  f.controller.render(snapshot);
  assert.equal(f.box.disabled, true);
  snapshot.core.initialized = true;
  snapshot.settings.profile.mode = "externalConfig";
  f.controller.render(snapshot);
  assert.equal(f.box.disabled, true);
});

test("successful saves have no persistent notice and newer confirmed settings beat a late receipt", async () => {
  const f = fixture();
  f.change();
  const older = f.update(true);
  f.update(false);
  f.render();
  f.saved.resolve(older);
  await f.controller.wait();
  assert.equal(f.box.checked, false);
  assert.equal(f.result.textContent, "");
});

test("a recovered authoritative read clears a refresh error without saving twice", async () => {
  const f = fixture();
  f.refreshFails();
  f.change();
  f.saved.resolve(f.update(true));
  await f.controller.wait();
  assert.equal(f.box.disabled, true);
  assert.match(f.result.textContent, /刷新失败/);
  f.render();
  assert.equal(f.box.disabled, false);
  assert.equal(f.result.textContent, "");
});
