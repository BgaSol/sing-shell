import { test } from "node:test";
import assert from "node:assert/strict";
import {
  sourceName,
  inSource,
  visibleNodes,
  changeMessage,
} from "../src/node-model.ts";
const manual = {
  id: "m",
  name: "自用",
  origin: { kind: "manual" },
  server: "home.test",
  protocol: "vless",
  tags: ["工作"],
};
const subscribed = {
  ...manual,
  id: "s",
  origin: { kind: "subscription", id: "coast" },
  name: "香港",
  tags: [],
};
const profile = {
  nodes: [manual, subscribed],
  subscriptions: [{ id: "coast", name: "海岸订阅" }],
};
test("source filtering preserves independent copies and searches only current source public text", () => {
  assert.equal(sourceName(manual, profile), "手动添加");
  assert.equal(sourceName(subscribed, profile), "海岸订阅");
  assert.equal(inSource(subscribed, "manual"), false);
  assert.equal(inSource(subscribed, "coast"), true);
  assert.deepEqual(visibleNodes(profile, "manual", "工作"), [manual]);
  assert.deepEqual(visibleNodes(profile, "coast", "工作"), []);
  assert.deepEqual(visibleNodes(profile, "all", "home.test"), [
    subscribed,
    manual,
  ]);
  assert.deepEqual(visibleNodes(profile, "coast", "VLESS"), [subscribed]);
  assert.equal(
    sourceName(subscribed, { ...profile, subscriptions: [] }),
    "已移除订阅",
  );
});
test("update message distinguishes no change and lists only actual changes", () => {
  assert.equal(
    changeMessage({ added: 0, updated: 0, removed: 0 }),
    "节点已是最新",
  );
  assert.equal(
    changeMessage({ added: 2, updated: 0, removed: 1 }),
    "新增 2 个，移除 1 个",
  );
});
