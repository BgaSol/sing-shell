import { core, type Snapshot } from "./api";
import { element } from "./dom";
import { corePresentation } from "./core-model";
export function createCoreStatus(prefix: string, refresh: () => Promise<void>) {
  const version = element(`${prefix}-version`),
    state = element(`${prefix}-state`),
    error = element(`${prefix}-error`),
    progress = element<HTMLProgressElement>(`${prefix}-progress`),
    retry = element<HTMLButtonElement>(`${prefix}-retry`),
    cancel = element<HTMLButtonElement>(`${prefix}-cancel`),
    managed = element<HTMLButtonElement>(`${prefix}-managed`);
  let snapshot: Snapshot | null = null,
    task: Promise<void> | null = null,
    issue: string | null = null,
    issueRevision: number | null = null;
  function showError(e: unknown) {
    issue = String(e);
    issueRevision = snapshot?.settings.coreRevision ?? null;
    if (snapshot) render(snapshot);
  }
  function run(action: () => Promise<unknown>) {
    if (task || !snapshot) return;
    issue = null;
    task = (async () => {
      try {
        await action();
      } catch (e) {
        showError(e);
      }
      try {
        await refresh();
      } catch (e) {
        showError(`${issue ? issue + "；" : ""}状态刷新失败：${e}`);
      }
    })().finally(() => {
      task = null;
      if (snapshot) render(snapshot);
    });
    render(snapshot);
  }
  retry.onclick = () => {
    if (snapshot && corePresentation(snapshot).retry)
      run(() => core.maintain(corePresentation(snapshot!).action));
  };
  cancel.onclick = () => void core.cancelCore().then(refresh).catch(showError);
  managed.onclick = () => {
    if (snapshot?.core.canImport) run(core.managed);
  };
  function render(s: Snapshot) {
    snapshot = s;
    if (issue && issueRevision !== s.settings.coreRevision) issue = null;
    const p = corePresentation(s),
      m = s.core.maintenance;
    version.textContent = p.version;
    state.textContent = task ? "正在处理核心更新…" : p.state;
    error.textContent = issue ?? p.error ?? "";
    error.hidden = !error.textContent;
    progress.hidden =
      !p.managed || (!task && !p.busy) || m.phase === "checking";
    if (m.totalBytes && m.phase === "downloading") {
      progress.max = m.totalBytes;
      progress.value = m.downloadedBytes;
    } else progress.removeAttribute("value");
    retry.hidden = !p.showAction && !task;
    retry.disabled = !!task || !p.retry;
    retry.textContent = p.retryLabel;
    cancel.hidden = !p.cancel;
    managed.hidden = p.managed;
    managed.disabled = !!task || !s.core.canImport;
  }
  return {
    render,
    wait: async () => {
      if (task) await task;
    },
  };
}
