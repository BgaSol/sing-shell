import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ActivityReader,
  activityNotice,
  groupConnections,
} from "../src/activity-model.ts";

const settle = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};
const connection = (sequence, exit = "proxy", active = true) => ({
  sequence,
  id: "reused-id",
  target: `host-${sequence}:443`,
  exit,
  active,
});
const page = (sessionId = "one", items = [], next = null, state = "ready") => ({
  summary: {
    sessionId,
    state,
    observed: 123,
    active: 87,
    upload: 0,
    download: 0,
    uploadRate: null,
    downloadRate: 0,
    sampledAt: 1000,
    error: null,
  },
  items,
  next,
  truncated: false,
});

test("one in-flight read coalesces refreshes and submits only the newest query", async () => {
  const first = deferred(),
    second = deferred(),
    requests = [],
    commits = [];
  const reader = new ActivityReader(
    (query) => {
      requests.push(query);
      return requests.length === 1 ? first.promise : second.promise;
    },
    (state) => {
      if (state.page) commits.push(state.page);
    },
  );
  reader.setSession("one");
  reader.setActive(true);
  reader.refresh();
  reader.filter("ended", " github ");
  reader.refresh();
  reader.refresh();
  assert.equal(requests.length, 1);
  first.resolve(page("one", [connection(9)]));
  await settle();
  assert.equal(commits.length, 0);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], {
    sessionId: "one",
    after: null,
    state: "ended",
    search: "github",
    limit: 100,
  });
  second.resolve(page("one", [connection(8, "direct", false)]));
  await settle();
  assert.equal(reader.state.page.items[0].sequence, 8);
  assert.equal(reader.state.loading, false);
  assert.equal(requests.length, 2);
});

for (const result of ["resolve", "reject"]) {
  test(`hiding or leaving the connection view discards late ${result}`, async () => {
    const late = deferred();
    let requests = 0;
    const reader = new ActivityReader(
      () => {
        requests++;
        return late.promise;
      },
      () => {},
    );
    reader.setActive(true);
    reader.setActive(false);
    reader.refresh();
    if (result === "resolve") late.resolve(page());
    else late.reject(Error("late error"));
    await settle();
    assert.equal(reader.state.page, null);
    assert.equal(reader.state.error, null);
    assert.equal(reader.state.loading, false);
    assert.equal(requests, 1);
    reader.setActive(true);
    await settle();
    assert.equal(requests, 2);
  });
}

test("a hidden-then-visible or replaced session queues a fresh read without releasing old ownership", async () => {
  const old = deferred(),
    current = deferred(),
    queries = [];
  const reader = new ActivityReader(
    (query) => {
      queries.push(query);
      return queries.length === 1 ? old.promise : current.promise;
    },
    () => {},
  );
  reader.setSession("one");
  reader.setActive(true);
  reader.setActive(false);
  reader.setActive(true);
  reader.setSession("two");
  assert.equal(queries.length, 1);
  old.resolve(page("one"));
  await settle();
  assert.equal(queries[1].sessionId, "two");
  current.resolve(page("two", [connection(1)]));
  await settle();
  assert.equal(reader.state.query.sessionId, "two");
  assert.equal(reader.state.page.summary.sessionId, "two");
});

test("global pagination follows next, filters reset it, session replacement keeps only filter intent", async () => {
  const queries = [];
  const reader = new ActivityReader(
    async (query) => {
      queries.push(query);
      return page(
        query.sessionId,
        [connection(query.after ?? 101)],
        query.after === null ? 101 : 5,
      );
    },
    () => {},
  );
  reader.setSession("one");
  reader.setActive(true);
  await settle();
  reader.older();
  await settle();
  assert.equal(queries.at(-1).after, 101);
  reader.refresh();
  await settle();
  assert.equal(queries.at(-1).after, 101);
  reader.latest();
  await settle();
  assert.equal(queries.at(-1).after, null);
  reader.older();
  await settle();
  reader.filter("active", "work");
  reader.refresh();
  await settle();
  assert.equal(queries.at(-1).after, null);
  reader.older();
  await settle();
  reader.setSession("two");
  assert.equal(reader.state.page, null);
  assert.equal(reader.state.query.after, null);
  assert.equal(reader.state.query.search, "work");
  assert.equal(reader.state.query.state, "active");
  await settle();
  assert.equal(reader.state.page.summary.sessionId, "two");
});

test("refresh failure keeps the last page, a new query clears it, and recovery clears errors", async () => {
  let fail = false;
  const reader = new ActivityReader(
    async () => {
      if (fail) throw Error("failed");
      return page();
    },
    () => {},
  );
  reader.setActive(true);
  await settle();
  const previous = reader.state.page;
  fail = true;
  reader.refresh();
  await settle();
  assert.equal(reader.state.page, previous);
  assert.match(activityNotice(reader.state, "connected"), /已保留上次数据/);
  reader.filter("ended", "new");
  assert.equal(reader.state.page, null);
  assert.equal(reader.state.error, null);
  fail = false;
  reader.refresh();
  await settle();
  assert.equal(activityNotice(reader.state, "connected"), "");
});

test("unbound reads adopt a session, mismatches cannot contaminate an established session", async () => {
  let id = "one";
  const reader = new ActivityReader(
    async () => page(id),
    () => {},
  );
  reader.setActive(true);
  await settle();
  assert.equal(reader.state.query.sessionId, "one");
  const previous = reader.state.page;
  id = "two";
  reader.refresh();
  await settle();
  assert.equal(reader.state.page, previous);
  assert.equal(reader.state.query.sessionId, "one");
  assert.match(reader.state.error, /会话已改变/);
});

test("page grouping preserves every record, reused core IDs and ordering without rewriting global totals", () => {
  const p = page("one", [
    connection(5),
    connection(4, null),
    connection(3, "direct"),
    connection(2),
  ]);
  const groups = groupConnections(p.items);
  assert.deepEqual(
    groups.proxy.map((c) => c.sequence),
    [5, 2],
  );
  assert.deepEqual(
    groups.direct.map((c) => c.sequence),
    [3],
  );
  assert.deepEqual(
    groups.unknown.map((c) => c.sequence),
    [4],
  );
  assert.equal(Object.values(groups).flat().length, p.items.length);
  assert.equal(p.summary.active, 87);
  assert.equal(p.summary.observed, 123);
});

test("unavailable, initial sampling, stale and overflow remain distinct from zero and pagination", () => {
  const state = { query: {}, page: page(), loading: false, error: null };
  assert.equal(activityNotice(state, "connected"), "");
  assert.equal(state.page.summary.downloadRate, 0);
  state.page.next = 3;
  assert.equal(activityNotice(state, "connected"), "");
  state.page.summary.state = "unavailable";
  assert.match(activityNotice(state, "external"), /原始配置/);
  assert.match(activityNotice(state, "disconnected"), /尚未连接/);
  assert.match(activityNotice(state, "connected"), /当前核心/);
  state.page.summary.state = "stale";
  assert.match(activityNotice(state, "connected"), /采样未更新/);
  state.page.summary.sampledAt = null;
  assert.match(activityNotice(state, "connected"), /等待活动采样/);
  state.page.truncated = true;
  assert.match(activityNotice(state, "connected"), /超过上限/);
});
