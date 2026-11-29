import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
const source = stripTypeScriptTypes(
  readFileSync(
    new URL("../src/config-compatibility.ts", import.meta.url),
    "utf8",
  ),
)
  .replace(
    /import \{[^}]*\} from "\.\/api";/,
    "const core = new Proxy({}, {get: (_, key) => (...args) => globalThis.compatibilityTest[key](...args)});",
  )
  .replace(
    'import { element } from "./dom";',
    "const element = id => globalThis.compatibilityTest.elements[id];",
  );
const { createConfigCompatibility } = await import(
  `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
);
function fixture(raw = false) {
  const elements = new Proxy(
    {},
    {
      get: (all, id) =>
        (all[id] ??= { hidden: false, open: false, textContent: "" }),
    },
  );
  const snapshot = {
    settings: {
      nodesRevision: 3,
      profile: { mode: raw ? "externalConfig" : "generated" },
      coreSource: { mode: "managed" },
    },
    core: { canImport: true },
    runtime: { pid: null },
  };
  const api = { elements, choose: async () => false, useTun: async () => {} };
  globalThis.compatibilityTest = api;
  const modal = { decision: async () => "save" };
  const controller = createConfigCompatibility(modal, async () =>
    controller.render(snapshot),
  );
  controller.render(snapshot);
  return { elements, snapshot, api, modal, controller };
}
test("a file operation stays owned until its actual completion and duplicate clicks are ignored", async () => {
  const f = fixture();
  let finish,
    calls = 0;
  f.api.choose = () => {
    calls++;
    return new Promise((resolve) => (finish = resolve));
  };
  f.elements["choose-config"].onclick();
  f.elements["choose-config"].onclick();
  let done = false;
  const pending = f.controller.wait().then(() => (done = true));
  await Promise.resolve();
  assert.equal(done, false);
  assert.equal(calls, 1);
  assert.equal(f.elements["choose-config"].disabled, true);
  finish(false);
  await pending;
  assert.equal(f.elements["choose-config"].disabled, false);
  assert.equal(f.elements["compatibility-result"].textContent, "");
});
test("a failed import is displayed locally and releases ownership for a retry", async () => {
  const f = fixture();
  f.api.choose = async () => {
    throw Error("invalid config");
  };
  f.elements["choose-config"].onclick();
  await f.controller.wait();
  assert.match(
    f.elements["compatibility-result"].textContent,
    /invalid config/,
  );
  assert.equal(f.elements["choose-config"].disabled, false);
});
test("polling preserves a collapsed compatibility section after its initial raw-state reveal", () => {
  const f = fixture(true);
  assert.equal(f.elements["config-compatibility"].open, true);
  f.elements["config-compatibility"].open = false;
  f.controller.render(f.snapshot);
  assert.equal(f.elements["config-compatibility"].open, false);
});
test("cancelled return does not submit; confirmed return uses the revision captured before confirmation", async () => {
  const f = fixture(true);
  f.snapshot.runtime.pid = 123;
  let calls = [];
  f.api.useTun = async (revision) => calls.push(revision);
  f.modal.decision = async () => "cancel";
  f.elements["return-tun"].onclick();
  await f.controller.wait();
  assert.deepEqual(calls, []);
  f.modal.decision = async () => {
    f.snapshot.settings.nodesRevision++;
    return "save";
  };
  f.elements["return-tun"].onclick();
  await f.controller.wait();
  assert.deepEqual(calls, [3]);
});
