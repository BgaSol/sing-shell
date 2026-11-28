import { test } from "node:test";
import assert from "node:assert/strict";
import { orderBefore, RoutingEdits } from "../src/routing-model.ts";
const routing = (name) => ({ defaultExit: "proxy", policies: [{ id: name }] });
const result = (name, revision) => ({
  routing: routing(name),
  routingRevision: revision,
  removed: null,
});
const change = { kind: "reorder", id: "a", beforeId: null };
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};

test("position moves preserve every other relative order in both directions", () => {
  const ids = ["a", "b", "c", "d"];
  assert.deepEqual(orderBefore(ids, "a", null), ["b", "c", "d", "a"]);
  assert.deepEqual(orderBefore(ids, "d", "a"), ["d", "a", "b", "c"]);
  assert.deepEqual(orderBefore(ids, "b", "d"), ["a", "c", "b", "d"]);
  assert.deepEqual(orderBefore(ids, "b", "c"), ids);
  assert.deepEqual(orderBefore(["a"], "a", null), ["a"]);
  assert.deepEqual(ids, ["a", "b", "c", "d"]);
  for (const [id, before] of [
    ["a", "a"],
    ["missing", null],
    ["a", "missing"],
  ])
    assert.throws(() => orderBefore(ids, id, before));
});
test("a successful write survives a failed refresh and does not get retried", async () => {
  let writes = 0;
  const edits = new RoutingEdits(
    async () => {
      writes++;
      return result("saved", 2);
    },
    async () => {
      throw Error("read failed");
    },
  );
  edits.observe(routing("old"), 1);
  await edits.save(change);
  assert.equal(writes, 1);
  assert.equal(edits.routing.policies[0].id, "saved");
  assert.equal(edits.revision, 2);
  assert.equal(edits.refreshFailed, true);
  assert.equal(edits.blocked, false);
});
test("only one write is admitted and a newer observed revision wins over a late receipt", async () => {
  const save = deferred();
  let reads = 0;
  const edits = new RoutingEdits(
    () => save.promise,
    async () => {
      reads++;
    },
  );
  edits.observe(routing("old"), 1);
  const pending = edits.save(change);
  await assert.rejects(edits.save(change));
  edits.observe(routing("newer"), 3);
  save.resolve(result("saved", 2));
  await pending;
  assert.equal(edits.routing.policies[0].id, "newer");
  assert.equal(edits.revision, 3);
  assert.equal(reads, 1);
  edits.observe(routing("reset"), 0);
  assert.equal(edits.revision, 0);
});
test("an unknown write result blocks further writes until a snapshot reconciles it", async () => {
  const edits = new RoutingEdits(
    async () => {
      throw Error("response lost");
    },
    async () => {
      throw Error("read failed");
    },
  );
  edits.observe(routing("old"), 1);
  await assert.rejects(edits.save(change), /response lost/);
  assert.equal(edits.blocked, true);
  assert.equal(edits.routing.policies[0].id, "old");
  await assert.rejects(edits.save(change), /确认/);
  edits.observe(routing("persisted"), 2);
  assert.equal(edits.blocked, false);
});
test("a rejected save refreshes the authoritative state and never replays the stale edit", async () => {
  let calls = 0;
  let edits;
  edits = new RoutingEdits(
    async () => {
      calls++;
      throw { message: "conflict", field: null };
    },
    async () => {
      edits.observe(routing("external"), 4);
    },
  );
  edits.observe(routing("old"), 1);
  await assert.rejects(edits.save(change), (e) => e.message === "conflict");
  assert.equal(calls, 1);
  assert.equal(edits.blocked, false);
  assert.equal(edits.revision, 4);
});
