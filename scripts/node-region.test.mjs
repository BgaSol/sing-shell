import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { region, data } from "./node-test-modules.mjs";
const { describeNode, matchesRegion } = await import(region);
const { regions } = await import(data);

test("name evidence identifies one region and leaves the original name untouched", () => {
  for (const [name, code] of [
    ["🇯🇵 日本 JP-01", "JP"], ["SG-02", "SG"], ["JP01", "JP"],
    ["[US] 01", "US"], ["UK-01", "GB"], ["USA 02", "US"],
    ["japan 01", "JP"], ["Hong Kong 02", "HK"], ["香港专线", "HK"],
    ["Virgin Islands (U.S.) 01", "VI"], ["United States 01", "US"],
    ["赤道几内亚", "GQ"], ["Russia 01", "RU"], ["中国香港特别行政区", "HK"],
    ["日本 · JP-01.example.com", "JP"],
  ]) {
    const original = name;
    assert.equal(describeNode(name).region?.code, code, name);
    assert.equal(name, original);
  }
  assert.deepEqual(describeNode("🇯🇵"), {region: regions.find(r=>r.code==="JP"), displayName:"日本"});
  assert.equal(describeNode("🇯🇵 日本 🇯🇵 01").displayName, "日本  01");
});

test("ambiguous names and addresses never become geographic evidence", () => {
  for (const name of ["工作节点", "Tokyo 01", "us-node", "Business", "Focus", "RUSSIA_US", "🇺🇸 日本", "HK-JP", "香港 → 日本", "🇦🇦", "🇪🇺", "🇺🇳", "🏁", "vless · JP-01.example.com", "vless · JP", "Japan.example.com", "https://US.example.com", "US01abc", "xJP01", "%4A%50", "JP@example.com"]) {
    assert.equal(describeNode(name).region, null, name);
    assert.equal(describeNode(name).displayName, name, name);
  }
});

test("all fixed country names and valid flags are covered without alias collisions", () => {
  const aliases = new Map();
  assert.equal(regions.length, 249);
  for (const item of regions) {
    assert.equal(describeNode(item.nameZh).region?.code, item.code, item.nameZh);
    assert.equal(describeNode(item.nameEn).region?.code, item.code, item.nameEn);
    const flag=Array.from(item.code,letter=>String.fromCodePoint(letter.charCodeAt(0)-65+0x1f1e6)).join("");
    assert.equal(describeNode(flag).region?.code, item.code);
    for(const alias of [item.code,item.nameZh,item.nameEn,...item.aliases]){
      const key=alias.toLowerCase();
      assert.ok(!aliases.has(key)||aliases.get(key)===item.code, `conflicting alias ${alias}`);
      aliases.set(key,item.code);
    }
  }
});

test("region search supports localized names and whole country codes", () => {
  const japan = describeNode("🇯🇵 01").region;
  for(const query of ["日本","japan","jp"]) assert.equal(matchesRegion(japan,query),true);
  assert.equal(matchesRegion(describeNode("瑞士").region,"c"),false);
  assert.equal(matchesRegion(japan,"地区未知"),false);
  assert.equal(matchesRegion(null,"地区未知"),true);
  assert.equal(matchesRegion(null,"jp"),false);
  assert.equal(matchesRegion(describeNode("英国").region,"uk"),true);
});

test("local flag assets match the pinned source and contain no executable or remote content", () => {
  const root=new URL("../assets/flags/",import.meta.url);
  const hashes=JSON.parse(readFileSync(new URL("hashes.json",root),"utf8"));
  assert.equal(Object.keys(hashes).length,regions.length);
  assert.equal(readdirSync(root).filter(name=>name.endsWith(".svg")).length,250);
  for(const item of regions){
    const code=item.code.toLowerCase();
    assert.match(code,/^[a-z]{2}$/);
    const svg=readFileSync(new URL(`${code}.svg`,root),"utf8");
    assert.equal(createHash("sha256").update(svg).digest("hex"),hashes[code],code);
    assert.doesNotMatch(svg,/<script|\bon\w+\s*=|(?:href|src)\s*=\s*["'](?:https?:|\/\/|data:)/i);
  }
  assert.match(readFileSync(new URL("LICENSE",root),"utf8"),/MIT/);
  assert.match(readFileSync(new URL("SOURCE.md",root),"utf8"),/4612960fd030e9e37648ec0f0cd19a663e27831e/);
});
