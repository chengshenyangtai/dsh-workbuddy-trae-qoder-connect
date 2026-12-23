#!/usr/bin/env node
/**
 * doubao-login.mjs —— 豆包账号（doubao.com 免费额度）的登录脚本。
 *
 * 流程：拉起本机 Chromium（Chrome / Edge / Chromium / Brave）的独立 profile，
 * 打开 https://www.doubao.com/chat/ ，用户用抖音 APP 扫码（豆包 APP 扫码不行），
 * 登录成功后：
 *   1. 通过 CDP `Storage.getCookies` 取回豆包域名的 Cookie 会话；
 *   2. 监听页面自己发出的 `/chat/completion` 或 `brief_list` 等请求，抓取网页请求指纹
 *      （User-Agent / Referer / sec-ch-ua / 完整 query 参数，里面含豆包为本次登录
 *      生成的 device_id / fp / web_id），保证之后插件发出的请求与浏览器身份一致；
 *   3. 写入 `$DSH_HOME/connect-auth/doubao.json`（0600）；
 *   4. 立刻用这份凭据请求一次 `brief_list` 校验会话，模型目录由插件刷新并缓存。
 *
 * 用法：
 *   node scripts/doubao-login.mjs               # 启动浏览器扫码登录
 *   node scripts/doubao-login.mjs --check       # 只检查当前凭据状态，不登录
 *   node scripts/doubao-login.mjs --dir DIR     # 自定义输出目录（默认 ~/.dsh/connect-auth）
 *   node scripts/doubao-login.mjs --browser <path>  # 指定 Chromium 可执行文件
 *   node scripts/doubao-login.mjs --port 9444   # 换一个调试端口（9333 被占用时）
 *
 * 环境变量：`DSH_DOUBAO_BROWSER` 指定浏览器，`DSH_DOUBAO_TIMEOUT_MS` 覆盖登录等待超时。
 *
 * ## 关于设备指纹（device_id / fp）
 *
 * 豆包按 `device_id`（`fp = verify_<device_id>`）把请求绑定到账号见过的设备，随机生成的
 * 会被 `710022004` 拒绝。所以本脚本按下面的顺序取，**尽量不自己编**：
 *   1. 登录用的这个浏览器页面自己发出的 API 请求里的 `device_id`（最可靠：与 cookie 同源）；
 *   2. 本机已登录过的豆包桌面客户端 `Local State` 的 `aha.device.device_id`；
 *   3. 都没有则停止，不覆盖原凭据。
 *
 * 说明：脚本不会打印任何 cookie 值，也不把明文凭据写到 stdout；凭据只写进 0600 文件。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";

const HOME = os.homedir();
const DSH_HOME = process.env.DSH_HOME?.trim() || path.join(HOME, ".dsh");
const DEFAULT_OUT = path.join(DSH_HOME, "connect-auth", "doubao.json");
const PROFILE_DIR = path.join(DSH_HOME, "doubao-browser-profile");
const LOGIN_URL = "https://www.doubao.com/chat/";
const BROWSER_ENV = "DSH_DOUBAO_BROWSER";
const DOUBAO_DOMAIN = /(^|\.)doubao\.com$/i;
const LOGIN_TIMEOUT_MS = Number(process.env.DSH_DOUBAO_TIMEOUT_MS) > 0
  ? Number(process.env.DSH_DOUBAO_TIMEOUT_MS)
  : 300000;

const args = process.argv.slice(2);
const checkOnly = args.includes("--check");
const dirIndex = args.indexOf("--dir");
const outPath = dirIndex !== -1 && typeof args[dirIndex + 1] === "string"
  ? path.resolve(args[dirIndex + 1])
  : DEFAULT_OUT;
const portIndex = args.indexOf("--port");
const debugPort = portIndex !== -1 && Number(args[portIndex + 1]) > 0 ? Number(args[portIndex + 1]) : 9333;
const browserIndex = args.indexOf("--browser");
const explicitBrowser = browserIndex !== -1 && typeof args[browserIndex + 1] === "string"
  ? args[browserIndex + 1]
  : process.env[BROWSER_ENV]?.trim() || undefined;

function log(...parts) {
  process.stdout.write(`${parts.join(" ")}\n`);
}

/** 读取 `--check` 的简单状态。 */
async function runCheck() {
  if (!fs.existsSync(outPath)) {
    log(`未登录：找不到凭据文件 ${outPath}`);
    log("运行 `node scripts/doubao-login.mjs` 扫码登录后会自动写入。");
    process.exitCode = 1;
    return;
  }
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(outPath, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    log(`凭据文件无法解析：${error.message}`);
    process.exitCode = 1;
    return;
  }
  const cookies = typeof doc?.cookies === "string" ? doc.cookies : "";
  const deviceId = typeof doc?.identity?.deviceId === "string" ? doc.identity.deviceId : "";
  log(`凭据文件：${outPath}`);
  log(`cookies  : ${cookies === "" ? "缺失" : `${cookies.split(";").filter((s) => s.trim() !== "").length} 条（不显示值）`}`);
  log(`deviceId : ${deviceId === "" ? "缺失" : `${deviceId.slice(0, 4)}…（已脱敏）`}`);
  log(`账号     : ${typeof doc?.account?.name === "string" ? doc.account.name : "未记录"}`);
  log(`保存时间 : ${typeof doc?.savedAt === "string" ? doc.savedAt : "未记录"}`);
  if (cookies === "" || deviceId === "") process.exitCode = 1;
}

/** 平台候选浏览器路径。 */
function browserCandidates() {
  const candidates = [];
  if (explicitBrowser !== undefined && explicitBrowser !== "") candidates.push(explicitBrowser);
  if (process.platform === "darwin") {
    const bundles = [
      "Google Chrome.app",
      "Google Chrome Beta.app",
      "Google Chrome Canary.app",
      "Chromium.app",
      "Microsoft Edge.app",
      "Brave Browser.app",
    ];
    for (const bundle of bundles) {
      for (const root of ["/Applications", path.join(HOME, "Applications")]) {
        const app = path.join(root, bundle);
        const plist = path.join(app, "Contents", "Info.plist");
        if (!fs.existsSync(plist)) continue;
        const r = spawnSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleExecutable", plist], { encoding: "utf8", timeout: 5000 });
        const exe = (r.stdout ?? "").trim();
        if (r.status === 0 && exe !== "") candidates.push(path.join(app, "Contents", "MacOS", exe));
      }
    }
  } else if (process.platform === "win32") {
    for (const root of [process.env.LOCALAPPDATA, process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(Boolean)) {
      for (const rel of [["Google", "Chrome", "Application", "chrome.exe"], ["Microsoft", "Edge", "Application", "msedge.exe"]]) {
        candidates.push(path.join(root, ...rel));
      }
    }
  } else {
    for (const bin of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"]) {
      candidates.push(bin);
    }
  }
  return candidates;
}

function findBrowser() {
  for (const candidate of browserCandidates()) {
    if (candidate.includes(path.sep)) {
      if (fs.existsSync(candidate)) return candidate;
    } else {
      const r = spawnSync("which", [candidate], { encoding: "utf8" });
      const resolved = (r.stdout ?? "").trim();
      if (r.status === 0 && resolved !== "") return resolved;
    }
  }
  return undefined;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForDevtools(port, deadline) {
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) {
        const body = await response.json();
        if (typeof body.webSocketDebuggerUrl === "string") return body.webSocketDebuggerUrl;
      }
    } catch { /* not up yet */ }
    await sleep(400);
  }
  return undefined;
}

function terminate(child) {
  if (child === undefined) return;
  if (process.platform === "darwin") {

    try { child.kill("SIGTERM"); } catch { /* ignore */ }
    return;
  }
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    try { spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" }); } catch { /* ignore */ }
    return;
  }
  try { child.kill("SIGTERM"); } catch { /* ignore */ }
}

function openSocket(url) {
  const Ctor = globalThis.WebSocket;
  return Ctor === undefined ? undefined : new Ctor(url);
}

/** 通过 CDP 读取全部 cookie。 */
async function readCookies(wsUrl, timeoutMs = 15000) {
  const socket = openSocket(wsUrl);
  if (socket === undefined) throw new Error("当前 Node 没有内置 WebSocket");
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { socket.close(); } catch { /* ignore */ }
      reject(new Error("CDP 读取 cookie 超时"));
    }, timeoutMs);
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({ id: 1, method: "Storage.getCookies", params: {} }));
    });
    socket.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("CDP socket 错误"));
    });
    socket.addEventListener("message", (event) => {
      const data = event?.data;
      if (typeof data !== "string") return;
      let message;
      try { message = JSON.parse(data); } catch { return; }
      if (message.id !== 1) return;
      clearTimeout(timer);
      try { socket.close(); } catch { /* ignore */ }
      if (message.error !== undefined) {
        reject(new Error(String(message.error.message ?? "CDP 错误")));
        return;
      }
      resolve(Array.isArray(message.result?.cookies) ? message.result.cookies : []);
    });
  });
}

function pickPairs(cookies) {
  const pairs = new Map();
  for (const cookie of cookies) {
    const name = cookie?.name;
    const value = cookie?.value;
    const domain = cookie?.domain;
    if (typeof name !== "string" || typeof value !== "string" || value === "") continue;
    if (typeof domain !== "string" || !DOUBAO_DOMAIN.test(domain.replace(/^\./, ""))) continue;
    if (!pairs.has(name)) pairs.set(name, value);
  }
  return pairs;
}

/**
 * 找到豆包页面 target 的调试 socket。
 *
 * ⚠️ **不能用 `/json/version` 那个浏览器级 socket 抓指纹**：它是 browser target，
 * 只支持 `Storage.*` 之类的全局命令，`Network.requestWillBeSent` / `Page.reload`
 * 都是**页面级**域 —— 在浏览器级 socket 上发 `Network.enable` 收不到任何请求事件，
 * 指纹会永远抓不到（而且不报错，只是超时返回 undefined）。
 */
async function pageSocketUrl(port, deadline) {
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) });
      if (response.ok) {
        const targets = await response.json();
        const page = Array.isArray(targets)
          ? targets.find((t) => t?.type === "page" && typeof t?.url === "string" && t.url.includes("doubao.com"))
          : undefined;
        if (typeof page?.webSocketDebuggerUrl === "string") return page.webSocketDebuggerUrl;
      }
    } catch { /* 浏览器还在启动 */ }
    await sleep(400);
  }
  return undefined;
}

/**
 * 抓一帧页面自己发出的豆包 API 请求的指纹。
 *
 * 只监听 `www.doubao.com` 的同源请求，要求带 `aid`（api 调用形状），把
 * UA / Referer / sec-ch-ua / query（去掉易变的 msToken/web_tab_id/a_bogus）存下来。
 * 监听期间让页面重新加载一次 `/chat/`，确保至少有一个 API 请求经过。
 */
async function captureFingerprint(port, timeoutMs = 10000) {
  const wsUrl = await pageSocketUrl(port, Date.now() + Math.min(timeoutMs, 5000));
  if (wsUrl === undefined) return undefined;
  const socket = openSocket(wsUrl);
  if (socket === undefined) return undefined;
  return await new Promise((resolve) => {
    const NET_VOLATILE = new Set(["mstoken", "ms_token", "a_bogus", "x-bogus", "_signature", "web_tab_id"]);
    let settled = false;
    let nextId = 1;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* ignore */ }
      resolve(value);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    socket.addEventListener("error", () => finish(undefined));
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({ id: nextId++, method: "Network.enable" }));
      // 重新加载页面，触发豆包自己的 API 请求
      socket.send(JSON.stringify({ id: nextId++, method: "Page.enable" }));
      socket.send(JSON.stringify({ id: nextId++, method: "Page.reload", params: { ignoreCache: false } }));
    });
    socket.addEventListener("message", (event) => {
      const data = event?.data;
      if (typeof data !== "string") return;
      let message;
      try { message = JSON.parse(data); } catch { return; }
      if (message.method !== "Network.requestWillBeSent") return;
      const request = message.params?.request;
      if (request === undefined || typeof request.url !== "string") return;
      let parsed;
      try { parsed = new URL(request.url); } catch { return; }
      if (parsed.hostname !== "www.doubao.com") return;
      const query = {};
      for (const [key, value] of parsed.searchParams.entries()) {
        if (key === "" || value === "") continue;
        if (NET_VOLATILE.has(key.toLowerCase())) continue;
        query[key] = value;
      }
      // 必须带 aid 才算豆包 API 调用（图片/静态资源不会带）
      if (!query.aid || !(query.device_id || query.deviceId)) return;
      const headers = request.headers ?? {};
      const userAgent = headers["User-Agent"] ?? headers["user-agent"] ?? "";
      if (userAgent === "") return;
      const referer = headers.Referer ?? headers.referer ?? `${parsed.origin}/chat/`;
      const secChUa = headers["sec-ch-ua"] ?? headers["Sec-CH-UA"];
      finish({
        userAgent,
        referer,
        ...(typeof secChUa === "string" && secChUa !== "" ? { secChUa } : {}),
        query,
      });
    });
  });
}

async function runLogin() {
  const browser = findBrowser();
  if (browser === undefined) {
    log("没有找到 Chrome / Edge / Chromium / Brave。请安装其中之一或用 --browser 指定可执行文件路径。");
    process.exitCode = 1;
    return;
  }
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const port = debugPort;
  const child = spawn(browser, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${PROFILE_DIR}`,
    "--new-window",
    "--start-maximized",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate",
    LOGIN_URL,
  ], { stdio: "ignore" });
  try {
    log("正在启动独立浏览器窗口…");
    log("登录完成后脚本会自动继续，无需手动关闭窗口。");
    const deadline = Date.now() + LOGIN_TIMEOUT_MS;
    const wsUrl = await waitForDevtools(port, Math.min(deadline, Date.now() + 20000));
    if (wsUrl === undefined) {
      log(`浏览器调试端口 ${port} 没有启动（可能被占用或被其他实例锁住）。`);
      process.exitCode = 1;
      return;
    }
    if (process.platform === "darwin" && child.pid) {
      const result = spawnSync("/usr/bin/osascript", ["-l", "JavaScript", "-e",
        `ObjC.import("AppKit"); const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${child.pid}); app.unhide; app.activateWithOptions(3);`],
        { encoding: "utf8", timeout: 4000 });
      if (result.stdout?.trim() !== "true") log("未能确认窗口已置前，请在程序坞选择独立的 Chrome 窗口。");
    }
    log("请在Doubao CN页面点击「登录」，按页面提示完成登录。");
    let lastNote = 0;
    while (Date.now() < deadline) {
      let cookies = [];
      try {
        cookies = await readCookies(wsUrl);
      } catch {
        await sleep(1500);
        continue;
      }
      const pairs = pickPairs(cookies);
      const sessionId = pairs.get("sessionid");
      if (sessionId !== undefined) {
        // 核心 cookie 齐不齐：sessionid + uid_tt/sid_tt（分阶段写入，等一两秒）
        const core = ["sessionid", "sessionid_ss", "sid_tt", "uid_tt"];
        if (core.some((name) => !pairs.has(name))) {
          if (Date.now() - lastNote > 5000) {
            lastNote = Date.now();
            log("检测到登录中，等待核心 cookie 补齐…");
          }
          await sleep(1200);
          continue;
        }
        log(`已取到登录态（${pairs.size} 条 cookie，不显示内容）。`);
        // 抓网页请求指纹（device_id / fp / web_id 等都在 query 里）
        let fingerprint;
        try {
          // 等页面重新加载后发出 API 请求；超时后检查本机客户端
          fingerprint = await captureFingerprint(port, 10000);
        } catch { /* ignore */ }
        if (fingerprint === undefined) {
          log("提示：没抓到网页请求指纹（device_id/fp），将改用本机Doubao CN客户端的设备号。");
        } else {
          log("已记录网页请求指纹（UA / Referer / device_id）。");
        }
        await finishLogin(pairs, fingerprint);
        return;
      }
      if (Date.now() - lastNote > 10000) {
        lastNote = Date.now();
        log("…等待扫码登录（浏览器窗口打开着即可）");
      }
      await sleep(2000);
    }
    log("等待登录超时，请重试。");
    process.exitCode = 1;
  } finally {
    terminate(child);
  }
}

/** 解析设备号：优先页面指纹的 query.device_id，其次本机豆包客户端 Local State。 */
function resolveDeviceIdentity(fingerprint) {
  const fromQuery = fingerprint?.query?.device_id ?? fingerprint?.query?.deviceId;
  const queryDevice = typeof fromQuery === "string" && fromQuery.trim() !== "" ? fromQuery.trim() : undefined;
  const local = readDesktopDeviceId();
  const deviceId = queryDevice ?? local.deviceId;
  if (!deviceId) return undefined;
  const deviceSource = queryDevice ? "browser" : "desktop";
  const fp = typeof fingerprint?.query?.fp === "string" && fingerprint.query.fp !== ""
    ? fingerprint.query.fp
    : `verify_${deviceId}`;
  const webId = typeof fingerprint?.query?.web_id === "string" && fingerprint.query.web_id !== ""
    ? fingerprint.query.web_id
    : deviceId;
  return {
    deviceId,
    fp,
    webId,
    clientVersion: local.clientVersion,
    chromiumVersion: local.chromiumVersion,
    ...(fingerprint?.userAgent ? { userAgent: fingerprint.userAgent } : {}),
    ...(fingerprint?.referer ? { referer: fingerprint.referer } : {}),
    ...(fingerprint?.secChUa ? { secChUa: fingerprint.secChUa } : {}),
    ...(fingerprint?.query && Object.keys(fingerprint.query).length > 0 ? { query: fingerprint.query } : {}),
    deviceSource,
  };
}

/**
 * 本机豆包桌面客户端（Electron）的 device_id：`Local State` 的 `aha.device.device_id`。
 * 没有安装客户端时返回空对象（不影响浏览器登录）。
 */
function readDesktopDeviceId() {
  const candidates = [];
  if (process.platform === "darwin") {
    const support = path.join(HOME, "Library", "Application Support");
    candidates.push(path.join(support, "Doubao", "User Data", "Local State"));
    candidates.push(path.join(support, "doubao", "User Data", "Local State"));
    candidates.push(path.join(support, "Doubao", "Local State"));
  } else if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA ?? path.join(HOME, "AppData", "Local");
    candidates.push(path.join(local, "Doubao", "User Data", "Local State"));
  } else {
    candidates.push(path.join(HOME, ".config", "doubao", "Local State"));
  }
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
      const deviceId = parsed?.aha?.device?.device_id;
      if (typeof deviceId === "string" && deviceId !== "") {
        return {
          deviceId,
          clientVersion: undefined,
          chromiumVersion: undefined,
        };
      }
    } catch { /* try next */ }
  }
  return {};
}

async function finishLogin(pairs, fingerprint) {
  const identity = resolveDeviceIdentity(fingerprint);
  if (!identity) {
    log("未获取到Doubao CN设备信息，已保留原凭据。请重新登录并刷新Doubao CN页面。");
    process.exitCode = 1;
    return;
  }
  const cookieHeader = [...pairs.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
  const { deviceSource, ...identityFields } = identity;
  const doc = {
    cookies: cookieHeader,
    identity: identityFields,
    account: undefined,
    savedAt: new Date().toISOString(),
  };
  if (deviceSource === "desktop") {
    log("设备号取自本机Doubao CN桌面客户端（Local State）。");
  } else {
    log("设备号取自登录浏览器页面自己的请求指纹（与 cookie 同源，最稳）。");
  }
  // 可选：尝试查账号昵称（best effort，失败不影响登录）
  try {
    const q = buildCheckQuery(identity);
    const response = await fetch(`https://www.doubao.com/alice/slot/action_bar_v3/brief_list?${q}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/plain, */*",
        "Agw-Js-Conv": "str",
        "User-Agent": identity.userAgent ?? `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/2.35.12`,
        Origin: "https://www.doubao.com",
        Referer: "https://www.doubao.com/chat/",
        Cookie: cookieHeader,
      },
      body: JSON.stringify({ bot_id: "7338286299411103781", language_code: "zh" }),
      signal: AbortSignal.timeout(15000),
    });
    const json = await response.json().catch(() => undefined);
    const code = Number(json?.code);
    const hasRows = Array.isArray(json?.data?.model_list?.item_list) && json.data.model_list.item_list.length > 0;
    // 只有真的拿到模型行才算通过 —— HTTP 200 也可能回一个没有模型的空壳文档。
    if (response.ok && (code === 0 || Number.isNaN(code) || code === 10000) && hasRows) {
      log(`会话校验通过：brief_list 返回 ${json.data.model_list.item_list.length} 个模型。`);
    } else if (response.ok && (code === 0 || code === 10000) && Array.isArray(json?.data?.entry_list)) {
      log("Doubao CN 返回了功能菜单，未提供模型列表。插件将从聊天页刷新模型目录，登录状态以额度查询和对话为准。");
    } else if (code === 710022004 || code === 710022002) {
      log(`⚠️ 会话校验被风控拦下（${code}）。凭据已保存，但大概率发不出请求；`);
      log("   请到 www.doubao.com 用这个账号正常对话一次（必要时过滑块），再重跑本脚本。");
    } else {
      log(`提示：会话校验未通过（HTTP ${response.status}，code=${json?.code ?? "?"}，模型行 ${hasRows ? "有" : "无"}），凭据仍已保存。`);
    }
  } catch (error) {
    log(`提示：会话校验请求失败（${error.message}），凭据仍已保存。`);
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmp = outPath + "." + randomUUID();
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, outPath);
  log(`凭据已写入：${outPath}`);
  log("插件约 30 秒内自动读到，无需重启 DSH（若刚安装插件需先重启一次）。");
}

function buildCheckQuery(identity) {
  if (identity.query !== undefined && Object.keys(identity.query).length > 0) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(identity.query)) {
      if (["msToken", "web_tab_id", "a_bogus", "x-bogus"].includes(key)) continue;
      if (typeof value === "string" && value !== "") params.set(key, value);
    }
    params.set("web_tab_id", randomUUID());
    return params.toString();
  }
  const params = new URLSearchParams({
    aid: "582478",
    channel: "win",
    client_platform: "pc_client",
    device_platform: "web",
    doubao_device_platform: "web",
    pc_version: identity.clientVersion,
    runtime: "web",
    runtime_version: "3.41.0",
    web_platform: "web",
    language: "zh",
    pkg_type: "release_version",
    real_aid: "582478",
    region: "CN",
    sys_region: "CN",
    samantha_web: "1",
    "use-olympus-account": "1",
    version_code: "20800",
    device_id: identity.deviceId,
    fp: identity.fp,
    web_id: identity.webId,
    web_tab_id: randomUUID(),
    tz_name: "Asia/Shanghai",
    chromium_version: identity.chromiumVersion,
  });
  return params.toString();
}

if (checkOnly) {
  await runCheck();
} else {
  await runLogin();
}
