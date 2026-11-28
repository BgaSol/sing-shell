import { test } from "node:test";
import assert from "node:assert/strict";
import { confirmedLogSession, LogReader } from "../src/log-model.ts";
const log = (sequence) => ({
  sequence,
  receivedAt: 0,
  source: "stderr",
  parts: [{ text: `log ${sequence}`, color: "cyan" }],
});
const page = (
  streamId,
  items,
  more = false,
  until = items.at(-1)?.sequence ?? 0,
) => ({
  streamId,
  page: {
    items,
    more,
    until,
    next: items.at(-1)?.sequence ?? until,
    gap: false,
  },
});
const settle = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};
test("loading fixes its end, appends incrementally, and does not chase new output", async () => {
  const requests = [],
    commits = [];
  const reader = new LogReader(
    async (cursor, until) => {
      requests.push({ cursor, until });
      if (!cursor) return page("worker-1", [log(1), log(2)], true, 3);
      if (cursor.sequence === 2) return page("worker-1", [log(3)], false, 3);
      return page("worker-1", [log(4)]);
    },
    (state) => {
      if (!state.loading) commits.push([...state.items]);
    },
  );
  reader.setActive(true);
  await settle();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].until, 3);
  assert.deepEqual(
    reader.state.items.map((l) => l.sequence),
    [1, 2, 3],
  );
  reader.refresh();
  await settle();
  assert.deepEqual(
    reader.state.items.map((l) => l.sequence),
    [1, 2, 3, 4],
  );
  assert.equal(commits.length, 2);
});
test("pause freezes reads and discards a late response; resume starts a new window", async () => {
  const late = deferred(),
    requests = [];
  const reader = new LogReader(
    (cursor, until) => {
      requests.push({ cursor, until });
      return requests.length === 1
        ? late.promise
        : Promise.resolve(page("local", [log(8)]));
    },
    () => {},
  );
  reader.setActive(true);
  reader.pause();
  reader.refresh();
  assert.equal(requests.length, 1);
  late.resolve(page("local", [log(1)]));
  await settle();
  assert.equal(reader.state.items.length, 0);
  reader.resume();
  await settle();
  assert.equal(requests[1].cursor, null);
  assert.deepEqual(
    reader.state.items.map((l) => l.sequence),
    [8],
  );
});
test("hiding and switching ownership cannot submit old data or clear a newer request", async () => {
  const first = deferred(),
    second = deferred();
  let calls = 0;
  const reader = new LogReader(
    () => (++calls === 1 ? first.promise : second.promise),
    () => {},
  );
  reader.setActive(true);
  reader.setActive(false);
  reader.setActive(true);
  reader.reset();
  assert.equal(calls, 1);
  first.resolve(page("old", [log(2)]));
  await settle();
  assert.equal(calls, 2);
  assert.equal(reader.state.items.length, 0);
  reader.refresh();
  assert.equal(calls, 2);
  reader.pause();
  second.resolve(page("new", [log(1)]));
  await settle();
  assert.equal(reader.state.items.length, 0);
  assert.equal(calls, 2);
});
test("a source reset replaces records even when its sequence starts over", async () => {
  let calls = 0;
  const reader = new LogReader(
    async () =>
      ++calls === 1 ? page("worker-1", [log(100)]) : page("worker-2", [log(1)]),
    () => {},
  );
  reader.setActive(true);
  await settle();
  reader.refresh();
  await settle();
  assert.deepEqual(
    reader.state.items.map((l) => l.sequence),
    [1],
  );
  assert.equal(reader.state.streamId, "worker-2");
});
test("invalid nonadvancing pages fail without losing readable content", async () => {
  let calls = 0;
  const reader = new LogReader(
    async () =>
      ++calls === 1 ? page("local", [log(1)]) : page("local", [], true, 1),
    () => {},
  );
  reader.setActive(true);
  await settle();
  reader.refresh();
  await settle();
  assert.equal(reader.state.error, true);
  assert.deepEqual(
    reader.state.items.map((l) => l.sequence),
    [1],
  );
});
test("error recovery and explicit pause do not create a polling queue", async () => {
  let calls = 0;
  const reader = new LogReader(
    async () => {
      calls++;
      if (calls === 1) throw Error("offline");
      return page("local", [log(3)]);
    },
    () => {},
  );
  reader.setActive(true);
  await settle();
  assert.equal(reader.state.error, true);
  reader.pause();
  for (let i = 0; i < 5; i++) reader.refresh();
  assert.equal(calls, 1);
  reader.resume();
  await settle();
  assert.equal(reader.state.error, false);
  assert.equal(calls, 2);
});
test("only confirmed sessions reset reading, including raw-config processes", () => {
  const snapshot = {
    settings: { profile: { mode: "generated" } },
    core: { phase: "running", sessionId: "tun-1" },
    runtime: { pid: 123 },
  };
  assert.equal(confirmedLogSession(snapshot), "tun-1");
  snapshot.core.phase = "starting";
  assert.equal(confirmedLogSession(snapshot), null);
  snapshot.settings.profile.mode = "externalConfig";
  snapshot.core.sessionId = null;
  snapshot.core.phase = "running";
  assert.equal(confirmedLogSession(snapshot), "raw-123");
  snapshot.runtime.pid = 456;
  assert.equal(confirmedLogSession(snapshot), "raw-456");
  snapshot.runtime.pid = null;
  assert.equal(confirmedLogSession(snapshot), null);
  snapshot.core.phase = "failed";
  assert.equal(confirmedLogSession(snapshot), null);
});
