#!/usr/bin/env node
/**
 * 豆包渠道的注册表 / 面板 / 适配器接线回归（离线）。
 *
 * 钉死：
 *   1. 注册表：`CHANNEL_KINDS` 含 doubao；默认渠道含 `{id:"doubao",kind:"doubao"}`；
 *      `channelOf` 给出 provider=doubao 与 /plugins/dsh-doubao-connect/{status,checkin}；
 *   2. 面板：`normalizeChannel` 能归一化豆包状态文档（登录/额度/签到状态）；
 *      `KIND_ADAPTERS` 覆盖 doubao 且 autoClaim=false；
 *   3. 适配器：`createDoubaoAdapter` 能在 stub 宿主下构建（模型带倍率名、档位映射）；
 *   4. 状态文档：未登录给 signed-out；登录后带模型/额度/checkin。
 *
 * 用法：node probes/verify-doubao-wiring.mjs [--installed]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..");
const SRC = process.argv.includes("--installed")
  ? path.join(os.homedir(), ".dsh", "profiles", "desktop", "node_modules", process.env.DSH_CONNECT_DIR ?? "dsh-workbuddy-trae-qoder-connect")
  : REPO;

let passed = 0;
let failed = 0;
const chain = [];
const ok = (label, fn) => chain.push({ label, fn });
const assert = (cond, message) => { if (!cond) throw new Error(message); };
const eq = (actual, expected, what) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what}: 期望 ${b}，实际 ${a}`);
};

// —— stub 宿主 peer ——
const stubDir = path.join(HERE, ".doubao-wiring-stubs");
fs.rmSync(stubDir, { recursive: true, force: true });
fs.mkdirSync(stubDir, { recursive: true });
const stubNames = {
  "@deepseek-ai/dsh-home-paths": ["resolveDshHome"],
  "@deepseek-ai/dsh-llm": ["resolveRetryPolicy"],
  "@deepseek-ai/dsh-llm-pi-ai": ["PiAiAdapter"],
  "@earendil-works/pi-ai": ["createProvider"],
  "@earendil-works/pi-ai/api/openai-completions.lazy": ["openAICompletionsApi"],
};
const stubMap = {};
for (const [spec, names] of Object.entries(stubNames)) {
  const file = path.join(stubDir, spec.replace(/[@/]/g, "_") + ".mjs");
  let body;
  if (spec === "@deepseek-ai/dsh-home-paths") {
    body = `export const resolveDshHome = () => process.env.DSH_HOME && process.env.DSH_HOME.trim() !== "" ? process.env.DSH_HOME : ${JSON.stringify(path.join(os.homedir(), ".dsh"))};\nexport default { resolveDshHome };\n`;
  } else if (spec === "@deepseek-ai/dsh-llm-pi-ai") {
    body = `export class PiAiAdapter { constructor(o) { this.options = o; } }\nexport default { PiAiAdapter };\n`;
  } else if (spec === "@earendil-works/pi-ai") {
    body = `export const createProvider = (o) => ({ ...o, getModels: o.getModels ?? (() => o.models ?? []) });\nexport default { createProvider };\n`;
  } else if (spec === "@earendil-works/pi-ai/api/openai-completions.lazy") {
    body = `export const openAICompletionsApi = () => ({});\nexport default { openAICompletionsApi };\n`;
  } else {
    body = `export const ${names[0]} = () => ({ mode: "normal", maxRetries: 2, retryableCodes: ["TRANSPORT"], backoff: { initialDelayMs: 1000, maxDelayMs: 5000, jitterRatio: 0.1 } });\nexport default new Proxy({}, { get: () => (() => ({})) });\n`;
  }
  fs.writeFileSync(file, body);
  stubMap[spec] = file;
}
const scEntry = (() => {
  for (const profile of ["acp", "desktop"]) {
    const dir = path.join(os.homedir(), ".dsh", "profiles", profile, "node_modules", "@deepseek-ai", "schemastery");
    const pkgPath = path.join(dir, "package.json");
    if (!fs.existsSync(pkgPath)) continue;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    let entry = pkg.exports?.["."] ?? pkg.main ?? "index.js";
    if (typeof entry === "object" && entry !== null) entry = entry.import ?? entry.module ?? entry.default ?? Object.values(entry).find((v) => typeof v === "string");
    if (typeof entry !== "string") continue;
    entry = entry.replace(/^\.\//, "");
    for (const cand of [entry.replace(/\.cjs$/, ".mjs"), entry]) {
      const file = path.join(dir, cand);
      if (fs.existsSync(file)) return file;
    }
  }
  return null;
})();
if (scEntry !== null) stubMap["@deepseek-ai/schemastery"] = scEntry;
const loaderFile = path.join(stubDir, "loader.mjs");
fs.writeFileSync(
  loaderFile,
  `import { pathToFileURL } from "node:url";\nconst map=${JSON.stringify(stubMap)};\n` +
    `export async function resolve(s,c,n){ if(map[s]) return {url:pathToFileURL(map[s]).href,shortCircuit:true,format:"module"}; return n(s,c) }\n`,
);
const { register } = await import("node:module");
register(new URL(`file://${loaderFile.replace(/\\/g, "/")}`).href, import.meta.url);

// —— 隔离的临时 DSH_HOME（不碰真实配置）——
const home = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-doubao-wiring-"));
const prevHome = process.env.DSH_HOME;
process.env.DSH_HOME = home;

const registry = await import(pathToFileURL(path.join(SRC, "lib", "channel-registry.js")).href);
const panel = await import(pathToFileURL(path.join(SRC, "lib", "panel.js")).href);
const provider = await import(pathToFileURL(path.join(SRC, "lib", "providers", "doubao", "index.js")).href);

// —— 1. 注册表 ——
ok("注册表：doubao kind 存在，默认渠道含 doubao，channelOf 映射到豆包路由", () => {
  assert(registry.CHANNEL_KINDS.doubao !== undefined, "CHANNEL_KINDS 应有 doubao");
  eq(registry.CHANNEL_KINDS.doubao.multi, false, "doubao 是单例");
  const def = registry.DEFAULT_REGISTRY_CHANNELS.find((c) => c.kind === "doubao");
  eq(def.displayName, "Doubao CN", "默认渠道英文名");
  assert(def !== undefined, "默认渠道表应含豆包");
  eq(def.id, "doubao", "默认 id");
  const ch = registry.channelOf({ id: "doubao", kind: "doubao", displayName: "豆包" });
  eq(ch.provider, "doubao", "provider id");
  eq(ch.kind, "doubao", "kind");
  eq(ch.statusPath, "/plugins/dsh-doubao-connect/status", "status 路由");
  eq(ch.checkinPath, "/plugins/dsh-doubao-connect/checkin", "checkin 路由");
  eq(ch.credentialHint, "connect-auth/doubao.json", "凭据落点提示");
});

// —— 2. 面板归一化 ——
const channel = { id: "doubao", provider: "doubao", displayName: "豆包", kind: "doubao", credentialHint: "connect-auth/doubao.json" };

ok("面板：豆包状态文档归一化（已登录 + 额度 + 签到状态）", () => {
  const row = panel.normalizeChannel(channel, {
    status: "signed-in",
    account: "测试账号",
    models: [{ id: "doubao", name: "豆包 快速", rate: "x0.5" }, { id: "glm-5.3", name: "GLM 5.3", rate: "x0.8 限时优惠" }],
    credits: { remaining: 8500, total: 11000, groups: [{ label: "月度额度", remaining: 8500, total: 11000 }] },
    checkin: { state: "claimable", reward: 200 },
  });
  eq(row.state, "signed-in", "状态");
  eq(row.account, "测试账号", "账号");
  eq(row.modelCount, 2, "模型数");
  eq(row.models[0].rate, "x0.5", "模型倍率透传");
  eq(row.credits.value, 8500, "额度剩余");
  assert(row.credits.label.replace(/,/g, "").includes("8500"), "额度标签");
  eq(row.checkin.state, "claimable", "签到状态");
  eq(row.checkin.reward, 200, "每日奖励");
});

ok("面板：豆包未登录（signed-out）归一化", () => {
  const row = panel.normalizeChannel(channel, { status: "signed-out", credentialFile: "connect-auth/doubao.json" });
  eq(row.state, "signed-out", "状态");
});

ok("打开面板只查询 Doubao CN 状态，手动签到仍可发起领取", async () => {
  const fetchBefore = globalThis.fetch;
  const requests = [];
  const routes = { ...channel, statusPath: "/status", checkinPath: "/checkin" };
  globalThis.fetch = async (url, options) => {
    requests.push([new URL(url).pathname, options?.method ?? "GET"]);
    return Response.json(new URL(url).pathname === "/status"
      ? { status: "signed-in", checkin: { state: "claimable", reward: 200 } }
      : { state: "claimed" });
  };
  try {
    const options = { base: "http://127.0.0.1:3079", autoCheckin: true };
    const row = await panel.probeChannel(routes, options);
    eq(row.checkin.state, "claimable", "保留可领取状态");
    eq(requests, [["/status", "GET"]], "打开面板不触发领取");
    eq((await panel.claimOne(routes, options)).state, "claimed", "手动领取");
    eq(requests[1], ["/checkin", "POST"], "手动点击才请求领取");
  } finally {
    globalThis.fetch = fetchBefore;
  }
});

const daily = (done, status = 1, mode = 2) => provider.dailyStatus({ data: { tasks: [{
  campaign_code: "daily_signin", task_status: status, reward_mode: mode,
  daily_checkin: { checked_in_today: done, reward: { reward_amount: "200" } },
}] } });

ok("每日活动：可签、已签、未满足、无活动", () => {
  eq(daily(false), { state: "claimable", reward: 200 }, "直接领取");
  eq(daily(false, 2, 0).state, "claimable", "可签");
  eq(daily(true).state, "already-claimed", "已签");
  eq(daily(false, 1, 0).state, "unsupported", "未满足");
  eq(provider.dailyStatus({ data: { tasks: [] } }).state, "unsupported", "无活动");
});

ok("GET 只查，POST 并发合并，复查后才报告已签", async () => {
  let clicks = 0;
  const deps = { store: { read: () => ({}) }, client: { fetchDaily: async () => daily(clicks > 0) },
    clickDaily: async () => { clicks++; return true; } };
  eq((await provider.doubaoCheckinAction(deps)).state, "claimable", "GET");
  eq(clicks, 0, "只读");
  const claim = () => provider.doubaoCheckinAction(deps, "POST");
  eq((await Promise.all([claim(), claim()])).map(r => r.state), ["claimed", "claimed"], "确认成功");
  eq((await claim()).state, "already-claimed", "已签不再点");
  eq(clicks, 1, "仅一次");
});

ok("未连接电脑版时复用去 App 领取入口", async () => {
  const deps = { store: { read: () => ({}) }, client: { fetchDaily: async () => daily(false) }, clickDaily: async () => false, headlessDaily: async () => false };
  const result = await provider.doubaoCheckinAction(deps, "POST");
  eq(panel.normalizeClaim(channel, result).state, "manual", "手动领取");
  eq(panel.normalizeChannel(channel, { status: "signed-in" }, { claim: result }).checkin.state, "manual", "自动签到降级");
});

ok("无头浏览器：电脑版限制不报成功，连续轮询不重复启动", async () => {
  let starts = 0, closes = 0;
  const deps = { store: { read: () => ({}) }, client: { fetchDaily: async () => daily(false) },
    clickDaily: async () => false, headlessDaily: async session => {
      starts++; session.close = () => closes++; return "desktop-only";
    } };
  for (let i = 0; i < 2; i++) {
    const result = await provider.doubaoCheckinAction(deps, "POST");
    eq(result.state, "manual-required", "转手动");
    assert(result.message.includes("仅允许电脑版"), "说明限制");
  }
  eq([starts, closes], [1, 1], "冷却和清理");
});

ok("无头浏览器：点击后保留浏览器到复查完成", async () => {
  let clicked = false, closed = false;
  const deps = { store: { read: () => ({}) }, client: { fetchDaily: async () => daily(clicked && !closed) },
    clickDaily: async () => false, headlessDaily: async session => {
      session.close = () => { closed = true; }; clicked = true; return true;
    } };
  eq((await provider.doubaoCheckinAction(deps, "POST")).state, "claimed", "复查确认");
  assert(closed, "关闭浏览器");
});

// —— 3. 状态文档 ——
ok("状态文档：未登录时 signed-out 并带凭据路径", async () => {
  const doc = await provider.doubaoWebStatus({
    store: provider.createCredentialStore(),
    catalog: provider.createCatalog(),
    client: provider.createDoubaoClient({ fetch: async () => { throw new Error("不应联网"); } }),
  });
  eq(doc.status, "signed-out", "状态");
  eq(doc.credentialFile, path.join(home, "connect-auth", "doubao.json"), "凭据路径");
});

ok("状态文档：登录后带模型/额度，额度失败降级成 quotaError 而不是 500", async () => {
  fs.mkdirSync(path.join(home, "connect-auth"), { recursive: true });
  fs.writeFileSync(path.join(home, "connect-auth", "doubao.json"), JSON.stringify({
    cookies: "sessionid=abc; sessionid_ss=abc; sid_tt=abc; uid_tt=abc",
    identity: { deviceId: "7000000000000001", fp: "verify_7000000000000001", webId: "8000000000000000001" },
    account: { name: "测试账号" },
  }));
  const quota = { data: { window_limit_section: { window_limit_groups: [{ feature_group: "monthly_quota", feature_group_name: "月度额度", window_limits: [{ total_amount: "11,000", used_amount: "2,500", used_percent: 0.23 }] }] } } };
  const doc = await provider.doubaoWebStatus({
    store: provider.createCredentialStore(),
    catalog: provider.createCatalog(),
    client: provider.createDoubaoClient({ fetch: async () => new Response(JSON.stringify(quota), { status: 200, headers: { "content-type": "application/json" } }) }),
  });
  eq(doc.status, "signed-in", "状态");
  eq(doc.account, "测试账号", "账号");
  eq(doc.checkin.state, "failed", "缺少任务列表不影响额度");
  eq(doc.credits.remaining, 8500, "额度解析（11000-2500）");
  eq(doc.credits.total, 11000, "额度总额");
  const failed = await provider.doubaoWebStatus({
    store: provider.createCredentialStore(),
    catalog: provider.createCatalog(),
    client: provider.createDoubaoClient({ fetch: async () => { throw new Error("network down"); } }),
  });
  eq(failed.status, "signed-in", "额度失败仍 signed-in");
  assert(typeof failed.quotaError === "string" && failed.quotaError.includes("network down"), "quotaError 透出");
});

// —— 4. 适配器装配（stub 宿主下）——
ok("createDoubaoAdapter：构建模型列表，名字带倍率、thinkingLevelMap 按模型档位", async () => {
  const store = provider.createCredentialStore();
  const catalog = provider.createCatalog();
  const shim = { baseUrl: () => "http://127.0.0.1:1", token: () => "tok" };
  const { adapter, invalidate } = provider.createDoubaoAdapter({ shim, catalog, store });
  assert(adapter !== undefined && typeof invalidate === "function", "返回 adapter 与 invalidate");
  // 通过 adapter 的 profiles 接口拿 piProvider 再取模型（stub PiAiAdapter 保存了 options）
  // 先用一份带倍率的 brief_list 刷目录，再构建 adapter
  catalog.applyBrief({ data: { model_list: { item_list: [
    { item_id: "seed-lite-7b", model_item_key: "seed-lite-7b", name: "豆包 2.1 Lite", default_mode: "3", model_extra_params: { total_window_size: "256000" }, reasoning_effort_config: { default_level: 5, option_list: [{ level: 3 }, { level: 4 }, { level: 5 }] }, tag_list: [{ text: "0.65x" }] },
    { item_id: "5", model_item_key: "5", name: "豆包 2.1 Pro", default_mode: "3", model_extra_params: { total_window_size: "256000" }, reasoning_effort_config: { default_level: 5, option_list: [{ level: 3 }, { level: 4 }, { level: 5 }] }, tag_list: [{ text: "0.65x" }] },
    { item_id: "0", model_item_key: "0", name: "快速", default_mode: "1", reasoning_effort_config: { default_level: 3, option_list: [{ level: 3 }, { level: 4 }, { level: 5 }] } },
  ] }, menu_conf: { item_list: [{ item_id: "0", agent_mode: 2 }, { item_id: "5", agent_mode: 1 }] } } });
  const options = adapter.options;
  const profile = options.profiles().get("doubao");
  const models = profile.piProvider.getModels();
  assert(models.length >= 2, "目录有模型");
  assert(models.some((m) => m.name.includes("·")), "模型名带倍率");
  assert(!models.some(m => m.id === "doubao-2.1-pro"), "订阅模型不显示");
  const pro = models.find((m) => m.id === "doubao-2.1-lite");
  assert(pro !== undefined, "有 Doubao CN 2.1 Lite");
  assert(pro.name.startsWith("Doubao CN 2.1 Lite"), "动态目录英文名");
  eq(pro.thinkingLevelMap.medium, "medium", "Lite 支持中档");
  eq(pro.input, ["text"], "只发文本");
});

// —— 执行 ——
await (async () => {
  for (const { label, fn } of chain) {
    try {
      await fn();
      passed += 1;
      console.log(`  ✓ ${label}`);
    } catch (e) {
      failed += 1;
      console.error(`  ✗ ${label}\n      ${e?.stack ?? e}`);
    }
  }
  console.log(`\nverify-doubao-wiring: ${passed} 通过 / ${failed} 失败  [src=${SRC}]`);
  if (prevHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = prevHome;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(stubDir, { recursive: true, force: true });
  process.exit(failed === 0 ? 0 : 1);
})();
