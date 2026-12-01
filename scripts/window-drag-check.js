// Evaluated only by isolated native smoke, against the packaged Tauri handler and DOM.
(() => {
  const internals = window.__TAURI_INTERNALS__;
  const fetch = window.fetch;
  const bridge = window.chrome?.webview ?? window.webkit?.messageHandlers?.ipc;
  const postMessage = bridge?.postMessage;
  const node = document.getElementById("connection-node");
  const feedback = document.getElementById("connection-settings-result");
  const savedNode = [...node.childNodes];
  const savedFeedback = [...feedback.childNodes];
  const commands = [];
  let dispatches = 0, hits = 0;
  const assert = (condition, message) => {
    if (!condition) throw Error(message);
  };
  function dispatch(target, expected, options = {}, release = false) {
    assert(target, "missing event target");
    commands.length = 0;
    const init = { bubbles: true, cancelable: true, button: 0, detail: 1,
      clientX: 20, clientY: 20, ...options };
    const event = new MouseEvent("mousedown", init);
    target.dispatchEvent(event);
    if (release) target.dispatchEvent(new MouseEvent("mouseup", init));
    assert(commands.join(",") === expected,
      `${target.tagName}.${target.className}: ${commands.join(",")} != ${expected}`);
    if (!expected) assert(!event.defaultPrevented, "non-drag content lost mouse selection");
    dispatches++;
  }
  function hit(selector, expected, padding = false) {
    const element = document.querySelector(selector);
    assert(element, `missing ${selector}`);
    const rect = element.getBoundingClientRect();
    assert(rect.width > 0 && rect.height > 0, `invisible ${selector}`);
    const target = document.elementFromPoint(
      padding ? rect.left + 2 : rect.left + rect.width / 2,
      rect.top + rect.height / 2,
    );
    assert(target && element.contains(target), `covered ${selector}`);
    dispatch(target, expected);
    hits++;
  }
  try {
    // Tauri's invoke is read-only. Capture both transports during synchronous dispatch.
    window.fetch = (url) => {
      const command = decodeURIComponent(new URL(url).pathname.slice(1));
      assert(command.startsWith("plugin:window|"), `unexpected request ${command}`);
      commands.push(command);
      return Promise.resolve(new Response("null", {
        headers: { "Tauri-Response": "ok", "Content-Type": "application/json" },
      }));
    };
    assert(bridge && postMessage, "missing native IPC transport");
    const capture = (data) => {
      const message = typeof data === "string" ? JSON.parse(data) : data;
      assert(message.cmd.startsWith("plugin:window|"), "unexpected native message");
      commands.push(message.cmd);
      internals.runCallback(message.callback, null);
    };
    bridge.postMessage = capture;
    assert(bridge.postMessage === capture, "native IPC transport cannot be intercepted");
    const label = document.createElement("span");
    label.className = "node-label";
    const mark = document.createElement("span");
    mark.className = "node-region-mark";
    const flag = document.createElement("img");
    flag.width = 24;
    flag.height = 18;
    flag.src = "/flags/hk.svg";
    mark.append(flag);
    const text = document.createElement("span");
    text.className = "node-label-text";
    text.textContent = "香港 HK · 很长的动态节点名称 ".repeat(8);
    label.append(mark, text);
    node.replaceChildren(label);
    const error = document.createElement("span");
    error.textContent = "可选择复制的保存错误";
    feedback.replaceChildren(error);
    const drag = "plugin:window|start_dragging";
    for (const selector of [".app-brand img", ".app-brand strong",
      "#connection-node", "#connection-node img"])
      hit(selector, drag);
    for (const selector of ["#status", "#connection-summary"]) {
      if (innerWidth > 760) hit(selector, drag);
      else assert(getComputedStyle(document.querySelector(selector)).display === "none",
        `compact titlebar did not hide ${selector}`);
    }
    hit(".connection-bar", drag, true);
    dispatch(text, drag);
    for (const selector of [".topbar-operations", ".topbar-feedback"])
      hit(selector, "");
    for (const target of document.querySelectorAll(
      ".topbar-operations, .topbar-operations *, .window-controls, .window-controls *",
    )) dispatch(target, "");
    dispatch(error, "");
    hit("#nav-nodes", "");
    hit("#nodes-panel h1", "");
    dispatch(document.getElementById("workspace-modal"), "");
    assert(document.documentElement.scrollWidth <= innerWidth, "long node overflowed the window");
    dispatch(label, "", { button: 2 }, true);
    dispatch(label, "plugin:window|internal_toggle_maximize", { detail: 2 }, true);
    if (document.documentElement.classList.contains("macos")) {
      commands.length = 0;
      label.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 2, clientX: 20, clientY: 20 }));
      label.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, detail: 2, clientX: 25, clientY: 20 }));
      assert(commands.length === 0, "moved macOS double click maximized");
    }
    return { passed: true, width: innerWidth, hits, dispatches };
  } catch (error) {
    return { passed: false, width: innerWidth, error: String(error) };
  } finally {
    window.fetch = fetch;
    if (bridge && bridge.postMessage !== postMessage) bridge.postMessage = postMessage;
    node.replaceChildren(...savedNode);
    feedback.replaceChildren(...savedFeedback);
  }
})()
