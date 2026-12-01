import { test } from 'node:test';
import assert from 'node:assert/strict';
import { corePresentation } from '../src/core-model.ts';
import { ready } from '../src/update-model.ts';
const snapshot = {
  settings: { coreRevision: 1, profile: { mode: 'generated' }, coreSource: { mode: 'managed' }, managed: { active: { version: '1.14.4' }, trial: null }, updatePreferences: { automaticCore: true } },
  core: { initialized: true, usable: true, canRetry: true, maintaining: false, adoptionWait: null, notice: null, maintenance: { phase: 'idle', error: null, downloadedBytes: 1024, totalBytes: 2048, preparedVersion: null, candidate: null } },
  runtime: { pid: null, version: null },
};
const coreSnapshot = () => structuredClone(snapshot);

test('preparation preserves the actual running version and does not count as application restart', () => {
  const s = coreSnapshot();
  Object.assign(s.runtime, { pid: 1, version: '1.14.4' });
  s.core.maintenance.phase = 'downloading';
  const p = corePresentation(s);
  assert.match(p.version, /正在运行 1.14.4/);
  assert.equal(p.busy, true);
  assert.deepEqual(ready({ items: { engine: { phase: 'ready' }, app: { phase: 'idle' } } }), []);
});

test('a candidate is not installed and first-start protection offers an explicit use-new-version action', () => {
  const s = coreSnapshot();
  Object.assign(s.core.maintenance, { phase: 'ready', preparedVersion: '1.14.5' });
  s.settings.managed.trial = 'awaitingStart';
  s.core.adoptionWait = 'firstStart';
  const p = corePresentation(s);
  assert.match(p.version, /1.14.4/);
  assert.doesNotMatch(p.version, /1.14.5/);
  assert.match(p.state, /当前版本尚未成功启动，可直接使用新版/);
  assert.equal(p.retryLabel, '使用新版');
  assert.equal(p.action, 'update');
  assert.equal(p.showAction, true);
  assert.equal(p.retry, true);
  s.settings.managed.active = null;
  assert.match(corePresentation(s).version, /尚未安装/);
});

test('running, cleanup, and busy reasons hide immediate adoption while preserving readable next steps', () => {
  const s = coreSnapshot();
  Object.assign(s.core.maintenance, { phase: 'ready', preparedVersion: '1.14.5' });
  for (const [reason, text] of [['running', /断开后更新/], ['cleanup', /等待清理完成/], ['busy', /等待当前操作完成/]]) {
    s.core.adoptionWait = reason;
    const p = corePresentation(s);
    assert.match(p.state, text);
    assert.equal(p.showAction, false);
    assert.equal(p.retry, false);
  }
  s.core.adoptionWait = 'running';
  s.settings.updatePreferences.automaticCore = false;
  assert.match(corePresentation(s).state, /断开后可手动使用/);
  s.settings.updatePreferences.automaticCore = true;
  s.settings.managed.trial = 'awaitingStart';
  assert.match(corePresentation(s).state, /断开后可手动使用/);
});

test('paused or disabled preparation can be used explicitly and failures have stage-appropriate retry', () => {
  const s = coreSnapshot();
  Object.assign(s.core.maintenance, { phase: 'paused', preparedVersion: '1.14.5' });
  for (const reason of ['paused', 'automaticDisabled']) {
    s.core.adoptionWait = reason;
    assert.equal(corePresentation(s).retryLabel, '使用新版');
    assert.equal(corePresentation(s).retry, true);
  }
  Object.assign(s.core.maintenance, { phase: 'error', error: 'write failed', failureKind: 'local' });
  assert.equal(corePresentation(s).retryLabel, '重试');
  assert.equal(corePresentation(s).action, 'retry');
  s.core.maintenance.failureKind = 'compatibility';
  assert.equal(corePresentation(s).retryLabel, '重新校验');
  s.core.maintaining = true;
  assert.equal(corePresentation(s).busy, true);
  assert.equal(corePresentation(s).retry, false);
});

test('warnings remain visible without a redundant update for the current version', () => {
  const s = coreSnapshot();
  s.core.maintenance.warning = 'cleanup failed';
  assert.equal(corePresentation(s).error, 'cleanup failed');
  s.settings.coreSource = { mode: 'external', path: 'C:/user/sing-box.exe' };
  assert.equal(corePresentation(s).managed, false);
  assert.match(corePresentation(s).state, /手动管理/);
  assert.equal(corePresentation(s).showAction, false);
});
