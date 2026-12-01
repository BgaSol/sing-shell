import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { corePresentation } from '../src/core-model.ts';
const source = stripTypeScriptTypes(readFileSync(new URL('../src/core-status.ts', import.meta.url), 'utf8'))
  .replace(/import \{[^}]*\} from "\.\/api";/, 'const core = new Proxy({}, {get: (_, key) => (...args) => globalThis.coreStatusTest[key](...args)});')
  .replace('import { element } from "./dom";', 'const element = id => globalThis.coreStatusTest.elements[id];')
  .replace('import { corePresentation } from "./core-model";', 'const corePresentation = s => globalThis.coreStatusTest.present(s);');
const { createCoreStatus } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
function fixture() {
  const snapshot = {
    settings: { coreRevision: 1, coreSource: { mode: 'managed' }, managed: { active: { version: '1.14.4' }, trial: 'awaitingStart' }, profile: { mode: 'generated' }, updatePreferences: { automaticCore: true } },
    core: { initialized: true, usable: true, canRetry: true, canImport: true, maintaining: false, adoptionWait: 'firstStart', maintenance: { phase: 'ready', preparedVersion: '1.14.5', error: null } },
    runtime: { pid: null },
  };
  const elements = new Proxy({}, { get: (all, id) => all[id] ??= { textContent: '', hidden: false, removeAttribute() {} } });
  const api = { elements, present: corePresentation, maintain: async () => {}, cancelCore: async () => {} };
  globalThis.coreStatusTest = api;
  let refresh = async () => controller.render(snapshot);
  const controller = createCoreStatus('core', () => refresh());
  controller.render(snapshot);
  return { snapshot, elements, api, controller, setRefresh: f => { refresh = f; } };
}

test('use-new-version responds immediately, blocks duplicates and shows the actual committed version', async () => {
  const f = fixture();
  let finish, calls = 0;
  f.api.maintain = async action => {
    assert.equal(action, 'update');
    calls++;
    await new Promise(resolve => { finish = resolve; });
    f.snapshot.settings.managed.active.version = '1.14.5';
    f.snapshot.settings.coreRevision++;
    Object.assign(f.snapshot.core.maintenance, { phase: 'idle', preparedVersion: null });
    f.snapshot.core.adoptionWait = null;
  };
  f.elements['core-retry'].onclick();
  f.elements['core-retry'].onclick();
  assert.equal(calls, 1);
  assert.equal(f.elements['core-retry'].disabled, true);
  assert.match(f.elements['core-state'].textContent, /正在处理/);
  finish();
  await f.controller.wait();
  assert.match(f.elements['core-version'].textContent, /1.14.5/);
  assert.equal(f.elements['core-retry'].hidden, true);
});

test('command and refresh errors survive polling and clear after a concrete successful selection', async () => {
  const f = fixture();
  f.api.maintain = async () => { throw Error('task conflict'); };
  f.setRefresh(async () => { throw Error('read failed'); });
  f.elements['core-retry'].onclick();
  await f.controller.wait();
  f.controller.render(f.snapshot);
  assert.match(f.elements['core-error'].textContent, /task conflict/);
  assert.match(f.elements['core-error'].textContent, /read failed/);
  assert.equal(f.elements['core-error'].hidden, false);
  f.snapshot.settings.coreRevision++;
  f.controller.render(f.snapshot);
  assert.equal(f.elements['core-error'].hidden, true);
});

test('a task receipt is not success; backend maintenance and waiting reasons remain visible', async () => {
  const f = fixture();
  f.api.maintain = async () => { f.snapshot.core.maintaining = true; return { operationId: 2 }; };
  f.elements['core-retry'].onclick();
  await f.controller.wait();
  assert.equal(f.elements['core-retry'].disabled, true);
  assert.match(f.elements['core-state'].textContent, /正在校验/);
  f.snapshot.core.maintaining = false;
  f.snapshot.core.adoptionWait = 'cleanup';
  f.controller.render(f.snapshot);
  assert.match(f.elements['core-state'].textContent, /等待清理完成/);
  assert.equal(f.elements['core-retry'].hidden, true);
});
