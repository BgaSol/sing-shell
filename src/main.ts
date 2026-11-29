import "./style.css";
import { listen } from "@tauri-apps/api/event";
import { core, type Snapshot } from "./api";
import { ConfigurationReader } from "./app-state";
import { element, mountIcons } from "./dom";
import { Modal } from "./modal";
import { createShell } from "./shell";
import { createNodes } from "./nodes";
import { createRouting } from "./routing";
import { createActivity } from "./activity";
import { createConnectionSettings } from "./connection-settings";
import { createSettings } from "./settings";
import { createDesktop } from "./desktop";
import { initializeWindow } from "./window";
import { initializeInteractions } from "./interaction";
mountIcons();
const modal = new Modal();
let page = "nodes",
  ready = false,
  tick = 0,
  lastDirty = false;
const reader = new ConfigurationReader(core.snapshot, render);
const changed = () => reader.refresh();
const beforeNetwork = async () => {
  await Promise.all([routing.wait(), connection.beforeConnect()]);
};
const shell = createShell(
  changed,
  beforeNetwork,
  (target) => void navigate(target),
);
const interactions = initializeInteractions(shell.error);
const nodes = createNodes(modal, changed, shell.error, beforeNetwork);
const routing = createRouting(modal, changed, shell.error);
const activity = createActivity(interactions.clear);
const connection = createConnectionSettings(changed);
const settings = createSettings(modal, changed, shell.error);
const desktop = createDesktop(navigate, async () => {
  await Promise.all([routing.wait(), connection.wait(), settings.wait()]);
  return modal.mayLeave(true);
});
function render(s: Snapshot) {
  shell.render(s);
  nodes.render(s);
  routing.render(s);
  activity.render(s);
  settings.render(s);
  connection.render(s);
}
async function navigate(target: string) {
  if (
    !["nodes", "routing", "activity", "settings"].includes(target) ||
    target === page
  )
    return;
  if (!(await modal.mayLeave())) return;
  interactions.clear();
  routing.cancelInteraction();
  page = target;
  for (const name of ["nodes", "routing", "activity", "settings"]) {
    element(`${name}-panel`).hidden = name !== target;
    element(`nav-${name}`).setAttribute(
      "aria-current",
      name === target ? "page" : "false",
    );
  }
  activity.setVisible(target === "activity");
  if (target === "settings") void settings.enter().catch(shell.error);
  if (target === "routing") await routing.refreshSources();
}
for (const id of ["nodes", "routing", "activity", "settings"])
  element(`nav-${id}`).onclick = () => void navigate(id).catch(shell.error);
void initializeWindow(shell.error).catch(shell.error);
void listen<string>("shutdown-error", (e) => shell.error(e.payload));
void listen(
  "desktop-changed",
  () => void desktop.refresh(reader.value?.closing),
);
async function refresh() {
  const session = async () => {
    if (!reader.value) await changed();
    else if (!reader.updateSession(await core.session())) await changed();
    if (!ready) {
      await desktop.ready();
      ready = true;
    }
  };
  const results = await Promise.allSettled([
    session(),
    desktop.refresh(reader.value?.closing),
  ]);
  for (const result of results)
    if (result.status === "rejected") shell.error(result.reason);
  const dirty = modal.pending;
  if (dirty !== lastDirty) {
    lastDirty = dirty;
    await core.dirty(dirty).catch(shell.error);
  }
  if (++tick % 3 === 0) {
    await settings.refreshUpdates();
    if (page === "routing") await routing.refreshSources();
    if (page === "nodes" || modal.open)
      await nodes.refresh().catch(shell.error);
  }
  if (page === "activity") await activity.refresh();
  window.setTimeout(
    () => void refresh().catch(shell.error),
    document.hidden ? 2000 : 1000,
  );
}
void routing.refreshSources();
void refresh().catch(shell.error);
