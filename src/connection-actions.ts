import type { Snapshot } from "./contracts";

export type ConnectionRequest =
  | { action: "start" | "reconnect" }
  | { action: "connect"; nodeId: string };

// This owns only the window's requests; the native session owns the network.
export class ConnectionActions {
  pending = false;
  waiting = false;
  action: ConnectionRequest["action"] | "stop" | null = null;
  issue: string | null = null;
  private generation = 0;
  private sending = false;
  private uncertain = false;
  private beforeConnect: () => Promise<void>;
  private send: (
    request: ConnectionRequest | { action: "stop" },
  ) => Promise<unknown>;
  private refresh: () => Promise<void>;
  private redraw: () => void;
  constructor(
    beforeConnect: () => Promise<void>,
    send: (request: ConnectionRequest | { action: "stop" }) => Promise<unknown>,
    refresh: () => Promise<void>,
    redraw: () => void,
  ) {
    this.beforeConnect = beforeConnect;
    this.send = send;
    this.refresh = refresh;
    this.redraw = redraw;
  }
  observe(_snapshot: Snapshot) {
    if (this.uncertain && !this.sending) {
      this.uncertain = false;
      this.pending = false;
      this.action = null;
      this.issue = null;
    }
  }
  async connect(request: ConnectionRequest) {
    if (this.pending) return;
    const generation = ++this.generation;
    this.pending = this.waiting = true;
    this.action = request.action;
    this.issue = null;
    this.redraw();
    try {
      await this.beforeConnect();
      if (generation !== this.generation) return;
      this.waiting = false;
      this.sending = true;
      await this.send(request);
      if (generation !== this.generation) return;
      await this.refreshAfterRequest(generation);
    } catch (e) {
      if (generation === this.generation) this.issue = String(e);
    } finally {
      if (generation === this.generation) {
        this.sending = this.waiting = false;
        this.pending = this.uncertain;
        if (!this.pending) this.action = null;
        this.redraw();
      }
    }
  }
  async stop() {
    if (this.pending && this.action === "stop") return;
    this.action = "stop";
    const generation = ++this.generation;
    this.pending = this.sending = true;
    this.waiting = false;
    this.issue = null;
    this.redraw();
    try {
      await this.send({ action: "stop" });
      if (generation !== this.generation) return;
      await this.refreshAfterRequest(generation);
    } catch (e) {
      if (generation === this.generation) this.issue = String(e);
    } finally {
      if (generation === this.generation) {
        this.sending = false;
        this.pending = this.uncertain;
        if (!this.pending) this.action = null;
        this.redraw();
      }
    }
  }
  private async refreshAfterRequest(generation: number) {
    try {
      await this.refresh();
      if (generation === this.generation) this.uncertain = false;
    } catch (e) {
      if (generation === this.generation) this.uncertain = true;
      throw new Error(`操作已接纳，状态读取失败：${e}`);
    }
  }
}
