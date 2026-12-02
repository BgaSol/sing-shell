import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

const moduleUrl = (source) =>
  `data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(source)).toString("base64")}`;
const domUrl = moduleUrl(
  readFileSync(new URL("../src/dom.ts", import.meta.url), "utf8"),
);
const { Modal } = await import(
  moduleUrl(
    readFileSync(new URL("../src/modal.ts", import.meta.url), "utf8").replace(
      '"./dom"',
      JSON.stringify(domUrl),
    ),
  )
);

// Only the DOM operations needed for editor ownership and focus are simulated.
class Element {
  childNodes = [];
  isConnected = true;
  visible = true;
  open = false;
  disabled = false;
  attributes = new Map();
  onkeydown = null;
  parent = null;
  append(...children) {
    for (const child of children) {
      if (child.parent)
        child.parent.childNodes = child.parent.childNodes.filter(
          (c) => c !== child,
        );
      child.parent = this;
      this.childNodes.push(child);
    }
  }
  replaceChildren(...children) {
    for (const child of this.childNodes) child.parent = null;
    this.childNodes = [];
    this.append(...children);
  }
  focus() {
    document.activeElement = this;
  }
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
  }
  getClientRects() {
    return this.visible ? [{}] : [];
  }
  setAttribute(name, value) {
    this.attributes.set(name, value);
  }
  querySelectorAll(selector) {
    return this.childNodes.flatMap((child) => [
      ...(selector === "button" && child.tagName === "BUTTON" ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }
}
function setup() {
  const elements = new Map();
  const header = new Element(),
    nav = new Element(),
    trigger = new Element();
  globalThis.document = {
    activeElement: trigger,
    createElement: (tag) => Object.assign(new Element(), { tagName: tag.toUpperCase() }),
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new Element());
      return elements.get(id);
    },
    querySelector: (selector) => (selector.startsWith("main") ? header : nav),
  };
  return { modal: new Modal(), trigger, header, elements };
}
test("unsaved decisions suspend editor shortcuts and restore them when continuing", async () => {
  const { modal } = setup();
  modal.show("Editor", { dirty: () => true });
  const field = new Element();
  modal.content.append(field);
  field.focus();
  let shortcuts = 0;
  const keydown = () => shortcuts++;
  modal.content.onkeydown = keydown;
  const leaving = modal.mayLeave(true);
  assert.equal(modal.content.onkeydown, null);
  modal.content.onkeydown?.({ key: "Enter", ctrlKey: true });
  assert.equal(shortcuts, 0);
  const confirm = modal.content.childNodes[1];
  const actions = confirm.childNodes[2];
  actions.childNodes[1].onclick(); // Continue editing.
  assert.equal(await leaving, false);
  assert.equal(modal.content.onkeydown, keydown);
  assert.deepEqual(modal.content.childNodes, [field]);
  assert.equal(document.activeElement, field);
});

test("ordinary dismissal discards drafts through X, Escape, cancel and navigation", async () => {
  for (const dirty of [true, false]) {
    for (const action of ["close", "escape", "cancel", "navigation"]) {
      const { modal, elements, trigger } = setup();
      let cleanups = 0;
      modal.show("Editor", { dirty: () => dirty, cleanup: () => cleanups++ });
      const token = modal.token;
      modal.content.append(new Element());
      if (action === "close") elements.get("modal-close").onclick();
      else if (action === "escape") {
        let prevented = false;
        modal.dialog.oncancel({ preventDefault: () => (prevented = true) });
        assert.equal(prevented, true);
      } else assert.equal(await modal.mayLeave(), true);
      assert.equal(modal.open, false, `${action}, dirty=${dirty}`);
      assert.equal(modal.valid(token), false);
      assert.equal(cleanups, 1);
      assert.equal(document.activeElement, trigger);
      modal.close();
      assert.equal(cleanups, 1, "closing again must not repeat cleanup");
    }
  }
});

test("exit confirmation can be cancelled through X, Escape and ordinary navigation", async () => {
  for (const action of ["close", "escape", "navigation"]) {
    const { modal, elements } = setup();
    modal.show("Editor", { dirty: () => true });
    const field = new Element();
    field.value = "unsaved";
    modal.content.append(field);
    field.focus();
    const shortcut = () => {};
    modal.content.onkeydown = shortcut;
    const leaving = modal.mayLeave(true);
    const repeated = modal.mayLeave(true);
    assert.equal(modal.content.childNodes.length, 2);
    if (action === "close") elements.get("modal-close").onclick();
    else if (action === "escape") modal.dialog.oncancel({ preventDefault() {} });
    else assert.equal(await modal.mayLeave(), false);
    assert.deepEqual(modal.content.childNodes, [field]);
    assert.equal(await leaving, false);
    assert.equal(await repeated, false);
    assert.equal(modal.open, true);
    assert.equal(field.value, "unsaved");
    assert.equal(modal.content.onkeydown, shortcut);
    assert.equal(modal.actions.hidden, false);
    assert.equal(document.activeElement, field);
  }
});

test("exit discards only after the explicit confirmation", async () => {
  const { modal } = setup();
  let cleanups = 0;
  modal.show("Editor", { dirty: () => true, cleanup: () => cleanups++ });
  const leaving = modal.mayLeave(true);
  const repeated = modal.mayLeave(true);
  const actions = modal.content.childNodes[1].childNodes[2];
  actions.childNodes[0].onclick();
  assert.equal(await leaving, true);
  assert.equal(await repeated, true);
  assert.equal(modal.open, false);
  assert.equal(cleanups, 1);
});

test("forced close settles the pending exit and leaves no state in the next editor", async () => {
  const { modal } = setup();
  modal.show("Old editor", { dirty: () => true });
  let result;
  const leaving = modal.mayLeave(true).then((value) => (result = value));
  modal.close();
  await new Promise(setImmediate);
  assert.equal(result, false);
  await leaving;
  modal.show("New editor", { dirty: () => true });
  assert.equal(await modal.mayLeave(), true);
  assert.equal(modal.open, false);
});

test("dismissal waits for work and preserves failed work and its error", async () => {
  for (const succeeds of [true, false]) {
    const { modal, elements } = setup();
    modal.show("Editor", { dirty: () => true });
    const disabled = new Element();
    disabled.tagName = "BUTTON";
    disabled.disabled = true;
    modal.actions.append(disabled);
    let finish, fail;
    const task = new Promise((resolve, reject) => { finish = resolve; fail = reject; });
    const work = modal.run(() => task);
    const leaving = modal.mayLeave();
    assert.equal(elements.get("modal-close").disabled, true);
    assert.equal(modal.content.inert, true);
    assert.equal(modal.open, true);
    if (succeeds) finish();
    else fail(Error("save failed"));
    assert.equal(await work, succeeds);
    assert.equal(await leaving, succeeds);
    assert.equal(modal.open, !succeeds);
    assert.equal(elements.get("modal-close").disabled, false);
    assert.equal(disabled.disabled, true);
    assert.equal(modal.content.inert, false);
    if (!succeeds) {
      assert.equal(elements.get("modal-error").textContent, "save failed");
      elements.get("modal-close").onclick();
      assert.equal(modal.open, false);
    }
  }
});

test("a dismissal waiting for old work cannot close the next editor", async () => {
  const { modal } = setup();
  modal.show("Old editor", { dirty: () => true });
  let finish;
  const work = modal.run(() => new Promise((resolve) => (finish = resolve)));
  const next = work.then(() => {
    modal.close();
    modal.show("New editor", { dirty: () => true });
  });
  const leaving = modal.mayLeave();
  await Promise.resolve();
  finish();
  await next;
  assert.equal(await leaving, false);
  assert.equal(modal.open, true);
  assert.equal(modal.content.childNodes.length, 0);
});

test("exit save settles success, validation failure and unexpected submission errors", async () => {
  for (const outcome of ["success", "invalid", "reject", "throw"]) {
    const { modal, elements } = setup();
    modal.show("Editor", { dirty: () => true });
    modal.onSubmit(() => {
      if (outcome === "throw") throw Error("submission failed");
      if (outcome === "reject") return Promise.reject(Error("submission failed"));
      if (outcome === "success") modal.close();
      return Promise.resolve(outcome === "success");
    });
    const leaving = modal.mayLeave(true);
    const actions = modal.content.childNodes[1].childNodes[2];
    assert.equal(actions.childNodes.length, 3);
    actions.childNodes[0].onclick();
    assert.equal(await leaving, outcome === "success");
    assert.equal(modal.open, outcome !== "success");
    if (["reject", "throw"].includes(outcome))
      assert.equal(elements.get("modal-error").textContent, "submission failed");
  }
});

test("standalone decisions treat X and Escape as cancellation", async () => {
  for (const action of ["close", "escape"]) {
    const { modal, elements } = setup();
    const decision = modal.decision("Change mode", "Confirm change?");
    if (action === "close") elements.get("modal-close").onclick();
    else modal.dialog.oncancel({ preventDefault() {} });
    assert.equal(await decision, "cancel");
    assert.equal(modal.open, false);
  }
});
test("closing returns focus to a visible action when the original row was removed or hidden", () => {
  for (const state of ["removed", "hidden", "visible"]) {
    const { modal, trigger, header } = setup();
    modal.show("Editor");
    trigger.isConnected = state !== "removed";
    trigger.visible = state !== "hidden";
    modal.close();
    assert.equal(
      document.activeElement,
      state === "visible" ? trigger : header,
    );
  }
});
