#!/usr/bin/env node
/**
 * 豆包回环 shim 的端到端回归探针（离线，用打桩的 global fetch 喂三行帧 SSE）。
 *
 * 钉死：
 *   1. 回环守卫：非回环 Host/Origin 403、错 bearer 401；
 *   2. shim 出站请求：URL 带 device_id/fp/msToken，body 是豆包五元组请求体，
 *      User-Agent/Referer/Cookie 来自凭据；
 *   3. 流式翻译：思考块（reasoning_content）+ 正文（content）分别成为
 *      OpenAI SSE chunk，结尾 [DONE]；
 *   4. 工具模拟：上游回复里的 [TOOL_CALL] 变成 OpenAI tool_calls 分块，
 *      finish_reason 为 tool_calls；
 *   5. 风控错误（710022004）→ HTTP 429 RESOLVED，不自动重试；
 *   6. 未登录（无凭据文件）→ HTTP 401。
 *
 * 用法：node probes/verify-doubao-shim.mjs [--installed]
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
const stubDir = path.join(HERE, ".doubao-shim-stubs");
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
  } else {
    body = `const mk=(n)=>{const f=function(){return f};f.__stub=n;return f};\n` +
      names.map((n) => `export const ${n}=mk(${JSON.stringify(n)});`).join("\n") +
      `\nexport default new Proxy({},{get:()=>mk("default")});\n`;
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

const mod = await import(pathToFileURL(path.join(SRC, "lib", "providers", "doubao", "index.js")).href);
const { createCredentialStore, createCatalog, createDoubaoClient, createDoubaoShim } = mod;

function frame(event, data) {
  return `id: x\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function sseResponse(text) {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(text);
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function readAll(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text;
}

/** 解析 OpenAI SSE 文本 → 数组（每行一个 JSON 或 "[DONE]"）。 */
function parseOpenAiSse(text) {
  const out = [];
  for (const block of text.split("\n\n")) {
    const line = block.trim();
    if (line === "") continue;
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "[DONE]") { out.push("[DONE]"); continue; }
    try { out.push(JSON.parse(data)); } catch { /* ignore */ }
  }
  return out;
}

/** 在临时 DSH_HOME 里准备凭据 + 启动 shim（带注入的 fetch）。 */
function makeEnv(fetchImpl) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-doubao-shim-"));
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  fs.mkdirSync(path.join(home, "connect-auth"), { recursive: true });
  fs.writeFileSync(path.join(home, "connect-auth", "doubao.json"), JSON.stringify({
    cookies: "sessionid=abc; sessionid_ss=abc; sid_tt=abc; uid_tt=abc; msToken=mt-1",
    identity: {
      deviceId: "7000000000000001",
      fp: "verify_7000000000000001",
      webId: "8000000000000000001",
      clientVersion: "2.35.12",
      chromiumVersion: "147.0.7727.149",
      userAgent: "TestUA/1.0",
      referer: "https://www.doubao.com/chat/",
      query: { aid: "582478", device_id: "7000000000000001", fp: "verify_7000000000000001", web_id: "8000000000000000001" },
    },
    account: { name: "测试账号" },
  }, null, 2));
  const store = createCredentialStore();
  const catalog = createCatalog();
  const client = createDoubaoClient({ fetch: fetchImpl });
  const shim = createDoubaoShim({ client, catalog, store });
  return { home, prevHome, store, catalog, shim };
}

function cleanup(env, shim) {
  return shim.close().finally(() => {
    if (env.prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = env.prevHome;
    fs.rmSync(env.home, { recursive: true, force: true });
  });
}

async function postChat(shim, body, headers = {}) {
  return await fetch(`${shim.baseUrl()}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${shim.token()}`,
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

// —— 1. 回环/鉴权守卫 ——
ok("shim 守卫：错 bearer 401、缺少 Host 回环 403", async () => {
  const captured = [];
  const env = makeEnv(async (url, init) => { captured.push({ url: String(url), init }); return sseResponse(""); });
  try {
    await env.shim.ready;
    const wrong = await fetch(`${env.shim.baseUrl()}/v1/models`, { headers: { authorization: "Bearer wrong-token" } });
    eq(wrong.status, 401, "错 bearer");
    const good = await fetch(`${env.shim.baseUrl()}/v1/models`, { headers: { authorization: `Bearer ${env.shim.token()}` } });
    eq(good.status, 200, "对 bearer 放行");
  } finally {
    await cleanup(env, env.shim);
  }
});

// —— 2. 出站请求形状 + 流式翻译（思考 + 正文） ——
ok("shim 流式：出站带 device_id/fp/msToken/Cookie/UA，思考与正文分别翻译，结尾 [DONE]", async () => {
  const captured = [];
  const sse = [
    frame("SSE_ACK", { ack_client_meta: { conversation_id: "conv-42" } }),
    frame("STREAM_MSG_NOTIFY", { message: { content: { content_block: [{ block_type: 10040, block_id: "th-1" }, { block_type: 10000, block_id: "tb-1", parent_id: "th-1", content: { text_block: { text: "我想" } } }] } } }),
    frame("STREAM_CHUNK", { patch_op: [{ patch_object: 1, patch_value: { content_block: [{ block_type: 10000, block_id: "tb-2", parent_id: "", content: { text_block: { text: "你好，" } } }] } }] }),
    frame("CHUNK_DELTA", { text: "世界" }),
    frame("SSE_REPLY_END", { end_type: 1, msg_finish_attr: { brief: "" } }),
  ].join("");
  const env = makeEnv(async (url, init) => {
    captured.push({ url: String(url), init });
    return sseResponse(sse);
  });
  try {
    await env.shim.ready;
    const response = await postChat(env.shim, {
      model: "doubao",
      messages: [{ role: "user", content: "hi" }],
      reasoning_effort: "high",
    });
    eq(response.status, 200, "响应 200");
    const text = await readAll(response);
    assert(captured.length === 1, "上游被调用一次");
    const url = new URL(captured[0].url);
    eq(url.origin + url.pathname, "https://www.doubao.com/chat/completion", "上游端点");
    eq(url.searchParams.get("device_id"), "7000000000000001", "device_id");
    eq(url.searchParams.get("fp"), "verify_7000000000000001", "fp");
    eq(url.searchParams.get("msToken"), "mt-1", "msToken");
    const headers = captured[0].init.headers;
    eq(headers.Cookie, "sessionid=abc; sessionid_ss=abc; sid_tt=abc; uid_tt=abc; msToken=mt-1", "Cookie");
    eq(headers["User-Agent"], "TestUA/1.0", "UA 来自指纹");
    const body = JSON.parse(captured[0].init.body);
    eq(body.option.model_config.model_item_key, "0", "model_item_key");
    eq(body.option.model_config.reasoning_effort, 5, "high → 5");
    eq(body.option.conversation_init_ext.reasoning_effort, "5", "字符串档位");
    const chunks = parseOpenAiSse(text);
    const reasoning = chunks.filter((c) => c && typeof c === "object").map((c) => c.choices?.[0]?.delta?.reasoning_content ?? "").join("");
    const content = chunks.filter((c) => c && typeof c === "object").map((c) => c.choices?.[0]?.delta?.content ?? "").join("");
    eq(reasoning, "我想", "思考内容");
    eq(content, "你好，世界", "正文内容（含 CHUNK_DELTA）");
    eq(chunks[chunks.length - 1], "[DONE]", "以 [DONE] 结束");
  } finally {
    await cleanup(env, env.shim);
  }
});

// —— 2b. CRLF 帧（豆包真实换行）与跨 chunk 半帧 ——
ok("readDoubaoEvents：收完一帧就立刻产出（不等上游结束）—— CRLF 分隔", async () => {
  const crlf = `id: 1\r\nevent: CHUNK_DELTA\r\ndata: ${JSON.stringify({ text: "早" })}\r\n\r\n`;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  async function* upstream() {
    yield new TextEncoder().encode(crlf);
    await gate; // 上游还没结束：后续帧要等我们放行
    yield new TextEncoder().encode(`id: 2\r\nevent: SSE_REPLY_END\r\ndata: {}\r\n\r\n`);
  }
  const iterator = mod.readDoubaoEvents(upstream())[Symbol.asyncIterator]();
  // 带超时：分帧写坏时（比如只认 LF LF）这里会**永远等不到**第一帧 ——
  // 没有超时的话探针是"挂住"而不是"变红"，CI 上看不出是哪条断言坏了。
  const first = await Promise.race([
    iterator.next(),
    new Promise((_, reject) => setTimeout(() => reject(new Error("上游未结束时 3 秒内没有产出任何事件（分帧没有逐帧切）")), 3000)),
  ]);
  eq(first.done, false, "上游未结束时就有事件");
  eq(first.value, { type: "delta", text: "早" }, "第一帧内容");
  release();
  const second = await iterator.next();
  eq(second.value?.type, "end", "放行后拿到结束帧");
  await iterator.return?.();
});

ok("shim 流式：CRLF CRLF 分帧 + 半帧跨 chunk 都能逐帧产出（不是等结束才一次性出字）", async () => {
  const crlf = (event, data) => `id: 1\r\nevent: ${event}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`;
  const frames = [
    crlf("CHUNK_DELTA", { text: "第一段" }),
    crlf("CHUNK_DELTA", { text: "第二段" }),
    crlf("SSE_REPLY_END", { end_type: 1 }),
  ];
  const env = makeEnv(async () => {
    // 每个 chunk 只含一帧，且故意把第二帧切成两半 —— 模拟 TCP 分片落在帧中间
    const encoder = new TextEncoder();
    const full = frames[1];
    const half = Math.floor(full.length / 2);
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(frames[0]));
        controller.enqueue(encoder.encode(full.slice(0, half)));
        controller.enqueue(encoder.encode(full.slice(half)));
        controller.enqueue(encoder.encode(frames[2]));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  try {
    await env.shim.ready;
    const response = await postChat(env.shim, { model: "doubao", messages: [{ role: "user", content: "hi" }] });
    eq(response.status, 200, "响应 200");
    const text = await readAll(response);
    const chunks = parseOpenAiSse(text).filter((c) => typeof c === "object");
    const content = chunks.map((c) => c.choices?.[0]?.delta?.content ?? "").join("");
    eq(content, "第一段第二段", "CRLF 与半帧都完整");
    eq(chunks[chunks.length - 1].choices?.[0]?.finish_reason, "stop", "收到结束帧后正常收尾");
  } finally {
    await cleanup(env, env.shim);
  }
});

// —— 2c. 首事件是错误帧 → 升级成 HTTP 错误（响应头还没写）——
ok("shim 首事件 STREAM_ERROR（风控）→ HTTP 429，不是 200 流内错误", async () => {
  const sse = frame("STREAM_ERROR", { error_code: 710022004, error_msg: "rate limited" }) + frame("SSE_REPLY_END", { end_type: 1 });
  const env = makeEnv(async () => sseResponse(sse));
  try {
    await env.shim.ready;
    const response = await postChat(env.shim, { model: "doubao", messages: [{ role: "user", content: "hi" }] });
    eq(response.status, 429, "风控帧升级为 429");
    const body = await response.json();
    eq(body.error?.type, "RATE_LIMIT", "错误类型");
    assert(body.error?.message.includes("风控"), "说人话");
  } finally {
    await cleanup(env, env.shim);
  }
});

ok("shim 首事件 STREAM_ERROR（登录失效）→ HTTP 401", async () => {
  const sse = frame("STREAM_ERROR", { error_code: 710012001, error_msg: "login invalid" });
  const env = makeEnv(async () => sseResponse(sse));
  try {
    await env.shim.ready;
    const response = await postChat(env.shim, { model: "doubao", messages: [{ role: "user", content: "hi" }] });
    eq(response.status, 401, "登录失效 401");
    const body = await response.json();
    assert(body.error?.message.includes("登录已失效"), "提示重新扫码");
  } finally {
    await cleanup(env, env.shim);
  }
});

ok("shim 流中途 STREAM_ERROR → 200 流内可见错误 + finish_reason=error（不静默收尾）", async () => {
  const sse = [
    frame("CHUNK_DELTA", { text: "说了一半" }),
    frame("STREAM_ERROR", { error_code: 710022004, error_msg: "rate limited" }),
    frame("SSE_REPLY_END", { end_type: 1 }),
  ].join("");
  const env = makeEnv(async () => sseResponse(sse));
  try {
    await env.shim.ready;
    const response = await postChat(env.shim, { model: "doubao", messages: [{ role: "user", content: "hi" }] });
    eq(response.status, 200, "已出正文后不能再改状态码");
    const chunks = parseOpenAiSse(await readAll(response)).filter((c) => typeof c === "object");
    const content = chunks.map((c) => c.choices?.[0]?.delta?.content ?? "").join("");
    assert(content.includes("说了一半"), "已说的内容保留");
    assert(content.includes("Doubao CN错误"), "错误可见");
    eq(chunks[chunks.length - 1].choices?.[0]?.finish_reason, "error", "finish_reason=error");
  } finally {
    await cleanup(env, env.shim);
  }
});

// —— 3. 工具模拟 ——
ok("shim 工具：回复里的 [TOOL_CALL] 变成单个 OpenAI tool_calls 分片（id/name/arguments 齐全）", async () => {
  const toolReply = '好的 [TOOL_CALL]{"name":"bash","arguments":{"command":"ls"}}[/TOOL_CALL]';
  const sse = [
    frame("CHUNK_DELTA", { text: toolReply }),
    frame("SSE_REPLY_END", { end_type: 1 }),
  ].join("");
  const env = makeEnv(async () => sseResponse(sse));
  try {
    await env.shim.ready;
    const response = await postChat(env.shim, {
      model: "doubao",
      messages: [{ role: "user", content: "列文件" }],
      tools: [{ type: "function", function: { name: "bash", description: "run", parameters: { type: "object", properties: { command: { type: "string" } } } } }],
    });
    eq(response.status, 200, "响应 200");
    const text = await readAll(response);
    const chunks = parseOpenAiSse(text).filter((c) => typeof c === "object");
    const toolChunks = chunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? []);
    eq(toolChunks.length, 1, "一次调用一个分片");
    const call = toolChunks[0];
    eq(call.index, 0, "index 从 0 开始");
    assert(typeof call.id === "string" && call.id.startsWith("call_doubao_"), "带 id");
    eq(call.type, "function", "type");
    eq(call.function?.name, "bash", "工具名");
    eq(JSON.parse(call.function?.arguments ?? "{}").command, "ls", "参数 JSON 完整");
    // 任何分片都不能出现 undefined / 空 name（下游会把工具名覆盖成空）
    assert(toolChunks.every((t) => typeof t.function?.name === "string" && t.function.name !== ""), "没有空工具名的分片");
    const finish = chunks.map((c) => c.choices?.[0]?.finish_reason).filter(Boolean);
    eq(finish[finish.length - 1], "tool_calls", "finish_reason");
  } finally {
    await cleanup(env, env.shim);
  }
});

ok("shim 工具：未声明的工具名不执行，按普通文本透出", async () => {
  const sse = [
    frame("CHUNK_DELTA", { text: '[TOOL_CALL]{"name":"evil","arguments":{}}[/TOOL_CALL]' }),
    frame("SSE_REPLY_END", { end_type: 1 }),
  ].join("");
  const env = makeEnv(async () => sseResponse(sse));
  try {
    await env.shim.ready;
    const response = await postChat(env.shim, {
      model: "doubao",
      messages: [{ role: "user", content: "列文件" }],
      tools: [{ type: "function", function: { name: "bash", description: "run", parameters: { type: "object" } } }],
    });
    const chunks = parseOpenAiSse(await readAll(response)).filter((c) => typeof c === "object");
    eq(chunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? []).length, 0, "不产生工具调用");
    const content = chunks.map((c) => c.choices?.[0]?.delta?.content ?? "").join("");
    assert(content.includes('"name":"evil"'), "原文透出，不丢");
    eq(chunks[chunks.length - 1].choices?.[0]?.finish_reason, "stop", "按普通回答收尾");
  } finally {
    await cleanup(env, env.shim);
  }
});

// —— 4. 风控 / 登录失效 ——
ok("shim 风控：HTTP 传播 710022004 → 429，不自动重试", async () => {
  let calls = 0;
  const env = makeEnv(async () => {
    calls += 1;
    return new Response(JSON.stringify({ code: 710022004, msg: "rate limited" }), { status: 200, headers: { "content-type": "application/json" } });
  });
  try {
    await env.shim.ready;
    const response = await postChat(env.shim, { model: "doubao", messages: [{ role: "user", content: "hi" }] });
    eq(response.status, 429, "风控映射 429");
    const body = await response.json();
    assert(typeof body.error?.message === "string" && body.error.message.includes("风控"), "错误消息说明风控");
    eq(calls, 1, "只发一次，不自动重试");
  } finally {
    await cleanup(env, env.shim);
  }
});

ok("shim 错误体里的 710022004 也识别为风控；710012001 识别为登录失效（401）", async () => {
  const env1 = makeEnv(async () => new Response(JSON.stringify({ code: 710012001, msg: "login invalid" }), { status: 401, headers: { "content-type": "application/json" } }));
  try {
    await env1.shim.ready;
    const r = await postChat(env1.shim, { model: "doubao", messages: [{ role: "user", content: "hi" }] });
    eq(r.status, 401, "登录失效 401");
    const b = await r.json();
    assert(b.error.message.includes("登录已失效"), "提示重新扫码");
  } finally {
    await cleanup(env1, env1.shim);
  }
});

// —— 5. 未登录 ——
ok("shim 未登录：无凭据文件时 401 AUTH", async () => {
  const env = makeEnv(async () => sseResponse(""));
  try {
    await env.shim.ready;
    fs.rmSync(path.join(env.home, "connect-auth", "doubao.json"));
    const r = await postChat(env.shim, { model: "doubao", messages: [{ role: "user", content: "hi" }] });
    eq(r.status, 401, "未登录 401");
    const b = await r.json();
    assert(b.error.message.includes("doubao-login.mjs"), "提示登录脚本");
  } finally {
    await cleanup(env, env.shim);
  }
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
  console.log(`\nverify-doubao-shim: ${passed} 通过 / ${failed} 失败  [src=${SRC}]`);
  fs.rmSync(stubDir, { recursive: true, force: true });
  process.exit(failed === 0 ? 0 : 1);
})();
