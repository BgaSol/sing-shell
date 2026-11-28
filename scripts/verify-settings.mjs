import assert from "node:assert/strict";

// Refused schemas stay byte-for-byte; recognized upgrades have a closed transformation.
export function verifyPreservedSettings(before, after) {
  const expected = JSON.parse(before);
  if (![5, 6].includes(expected.schemaVersion)) {
    assert.deepEqual(after, before);
    return { connectionDefaultsAdded: false };
  }
  const actual = JSON.parse(after);
  if (expected.schemaVersion === 5 && actual.schemaVersion === 6) {
    expected.schemaVersion = 6;
    expected.profile.subscriptions = [];
    for (const node of [
      ...(expected.profile.nodes ?? []),
      ...(expected.startup.lastConnection
        ? [expected.startup.lastConnection.node]
        : []),
    ]) {
      assert.equal(typeof node.source, "string");
      assert.equal(node.origin, undefined);
      delete node.source;
      node.origin = { kind: "manual" };
    }
  }
  const added =
    expected.connectionRevision === undefined ||
    expected.profile.connection === undefined;
  expected.connectionRevision ??= 0;
  expected.profile.connection ??= { ipv4Compatibility: false };
  if (expected.startup.lastConnection)
    expected.startup.lastConnection.options ??= { ipv4Compatibility: false };
  for (const routing of [
    expected.profile.routing,
    expected.startup.lastConnection?.routing,
  ])
    for (const policy of routing?.policies ?? []) policy.bypassTun ??= false;
  assert.deepEqual(
    actual,
    expected,
    "existing settings must be unchanged apart from documented defaults and source migration",
  );
  return { connectionDefaultsAdded: added };
}
