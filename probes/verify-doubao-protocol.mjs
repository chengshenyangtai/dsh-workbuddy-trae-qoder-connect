#!/usr/bin/env node
/**
 * 豆包渠道（dsh-doubao-connect）离线回归探针。
 *
 * 钉死四组契约，全部不联网、不花额度：
 *   1. 目录解析：brief_list → 模型条目（key/name/五元组/档位/倍率/窗口），
 *      空文档不覆盖现有目录；
 *   2. 请求体：`buildChatBody` 的五元组在三处一致（三处缺一处会被静默降级），
 *      档位编号（3..7）正确传递；
 *   3. SSE 解析：三行帧（id/event/data）、思考块归属（block_type 10040 → 10000 子块）、
 *      CHUNK_DELTA 归属最近块、SSE_ACK 会话 id、SSE_REPLY_END 结束；
 *   4. 工具模拟：`[TOOL_CALL]{...}[/TOOL_CALL]` 流式翻译成 tool-call 分块，
 *      未声明的工具名与未闭合标记按普通文本降级、不丢内容。
 *
 * 用法：node probes/verify-doubao-protocol.mjs [--installed]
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
const eq = (actual, expected, what) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what}: 期望 ${b}，实际 ${a}`);
};
const assert = (cond, message) => { if (!cond) throw new Error(message); };

// —— 加载真实 provider 模块（stub 宿主包里只存在于安装环境的 peer）——
const stubDir = path.join(HERE, ".doubao-stubs");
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
// schemastery 用宿主真包（优先 acp，其次 desktop）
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
const {
  catalogFromBrief,
  buildChatBody,
  buildQuery,
  parseFrames,
  createTextTracker,
  createToolCallStream,
  flattenMessages,
  thinkingLevelMap,
  FALLBACK_MODELS,
} = mod;

// —— 测试夹具：一份典型的 brief_list 响应 ——
const BRIEF = {
  data: {
    model_list: {
      item_list: [
        {
          item_id: "0",
          model_item_key: "0",
          name: "快速",
          default_mode: "1",
          model_extra_params: { total_window_size: "131072" },
          reasoning_effort_config: { default_level: 3, option_list: [{ level: 3 }, { level: 4 }, { level: 5 }] },
          tag_list: [{ text: "0.5x" }],
        },
        {
          item_id: "5",
          model_item_key: "5",
          name: "豆包 2.1 Pro",
          default_mode: "3",
          model_extra_params: { total_window_size: "256000", memory_profile: "256k" },
          reasoning_effort_config: { default_level: 5, option_list: [{ level: 3 }, { level: 4 }, { level: 5 }, { level: 6 }, { level: 7 }] },
          tag_list: [{ text: "限时优惠 0.65x" }],
        },
      ],
    },
    menu_conf: {
      item_list: [
        { item_id: "0", agent_mode: 2 },
        { item_id: "5", agent_mode: 1 },
      ],
    },
  },
};

// —— 1. 目录解析 ——
ok("brief_list → 模型条目：key/name/五元组/档位/倍率/窗口", () => {
  const entries = catalogFromBrief(BRIEF);
  assert(Array.isArray(entries) && entries.length === 2, "应解析出 2 个模型");
  const first = entries[0];
  eq(first.id, "doubao", "id");
  eq(first.key, "0", "model_item_key");
  eq(first.name, "Doubao CN Fast", "name");
  eq(first.modeId, "1", "modeId");
  eq(first.agentMode, 2, "agentMode");
  eq(first.convMode, 1, "convMode");
  eq(first.levels, [3, 4, 5], "levels");
  eq(first.rate, "x0.5", "倍率");
  eq(first.contextWindow, 131072, "窗口");
  const second = entries[1];
  eq(second.agentMode, 1, "任务模型 agentMode");
  eq(second.levels, [3, 4, 5, 6, 7], "任务模型档位");
  eq(second.rate, "x0.65 限时优惠", "带促销词的倍率");
  eq(second.extraParams.memory_profile, "256k", "model_extra_params 透传");
});

ok("功能菜单缺少模型时读取聊天页预加载目录，支持嵌套及转义", async () => {
  const html = JSON.stringify({ actionBarBriefList: { request: { label: '}"{' }, rawResponse: BRIEF } });
  const calls = [];
  const client = mod.createDoubaoClient({ fetch: async (url, opts) => {
    calls.push(url.split("?")[0]);
    if (calls.length === 1) return Response.json({ code: 0, data: { entry_list: [] } });
    eq(opts.redirect, "error", "禁止跨站跳转");
    return new Response("<script>" + html + "</script>");
  } });
  const result = await client.fetchBrief({ identity: { query: { aid: "1" } }, cookies: "sessionid=test" });
  eq(calls, [mod.BRIEF_ENDPOINT, "https://www.doubao.com/chat/"], "按顺序回退");
  eq(catalogFromBrief(result).length, 2, "实时模型数");
  eq(mod.briefFromChatPage(html.slice(0, -5)), undefined, "页面截断");
});

ok("接口已返回模型时不加载网页，失败时保留已有目录", async () => {
  const credential = { identity: { query: { aid: "1" } }, cookies: "sessionid=test" };
  let calls = 0;
  const client = mod.createDoubaoClient({ fetch: async () => {
    calls++;
    return Response.json(BRIEF);
  } });
  const catalog = mod.createCatalog({ file: path.join(path.dirname(loaderFile), "catalog-test.json") });
  catalog.applyBrief(await client.fetchBrief(credential));
  eq(calls, 1, "直接命中");
  const prior = catalog.current();
  eq(prior.map(m => m.id), ["doubao"], "隐藏订阅专属 Pro");
  const broken = mod.createDoubaoClient({ fetch: async () => Response.json({ code: 0, data: {} }) });
  try { catalog.applyBrief(await broken.fetchBrief(credential)); }
  catch (error) { catalog.markFailed(error); }
  assert(catalog.lastError(), "目录异常可见");
  eq(catalog.current(), prior, "保留此前模型");
  eq(catalog.isStale(), false, "失败后退避");
});

ok("空/残缺 brief_list → undefined（不覆盖现有目录）", () => {
  eq(catalogFromBrief({}), undefined, "空对象");
  eq(catalogFromBrief({ data: { model_list: { item_list: [] } } }), undefined, "空列表");
  eq(catalogFromBrief(null), undefined, "null");
});

ok("兜底目录不为空且 id 唯一", () => {
  assert(FALLBACK_MODELS.length >= 10, "兜底目录至少 10 个模型");
  eq(new Set(FALLBACK_MODELS.map((m) => m.id)).size, FALLBACK_MODELS.length, "id 唯一");
});

// —— 2. 请求体 ——
ok("buildChatBody：五元组在三处一致（conversation_init_ext / model_config / aggregate_params）", () => {
  const entry = { id: "doubao-2.1-pro", key: "5", name: "Pro", modeId: "3", agentMode: 1, convMode: 3, effort: 4, deepThink: 5, levels: [3, 4, 5], extraParams: { total_window_size: "256000" } };
  const body = buildChatBody("你好", entry, { effortLevel: 3, think: true });
  eq(body.option.conversation_init_ext.model_item_key, "5", "init_ext key");
  eq(body.option.model_config.model_item_key, "5", "model_config key");
  eq(body.option.aggregate_params.model_item_key, "5", "aggregate key");
  eq(body.option.model_config.reasoning_effort, 3, "model_config 档位是数字");
  eq(body.option.conversation_init_ext.reasoning_effort, "3", "init_ext 档位是字符串");
  eq(body.option.aggregate_params.reasoning_effort, "3", "aggregate 档位是字符串");
  eq(body.option.agent_mode, 1, "agent_mode");
  eq(body.option.conversation_mode, 3, "conversation_mode");
  eq(body.messages[0].content_block[0].content.text_block.text, "你好", "单文本块");
  eq(body.option.need_create_conversation, true, "首轮创建会话");
});

ok("buildChatBody：带 conversationId 时复用会话、不再创建新会话", () => {
  const entry = { id: "doubao", key: "0", name: "快速", modeId: "1", agentMode: 2, convMode: 1, effort: 3, deepThink: 0, levels: [3, 4, 5] };
  const body = buildChatBody("续聊", entry, { conversationId: "conv-123", think: false });
  eq(body.client_meta.conversation_id, "conv-123", "复用会话 id");
  eq(body.option.need_create_conversation, false, "不重复创建会话");
  eq(body.option.need_deep_think, 0, "普通对话关思考");
});

ok("buildQuery：默认拼装含设备指纹；抓到的网页 query 优先且不重放易变签名", () => {
  const identity = { deviceId: "7000000000000001", fp: "verify_7000000000000001", webId: "8000000000000000001", clientVersion: "2.35.12", chromiumVersion: "147.0.7727.149" };
  const q = new URLSearchParams(buildQuery(identity, { msToken: "mt-1" }));
  eq(q.get("device_id"), "7000000000000001", "device_id");
  eq(q.get("fp"), "verify_7000000000000001", "fp");
  eq(q.get("msToken"), "mt-1", "msToken");
  assert(q.get("web_tab_id") && q.get("web_tab_id") !== "", "web_tab_id 每次生成");
  const fingerprinted = { ...identity, query: { aid: "582478", device_id: "7000000000000009", fp: "verify_7000000000000009", web_id: "8", a_bogus: "must-drop", msToken: "must-drop" } };
  const q2 = new URLSearchParams(buildQuery(fingerprinted, { msToken: "mt-2" }));
  eq(q2.get("device_id"), "7000000000000009", "网页 query 的设备号优先");
  eq(q2.get("a_bogus"), null, "不重放 a_bogus");
  eq(q2.get("msToken"), "mt-2", "msToken 用当前值");
});

ok("thinkingLevelMap：按模型自己的档位声明，不提供不存在的档位", () => {
  const doubao = thinkingLevelMap({ levels: [3, 4, 5] });
  eq(doubao.reasoning, true, "支持思考");
  eq(doubao.thinkingLevelMap.low, "low", "low");
  eq(doubao.thinkingLevelMap.medium, "medium", "medium");
  eq(doubao.thinkingLevelMap.high, "high", "high");
  eq(doubao.thinkingLevelMap.xhigh, null, "无极高档");
  const glm = thinkingLevelMap({ levels: [3, 5, 7] });
  eq(glm.thinkingLevelMap.low, "low", "GLM low");
  eq(glm.thinkingLevelMap.medium, null, "GLM 没有中档");
  eq(glm.thinkingLevelMap.high, "high", "GLM high");
  eq(glm.thinkingLevelMap.xhigh, null, "GLM 没有极高档");
  eq(glm.thinkingLevelMap.max, "max", "GLM 最高档");
});

// —— 3. SSE 解析 ——
function frame(event, data) {
  return `id: x\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}
function textBlock(id, parentId, text) {
  return { block_type: 10000, block_id: id, parent_id: parentId, content: { text_block: { text } } };
}

ok("parseFrames：三行帧（id/event/data）与多行 data 拼接", () => {
  const frames = [...parseFrames('id: 1\nevent: SSE_ACK\ndata: {"ack_client_meta":{"conversation_id":"c1"}}\n\n')];
  eq(frames.length, 1, "一帧");
  eq(frames[0].event, "SSE_ACK", "事件名");
  eq(JSON.parse(frames[0].data).ack_client_meta.conversation_id, "c1", "data 可解析");
});

ok("createTextTracker：10040 思考头 → 其 10000 子块归为 reasoning；CHUNK_DELTA 归到最近声明块", () => {
  const tracker = createTextTracker();
  const header = { block_type: 10040, block_id: "th-1" };
  const think = tracker.absorb("STREAM_MSG_NOTIFY", { message: { content: { content_block: [header] } } });
  eq(think, [], "思考头没有正文");
  eq(tracker.kind, "reasoning", "当前块是思考");
  const child = tracker.absorb("STREAM_CHUNK", { patch_op: [{ patch_object: 1, patch_value: { content_block: [textBlock("tb-1", "th-1", "思考正文")] } }] });
  eq(child, [{ kind: "reasoning", text: "思考正文" }], "思考子块");
  const answer = tracker.absorb("STREAM_CHUNK", { patch_op: [{ patch_object: 1, patch_value: { content_block: [textBlock("tb-2", "", "回答正文")] } }] });
  eq(answer, [{ kind: "answer", text: "回答正文" }], "回答正文块");
  const delta = tracker.absorb("CHUNK_DELTA", { text: "增量" });
  eq(delta, [{ kind: "answer", text: "增量" }], "增量归到最近回答块");
  // patch_object=111（语音镜像）必须忽略
  const tts = tracker.absorb("STREAM_CHUNK", { patch_op: [{ patch_object: 111, patch_value: { content_block: [textBlock("tb-3", "", "语音镜像")] } }] });
  eq(tts, [], "忽略语音镜像");
});

// —— 4. 工具模拟 ——
ok("createToolCallStream：把 [TOOL_CALL] 标记翻译成单个 tool-call 分片（id/name/arguments 齐全）", () => {
  const tools = [{ name: "bash", description: "run", parameters: { type: "object" } }];
  const stream = createToolCallStream({ tools });
  const out = [];
  for (const piece of stream.feed('先读一下文件 [TOOL_CALL]{"name":"bash","arguments":{"command":"ls"}}[/TOOL_CALL] 完成')) out.push(piece);
  for (const piece of stream.end()) out.push(piece);
  const text = out.filter((p) => p.type === "text").map((p) => p.text).join("");
  eq(text, "先读一下文件  完成", "标记之外是普通文本");
  assert(stream.hasCalls === true, "应识别出工具调用");
  const calls = out.filter((p) => p.type === "tool-call");
  eq(calls.length, 1, "一次调用只发一个分片（参数本来就完整，拆片只会丢字段）");
  eq(calls[0].index, 0, "index 从 0 连续编号");
  assert(typeof calls[0].id === "string" && calls[0].id.startsWith("call_doubao_"), "带 id");
  eq(calls[0].name, "bash", "工具名");
  eq(JSON.parse(calls[0].arguments).command, "ls", "参数 JSON");
  // 分片之间不能夹着空的 tool-call 头（那会让下游把 id/name 覆盖成 undefined）
  eq(out.filter((p) => p.type === "block-start" || p.type === "tool-call-delta" || p.type === "block-end").length, 0, "不再发旧的分片头");
});

ok("createToolCallStream：两次调用 index 递增", () => {
  const tools = [{ name: "bash", description: "run", parameters: { type: "object" } }];
  const stream = createToolCallStream({ tools });
  const out = [
    ...stream.feed('[TOOL_CALL]{"name":"bash","arguments":{"command":"ls"}}[/TOOL_CALL]'),
    ...stream.feed('[TOOL_CALL]{"name":"bash","arguments":{"command":"pwd"}}[/TOOL_CALL]'),
    ...stream.end(),
  ];
  const calls = out.filter((p) => p.type === "tool-call");
  eq(calls.length, 2, "两次调用");
  eq(calls.map((c) => c.index), [0, 1], "index 0、1");
  eq(new Set(calls.map((c) => c.id)).size, 2, "id 各不相同");
});

ok("createToolCallStream：标记跨分片到达也不丢（流式切在标记中间）", () => {
  const tools = [{ name: "bash", description: "run", parameters: { type: "object" } }];
  const stream = createToolCallStream({ tools });
  const full = '前言 [TOOL_CALL]{"name":"bash","arguments":{"command":"ls"}}[/TOOL_CALL] 后语';
  // 逐字符喂，最坏情况就是标记被切开
  const out = [];
  for (const ch of full) out.push(...stream.feed(ch));
  out.push(...stream.end());
  eq(out.filter((p) => p.type === "text").map((p) => p.text).join(""), "前言  后语", "文本完整");
  const calls = out.filter((p) => p.type === "tool-call");
  eq(calls.length, 1, "调用仍被识别");
  eq(calls[0].name, "bash", "工具名");
});

ok("createToolCallStream：未声明工具名 / 未闭合标记都按纯文本降级，不丢内容", () => {
  const tools = [{ name: "bash", description: "run", parameters: { type: "object" } }];
  const s1 = createToolCallStream({ tools });
  const out1 = [...s1.feed('[TOOL_CALL]{"name":"evil","arguments":{}}[/TOOL_CALL]'), ...s1.end()];
  assert(s1.hasCalls === false, "未声明工具不产生调用");
  eq(out1.map((p) => p.text ?? "").join(""), '[TOOL_CALL]{"name":"evil","arguments":{}}[/TOOL_CALL]', "原文透出");
  const s2 = createToolCallStream({ tools });
  const out2 = [...s2.feed('[TOOL_CALL]{"name":"bash",'), ...s2.end()];
  eq(out2.map((p) => p.text ?? "").join(""), '[TOOL_CALL]{"name":"bash",', "未闭合标记不丢");
});

ok("flattenMessages：工具往返消息按 [Tool result] / 标记还原，带工具说明", () => {
  const messages = [
    { role: "system", content: "系统" },
    { role: "user", content: [{ type: "text", text: "列目录" }] },
    { role: "assistant", content: "", tool_calls: [{ function: { name: "bash", arguments: '{"command":"ls"}' } }] },
    { role: "tool", name: "bash", content: "a.txt" },
  ];
  const prompt = flattenMessages(messages, { tools: [{ name: "bash", description: "run", parameters: { type: "object" } }] });
  assert(prompt.includes("[System]\n系统"), "含 System");
  assert(prompt.includes("[User]\n列目录"), "含 User");
  assert(prompt.includes('[TOOL_CALL]{"name":"bash","arguments":{"command":"ls"}}[/TOOL_CALL]'), "历史工具调用还原");
  assert(prompt.includes("[Tool result: bash]\na.txt"), "工具结果");
  assert(prompt.includes("TOOL DEFINITIONS"), "附工具说明");
});

ok("flattenMessages：图片输入降级成文字提示，不把 base64 塞给上游", () => {
  const prompt = flattenMessages([{ role: "user", content: [{ type: "text", text: "看图" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }]);
  assert(!prompt.includes("base64"), "不含 base64");
  assert(prompt.includes("图片输入暂不支持"), "明确提示");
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
      console.error(`  ✗ ${label}\n      ${e?.message ?? e}`);
    }
  }
  console.log(`\nverify-doubao-protocol: ${passed} 通过 / ${failed} 失败  [src=${SRC}]`);
  fs.rmSync(stubDir, { recursive: true, force: true });
  process.exit(failed === 0 ? 0 : 1);
})();
