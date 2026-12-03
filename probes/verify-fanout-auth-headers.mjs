/**
 * 渠道中心 401 收口纪律（review 后）：
 *   · 仅渠道 `/status` 与 `/checkin`（+ WorkBuddy login CLI）可 `auth: "anonymous"`；
 *   · hub 管理路由与 probe 保持 Host 默认 required；
 *   · 扇出不转发 Cookie/Authorization。
 *
 * 纯源码探针。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

function ok(label, fn) {
  try {
    fn();
    console.log(`  ✓ ${label}`);
  } catch (error) {
    console.error(`  ✗ ${label}`);
    throw error;
  }
}

function read(rel) {
  return readFileSync(join(here, rel), "utf8");
}

console.log("verify-fanout-auth-headers");

const panel = read("../lib/panel.js");
const workbuddy = read("../lib/providers/workbuddy/index.js");
const trae = read("../lib/providers/trae/index.js");
const qoder = read("../lib/providers/qoder/index.js");

ok("扇出不再转发 Cookie/Authorization", () => {
  assert.doesNotMatch(panel, /fanoutAuthHeadersOf/);
  assert.doesNotMatch(panel, /Cookie:/);
  assert.match(panel, /不转发 Cookie\/Authorization|不转发 Cookie \/ Authorization|不转发 Cookie/);
});

ok("hub webServer.register 不声明 anonymous（保持 required）", () => {
  const block = panel.slice(panel.indexOf("for (const [route, handler] of routes)"), panel.indexOf("/** 请求体读取"));
  assert.match(block, /webServer\.register\(\{ kind: spec\.kind, path: spec\.path, handler \}/);
  assert.doesNotMatch(block, /auth:\s*"anonymous"/);
});

ok("WorkBuddy：status/checkin/login anonymous；probe 不 anonymous", () => {
  assert.match(workbuddy, /registerWorkBuddyStatusRoute[\s\S]*?auth:\s*"anonymous"/);
  assert.match(workbuddy, /registerWorkBuddyCheckinRoute[\s\S]*?auth:\s*"anonymous"/);
  assert.match(workbuddy, /registerWorkBuddyLoginRoutes[\s\S]*?auth:\s*"anonymous"[\s\S]*?auth:\s*"anonymous"/);
  const probeBlock = workbuddy.slice(
    workbuddy.indexOf("function registerWorkBuddyProbeRoute"),
    workbuddy.indexOf("function workBuddyCheckinHandler"),
  );
  assert.doesNotMatch(probeBlock, /auth:\s*"anonymous"/);
});

ok("Trae：status/checkin anonymous", () => {
  assert.match(trae, /auth:\s*"anonymous"/);
  assert.equal([...trae.matchAll(/auth:\s*"anonymous"/g)].length, 1); // 一处 register 循环盖两条路由
});

ok("Qoder：status/checkin anonymous；probe 无 auth 字段（默认 required）", () => {
  assert.match(qoder, /QODER_STATUS_ROUTE[\s\S]*?"anonymous"/);
  assert.match(qoder, /QODER_CHECKIN_ROUTE[\s\S]*?"anonymous"/);
  assert.match(qoder, /QODER_PROBE_ROUTE[\s\S]*?undefined/);
});

ok("fetchRoute 只有 Accept + Origin", () => {
  assert.match(panel, /headers:\s*\{\s*Accept:\s*"application\/json",\s*Origin:\s*base\s*\}/);
});

console.log("all ok");
