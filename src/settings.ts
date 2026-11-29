import { getVersion } from "@tauri-apps/api/app";
import { core, type Snapshot } from "./api";
import { element } from "./dom";
import type { Modal } from "./modal";
import { createUpdates } from "./updates";
import { createStartupSettings } from "./startup-settings";
import { createConfigCompatibility } from "./config-compatibility";

export function createSettings(
  modal: Modal,
  refresh: () => Promise<void>,
  error: (e: unknown) => void,
) {
  const updates = createUpdates(modal, refresh);
  const startup = createStartupSettings(refresh);
  const compatibility = createConfigCompatibility(modal, refresh);
  void getVersion().then(updates.setVersion).catch(error);
  element("quit-app").onclick = () => void core.exit().catch(error);
  return {
    enter: startup.refresh,
    render(s: Snapshot) {
      updates.runtime(s);
      startup.render(s);
      compatibility.render(s);
      element<HTMLButtonElement>("quit-app").disabled = s.closing;
    },
    refreshUpdates: async () => {
      try {
        updates.render(await core.updates());
      } catch (e) {
        element("update-error").textContent = String(e);
        element("update-error").hidden = false;
      }
    },
    wait: async () => {
      await Promise.all([startup.wait(), updates.wait(), compatibility.wait()]);
    },
  };
}
