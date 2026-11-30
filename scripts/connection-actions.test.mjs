import { test } from "node:test";
import assert from "node:assert/strict";
import { ConnectionActions } from "../src/connection-actions.ts";

function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
function fixture() {
  const save = deferred(),
    sent = [];
  let refreshError = false;
  const actions = new ConnectionActions(
    () => save.promise,
    async (request) => {
      sent.push(request);
    },
    async () => {
      if (refreshError) throw Error("read failed");
    },
    () => {},
  );
  return {
    actions,
    save,
    sent,
    failRead: () => {
      refreshError = true;
    },
  };
}
test("topbar and node requests share one owner and wait for the accepted save", async () => {
  const f = fixture();
  const pending = f.actions.connect({ action: "reconnect" });
  await f.actions.connect({ action: "connect", nodeId: "B" });
  assert.equal(f.actions.waiting, true);
  assert.deepEqual(f.sent, []);
  f.save.resolve();
  await pending;
  assert.deepEqual(f.sent, [{ action: "reconnect" }]);
  assert.equal(f.actions.pending, false);
});
test("a failed save aborts the waiting connection without retrying it", async () => {
  const f = fixture();
  const pending = f.actions.connect({ action: "start" });
  f.save.reject(Error("save failed"));
  await pending;
  assert.deepEqual(f.sent, []);
  assert.match(f.actions.issue, /save failed/);
});
test("stop invalidates a connection that has not yet been sent", async () => {
  const f = fixture();
  const pending = f.actions.connect({ action: "start" });
  await f.actions.stop();
  f.save.resolve();
  await pending;
  assert.deepEqual(f.sent, [{ action: "stop" }]);
  assert.equal(f.actions.pending, false);
});
test("an accepted request with a failed read stays owned until authoritative recovery", async () => {
  const f = fixture();
  f.failRead();
  f.save.resolve();
  await f.actions.connect({ action: "reconnect" });
  assert.equal(f.actions.pending, true);
  await f.actions.connect({ action: "reconnect" });
  assert.equal(f.sent.length, 1);
  assert.match(f.actions.issue, /已接纳/);
  f.actions.observe({});
  assert.equal(f.actions.pending, false);
  assert.equal(f.actions.issue, null);
});

test("repeated stop clicks share one request and release the local action after confirmation", async () => {
  const reply = deferred(), sent = [];
  const actions = new ConnectionActions(async () => {}, async (request) => {
    sent.push(request);
    await reply.promise;
  }, async () => {}, () => {});
  const stop = actions.stop();
  await actions.stop();
  assert.deepEqual(sent, [{ action: "stop" }]);
  reply.resolve();
  await stop;
  assert.equal(actions.pending, false);
  assert.equal(actions.action, null);
});
