import { getCurrentWindow } from "@tauri-apps/api/window";
import { element, setIcon } from "./dom";

function applyPlatformClass() {
  if ("__SING_SHELL_FIXTURE__" in window)
    return document.documentElement.classList.contains("macos");
  const mac = /Mac/.test(navigator.platform);
  document.documentElement.classList.toggle("macos", mac);
  return mac;
}

export async function initializeWindow(error: (e: unknown) => void) {
  const mac = applyPlatformClass();
  if (!("__TAURI_INTERNALS__" in window) || "__SING_SHELL_FIXTURE__" in window)
    return;
  const win = getCurrentWindow();
  element("window-close").onclick = () => void win.close().catch(error);
  element("window-minimize").onclick = () => void win.minimize().catch(error);
  element("window-maximize").onclick = () =>
    void win.toggleMaximize().catch(error);
  if (!mac) {
    let revision = 0;
    const update = async () => {
      const requested = ++revision;
      const maximized = await win.isMaximized();
      if (requested !== revision) return;
      const label = maximized ? "还原窗口" : "最大化";
      const button = element<HTMLButtonElement>("window-maximize");
      button.setAttribute("aria-label", label);
      button.title = label;
      const svg = button.querySelector<SVGSVGElement>("svg[data-icon]");
      const name = maximized ? "restore" : "maximize";
      if (svg && svg.dataset.icon !== name) setIcon(svg, name);
    };
    await win.onResized(() => void update().catch(error));
    await update();
  }
}
