#!/usr/bin/env node
/**
 * Trae 限流（上游 4011）归类回归探针 —— 2026-12-23 用户实测。
 *
 * ## 事故
 *
 * 用户切到 Trae 渠道，第一步就报：
 *
 *   502: {"message":"trae upstream (http 502): We're sorry, your requests have exceeded
 *         the rate limit. Please wait and try again later.","type":"upstream","code":"upstream"}
 *
 * 而用户**当天没用过 Trae**（日志里上一次成功是 12-10）。实测确认这是**账号级限流**：
 * 换模型、换 function、换请求体都回 `event:error {"code":4011,...}`；同账号的倍率接口
 * 与额度接口正常（余额 1198.51 / 1200）；假 token 先被 401 拦住（不是 IP 级限流）。
 *
 * ## 两个真问题
 *
 *   1. **归类错**：4011 放在 HTTP 200 的 `event:error` 帧里，插件把它当普通
 *      `upstream` → shim 回 **502**。宿主按「上游故障」处理，且 `SERVER` 可重试。
 *   2. **重试反了**：宿主默认策略含 `RATE_LIMIT`，对限流连打 6 次（1 次 + 5 次重试），
 *      正好加重风控；而真正该重试的瞬时故障反而与限流混在一起。
 *
 * ## 修复与断言
 *
 *   · `isTraeRateLimitError`（业务码 4011 或文案）→ `kind: rate_limited` → shim **429**；
 *   · 错误文案说人话（不是额度、不是登录失效、不要重试）；
 *   · profile 的 `retryPolicy` **不含 `RATE_LIMIT`**，其余码字与默认逐字一致；
 *   · 其它错误（2001 record not found、4001 param invalid）**行为不变**，仍是 502。
 *
 * ## 契约用真包验
 *
 * `retryPolicy` 的码字必须被真实 `dsh-llm` 接受：找不到真包时该组**跳过**并说明，
 * 不误报失败（探针必须在任何机器上能跑绿）。
 *
 * 用法：node probes/verify-trae-rate-limit.mjs [--installed]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, '..');
const INSTALLED = path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', process.env.DSH_CONNECT_DIR ?? 'dsh-workbuddy-trae-qoder-connect');
const SRC_ROOT = process.argv.includes('--installed') ? INSTALLED : REPO;
const SRC = path.join(SRC_ROOT, 'lib', 'providers', 'trae', 'index.js');
if (!fs.existsSync(SRC)) {
  console.error(`找不到 trae provider：${SRC}\n（用 --installed 可以改测已安装的那份）`);
  process.exit(2);
}

/** 宿主默认的可重试码（与 dsh-llm 的 DEFAULT_RETRYABLE_CODES 逐字一致）。 */
const HOST_DEFAULT_RETRYABLE = ['EMPTY_RESPONSE', 'INVALID_TOOL_ARGUMENTS', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'];

// ── 沙箱：peer 依赖打桩，源码本体不动（与 verify-trae-products 同一套）──────────
const SANDBOX = path.join(os.tmpdir(), 'dsh-trae-ratelimit-sandbox');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });
fs.writeFileSync(path.join(SANDBOX, 'package.json'), JSON.stringify({ name: 'trae-ratelimit-sandbox', type: 'module', private: true }, null, 1));
for (const rel of fs.readdirSync(path.join(SRC_ROOT, 'lib/shared')).filter((f) => f.endsWith('.js')).map((f) => `lib/shared/${f}`).concat(['lib/providers/trae/index.js'])) {
  const dst = path.join(SANDBOX, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(path.join(SRC_ROOT, rel), dst);
}

const stubs = {
  '@earendil-works/pi-ai': 'export function createProvider(o){return o;}\nexport function openAICompletionsApi(){return {id:"stub"};}',
  '@deepseek-ai/dsh-llm-pi-ai': 'export class PiAiAdapter{constructor(o){this.options=o;}}',
  // 桩版 resolveRetryPolicy 只做形状校验 + 合并默认值 —— 足够钉住"我们传了什么"，
  // 真正的码字合法性由下面"真包"那一组验。
  '@deepseek-ai/dsh-llm': `export function resolveRetryPolicy(config, label){
  if (config === undefined) return { mode: "normal", maxRetries: 5, retryableCodes: ${JSON.stringify(HOST_DEFAULT_RETRYABLE)}, initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0.1, __label: label };
  if (config.mode !== "normal") throw new Error("mode must be normal");
  if (!Array.isArray(config.retryableCodes) || config.retryableCodes.length === 0) throw new Error("retryableCodes must be a non-empty array");
  return { mode: "normal", maxRetries: config.maxRetries ?? 5, retryableCodes: [...config.retryableCodes], initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0.1, __label: label };
}`,
  '@deepseek-ai/dsh-home-paths': `import { homedir } from "node:os";
import { join } from "node:path";
export function resolveDshHome(){ const c = process.env.DSH_HOME?.trim(); return c === undefined || c === "" ? join(homedir(), ".dsh") : c; }`,
  // 0.3.10 起 trae provider 依赖它（Trae 续期的跨进程锁）。本探针不碰续期，
  // 但 import 必须能解析，否则整个模块加载即失败。
  '@deepseek-ai/dsh-atomic-write': `import { mkdirSync, writeFileSync, renameSync } from "node:fs";
import { dirname } from "node:path";
export async function writeFileAtomic(path, data, options = {}) { mkdirSync(dirname(path), { recursive: true, mode: options.dirMode ?? 0o700 }); const tmp = path + ".tmp"; writeFileSync(tmp, data, { mode: options.mode ?? 0o600 }); renameSync(tmp, path); }
export async function withFileLock(path, fn) { return await fn(); }`,
  '@deepseek-ai/schemastery': `const leaf = { default(){ return leaf; }, description(){ return leaf; }, volatile(){ return leaf; }, array(){ return leaf; }, object(){ return leaf; }, enum(){ return leaf; } };
const z = new Proxy({}, { get: () => () => leaf });
export default z;`,
};
const subpaths = {
  '@earendil-works/pi-ai': { './api/openai-completions.lazy': { file: './lazy.js', body: 'export function openAICompletionsApi(){return {id:"stub"};}' } },
};
for (const [pkg, body] of Object.entries(stubs)) {
  const dir = path.join(SANDBOX, 'node_modules', ...pkg.split('/'));
  fs.mkdirSync(dir, { recursive: true });
  const exports = { '.': './index.js' };
  for (const [sub, { file, body: subBody }] of Object.entries(subpaths[pkg] ?? {})) {
    exports[sub] = file;
    fs.writeFileSync(path.join(dir, file.replace(/^\.\//, '')), `${subBody}\n`);
  }
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: pkg, type: 'module', main: 'index.js', exports }, null, 1));
  fs.writeFileSync(path.join(dir, 'index.js'), `${body}\n`);
}

const mod = await import(pathToFileURL(path.join(SANDBOX, 'lib/providers/trae/index.js')).href);
const { createTraeClient, createTraeAdapter, createTraeShim, TRAE_PRODUCTS, isTraeRateLimitError } = mod;

let pass = 0;
let fail = 0;
let skipped = 0;
const ok = (label, cond, extra = '') => {
  if (cond) { pass += 1; console.log(`  OK    ${label}${extra ? '   ' + extra : ''}`); }
  else { fail += 1; console.log(`  FAIL  ${label}${extra ? '   ' + extra : ''}`); }
};

// ── 1. 判据：4011 与文案都认；其它错误不误判 ────────────────────────────────
console.log('\n[1] 限流判据（业务码 4011 或文案），其它错误不误判');
ok('实测形状：code 4011 + "exceeded the rate limit" → 限流',
  isTraeRateLimitError({ code: 4011, message: "We're sorry, your requests have exceeded the rate limit. Please wait and try again later.", extra: null }) === true);
ok('只有文案（无业务码）也认', isTraeRateLimitError({ message: 'rate limit exceeded' }) === true);
ok('too many requests 文案也认', isTraeRateLimitError({ message: 'Too Many Requests' }) === true);
ok('2001 record not found 不是限流', isTraeRateLimitError({ code: 2001, message: 'failed to get TCC config for appId=...: record not found' }) === false);
ok('4001 param is invalid 不是限流', isTraeRateLimitError({ code: 4001, message: 'param is invalid' }) === false);
ok('no function config 不是限流', isTraeRateLimitError({ code: 2001, message: 'no function config found for appId=x, function=y' }) === false);
ok('非对象/空值不抛', isTraeRateLimitError(undefined) === false && isTraeRateLimitError(null) === false && isTraeRateLimitError('rate limit') === false);

// ── 2. chatStream：首事件是限流 → 429 + rate_limited（桩 fetch，不打上游）──────
console.log('\n[2] chatStream 首事件归类（桩 fetch，HTTP 200 的 event:error 帧）');
const cred = { token: 't', userId: 'u', account: '', gateway: 'https://gateway.test', accountBase: 'https://api.trae.cn', appId: 'a', appVersionCode: 1, deviceId: 'd', product: TRAE_PRODUCTS.cn };
const body = { model: 'deepseek-v4.1-flash', function: 'solo_agent', messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] };
const realFetch = globalThis.fetch;
const sse = (frames) => new Response(frames, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
const errorFrame = (code, message) => `event:error\ndata:${JSON.stringify({ code, message, extra: null })}\n\n`;

globalThis.fetch = async () => sse(errorFrame(4011, "We're sorry, your requests have exceeded the rate limit. Please wait and try again later."));
const limited = await createTraeClient({}).chatStream(cred, body, undefined);
ok('限流 → ok:false, kind=rate_limited, status=429', limited.ok === false && limited.kind === 'rate_limited' && limited.status === 429, JSON.stringify({ kind: limited.kind, status: limited.status }));
ok('文案说人话：点明是限流、不是额度、不是登录失效、不要重试',
  /限流/.test(limited.message) && /不是额度用完/.test(limited.message) && /不是登录失效/.test(limited.message) && /重试/.test(limited.message), limited.message);

globalThis.fetch = async () => sse(errorFrame(2001, 'failed to get TCC config for appId=x: record not found'));
const notFound = await createTraeClient({}).chatStream(cred, body, undefined);
ok('2001 → 行为不变（kind=upstream, status=502）', notFound.ok === false && notFound.kind === 'upstream' && notFound.status === 502, JSON.stringify({ kind: notFound.kind, status: notFound.status }));

globalThis.fetch = async () => sse('event:output\ndata:{"response":"hi"}\n\nevent:done\ndata:{"finish_reason":"stop"}\n\n');
const good = await createTraeClient({}).chatStream(cred, body, undefined);
ok('正常流仍成功（回归保护）', good.ok === true && good.response instanceof ReadableStream);

// ── 3. shim：限流回 429，其余回 502（真实起 http 服务）──────────────────────
console.log('\n[3] 回环 shim 的状态码（真实监听 127.0.0.1）');
async function shimStatusFor(frames) {
  globalThis.fetch = async () => sse(frames);
  const client = createTraeClient({});
  const store = { resolve: async () => cred };
  const catalog = { current: () => [{ id: 'deepseek-v4.1-flash', name: 'flash', contextWindow: 1000000, maxTokens: 32000, supportsImages: false, reasoningByGroup: {}, contextWindowByGroup: {} }], rateCoverage: () => ({ covered: 0, total: 0 }), ratesSource: () => 'none', ratesFetchedAt: () => 0, ratesError: () => undefined };
  const shim = createTraeShim({ store, client, catalog, settings: () => ({ product: 'cn', productLabel: 'Trae CN', function: 'solo_agent', functions: TRAE_PRODUCTS.cn.functions }) });
  await shim.ready;
  try {
    const res = await realFetch(`${shim.baseUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${shim.token()}` },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] }),
    });
    const json = await res.json().catch(() => undefined);
    return { status: res.status, json };
  } finally {
    await shim.close();
  }
}
const shimLimited = await shimStatusFor(errorFrame(4011, "We're sorry, your requests have exceeded the rate limit. Please wait and try again later."));
ok('shim 限流 → HTTP 429', shimLimited.status === 429, JSON.stringify(shimLimited.json?.error?.code));
ok('shim 限流的错误体 type=rate_limited', shimLimited.json?.error?.type === 'rate_limited');
const shimOther = await shimStatusFor(errorFrame(2001, 'failed to get TCC config for appId=x: record not found'));
ok('shim 其它上游错误 → 仍 HTTP 502（行为不变）', shimOther.status === 502);
globalThis.fetch = realFetch;

// ── 4. profile 的 retryPolicy：去掉 RATE_LIMIT，其余逐字保持默认 ──────────────
console.log('\n[4] profile retryPolicy：不含 RATE_LIMIT，其余码字与默认逐字一致');
{
  const shim = { baseUrl: () => 'http://127.0.0.1:1', token: async () => 'x' };
  const catalog = { current: () => [{ id: 'deepseek-v4.1-flash', name: 'flash', contextWindow: 1000000, maxTokens: 32000, supportsImages: false, reasoningByGroup: {}, contextWindowByGroup: {} }] };
  const settings = () => ({ product: 'cn', productLabel: 'Trae CN', function: 'solo_agent', functions: TRAE_PRODUCTS.cn.functions });
  const { adapter } = createTraeAdapter({ shim, catalog, settings });
  const policy = adapter.options?.profiles?.().get('trae')?.retryPolicy;
  ok('profile 带 retryPolicy', policy !== undefined, JSON.stringify(policy));
  ok('不含 RATE_LIMIT（限流不重试）', Array.isArray(policy?.retryableCodes) && !policy.retryableCodes.includes('RATE_LIMIT'));
  const expected = HOST_DEFAULT_RETRYABLE.filter((code) => code !== 'RATE_LIMIT');
  ok('其余码字与宿主默认逐字一致（不多不少）', JSON.stringify(policy?.retryableCodes) === JSON.stringify(expected), JSON.stringify(policy?.retryableCodes));
  ok('maxRetries 保持默认 5（只改限流这一处）', policy?.maxRetries === 5);
  ok('退避保持默认（500 / 10000 / 0.1）', policy?.initialDelayMs === 500 && policy?.maxDelayMs === 10000 && policy?.jitterRatio === 0.1);
}

// ── 5. 真包契约：码字必须被真实 dsh-llm 接受 ────────────────────────────────
console.log('\n[5] 真实宿主包契约（dsh-llm + dsh-llm-pi-ai，找不到真包则跳过）');
const realLlm = (() => {
  for (const root of [path.join(os.homedir(), '.dsh', 'profiles', 'acp', 'node_modules'), path.join(os.homedir(), '.dsh', 'profiles', 'desktop', 'node_modules'), '/tmp/dshsmoke/node_modules']) {
    const dir = path.join(root, '@deepseek-ai', 'dsh-llm');
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
  }
  return null;
})();
if (realLlm === null) {
  skipped += 1;
  console.log('  SKIP  真实 dsh-llm 契约   （本机 profile 里找不到 @deepseek-ai/dsh-llm）');
} else {
  const pkg = JSON.parse(fs.readFileSync(path.join(realLlm, 'package.json'), 'utf8'));
  let entry = pkg.exports?.['.'] ?? pkg.main ?? 'index.js';
  if (typeof entry === 'object' && entry !== null) entry = entry.default ?? entry.import ?? Object.values(entry).find((v) => typeof v === 'string');
  const entryFile = path.join(realLlm, String(entry).replace(/^\.\//, ''));
  if (!fs.existsSync(entryFile)) {
    skipped += 1;
    console.log(`  SKIP  真实 dsh-llm 契约   （入口不存在：${entryFile}）`);
  } else {
    const llm = await import(pathToFileURL(entryFile).href);
    const hostDefault = llm.resolveRetryPolicy(undefined, 'host-default');
    ok('宿主默认确实含 RATE_LIMIT（修复的对照基准）', hostDefault.retryableCodes.includes('RATE_LIMIT'), JSON.stringify(hostDefault.retryableCodes));
    let resolved;
    try {
      resolved = llm.resolveRetryPolicy({ mode: 'normal', retryableCodes: ['EMPTY_RESPONSE', 'INVALID_TOOL_ARGUMENTS', 'SERVER', 'TIMEOUT', 'TRANSPORT'] }, 'dsh-trae-connect retryPolicy');
      ok('我们的码字被真实 dsh-llm 接受', true, JSON.stringify(resolved.retryableCodes));
    } catch (error) {
      ok('我们的码字被真实 dsh-llm 接受', false, String(error?.message ?? error));
    }
    ok('真包解析后不含 RATE_LIMIT', resolved !== undefined && !resolved.retryableCodes.includes('RATE_LIMIT'));
    ok('真包解析后其余码字与默认逐字一致', resolved !== undefined && JSON.stringify(resolved.retryableCodes) === JSON.stringify(hostDefault.retryableCodes.filter((c) => c !== 'RATE_LIMIT')));
    ok('真包保留默认 maxRetries 与退避', resolved?.maxRetries === hostDefault.maxRetries && resolved?.initialDelayMs === hostDefault.initialDelayMs && resolved?.maxDelayMs === hostDefault.maxDelayMs && resolved?.jitterRatio === hostDefault.jitterRatio);
  }
}

fs.rmSync(SANDBOX, { recursive: true, force: true });
console.log(`\n结果：${pass} 通过 / ${fail} 失败${skipped > 0 ? ` / ${skipped} 跳过` : ''}`);
process.exit(fail === 0 ? 0 : 1);
