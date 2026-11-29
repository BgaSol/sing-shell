import { Menu } from "@tauri-apps/api/menu";
import { LogicalPosition } from "@tauri-apps/api/dpi";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";

function nodeElement(target: EventTarget | null): Element | null {
  return target instanceof Element
    ? target
    : target instanceof Node
      ? target.parentElement
      : null;
}

function available(node: Element | null): node is HTMLElement {
  return (
    !!node?.isConnected &&
    !node.closest("[hidden],[inert],:disabled") &&
    node.getClientRects().length > 0 &&
    getComputedStyle(node).visibility !== "hidden"
  );
}

function textInput(node: Element | null) {
  return (
    node?.closest(
      'textarea,input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="file"]):not([type="range"]):not([type="color"]):not([type="hidden"]),[contenteditable="true"],[contenteditable="plaintext-only"]',
    ) ?? null
  );
}

function region(node: Element | null) {
  const owner = node?.closest<HTMLElement>("[data-copyable]") ?? null;
  return available(owner) ? owner : null;
}

function selectedRegion() {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed) return null;
  const owner = region(nodeElement(selection.anchorNode));
  return owner && region(nodeElement(selection.focusNode)) === owner
    ? { owner, text: selection.toString() }
    : null;
}

export function initializeInteractions(error: (reason: unknown) => void) {
  const mac = /Mac/.test(navigator.platform);
  let generation = 0;
  let menu: Menu | null = null;
  let snapshot: { token: number; text: string } | null = null;
  let work = Promise.resolve();
  let release = Promise.resolve();

  function clear() {
    generation++;
    snapshot = null;
    const previous = menu;
    menu = null;
    if (previous) release = release.then(() => previous.close()).catch(error);
  }

  function copySnapshot(token: number) {
    if (
      !snapshot ||
      token !== generation ||
      snapshot.token !== token ||
      document.hidden
    )
      return;
    const text = snapshot.text;
    clear();
    void writeText(text).catch(error);
  }

  document.addEventListener("contextmenu", (event) => {
    clear();
    const target = nodeElement(event.target);
    const input = textInput(target);
    if (available(input)) return;
    event.preventDefault();
    const owner = region(target);
    if (!owner) return;
    const selected = selectedRegion();
    const text = selected?.owner === owner ? selected.text : owner.innerText;
    if (!text.trim()) return;
    const token = generation;
    snapshot = { token, text };
    const rect = owner.getBoundingClientRect();
    const keyboard = event.clientX === 0 && event.clientY === 0;
    const position = new LogicalPosition(
      keyboard ? rect.left : event.clientX,
      keyboard ? rect.bottom : event.clientY,
    );
    // Serialize creation, not the user's choice: popup can resolve before dismissal.
    work = work
      .then(async () => {
        await release;
        if (token !== generation) return;
        const next = await Menu.new({
          id: "public-text-menu",
          items: [
            {
              id: "copy-public-text",
              text: "复制",
              action: () => copySnapshot(token),
            },
          ],
        });
        if (token !== generation) {
          await next.close();
          return;
        }
        menu = next;
        try {
          await next.popup(position);
        } catch (reason) {
          if (token === generation) clear();
          throw reason;
        }
      })
      .catch((reason) => {
        if (token === generation) clear();
        error(reason);
      });
  });

  document.addEventListener("copy", (event) => {
    if (available(textInput(document.activeElement))) return;
    event.preventDefault();
    const selected = selectedRegion();
    if (selected) event.clipboardData?.setData("text/plain", selected.text);
  });
  document.addEventListener("keydown", (event) => {
    const primary = mac
      ? event.metaKey && !event.ctrlKey
      : event.ctrlKey && !event.metaKey;
    if (
      !primary ||
      event.altKey ||
      event.shiftKey ||
      event.isComposing ||
      event.defaultPrevented ||
      event.key.toLowerCase() !== "a"
    )
      return;
    const target = nodeElement(event.target);
    if (available(textInput(target))) return;
    event.preventDefault();
    const owner = region(target) ?? selectedRegion()?.owner;
    if (!owner) return;
    const range = document.createRange();
    range.selectNodeContents(owner);
    const selection = document.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  });
  document.addEventListener(
    "wheel",
    (event) => {
      if (event.ctrlKey) event.preventDefault();
    },
    { passive: false },
  );
  for (const name of ["gesturestart", "gesturechange"]) {
    document.addEventListener(name, (event) => event.preventDefault(), {
      passive: false,
    });
  }
  for (const name of ["dragover", "drop"] as const) {
    document.addEventListener(name, (event) => {
      if (
        event.dataTransfer?.types.includes("Files") ||
        !textInput(nodeElement(event.target))
      )
        event.preventDefault();
    });
  }
  document.addEventListener("dragstart", (event) => {
    const target = nodeElement(event.target);
    if (!textInput(target) && !region(target)) event.preventDefault();
  });
  document.addEventListener("click", clear, true);
  document.addEventListener("close", clear, true);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) clear();
  });
  window.addEventListener("pagehide", clear);
  return { clear };
}
