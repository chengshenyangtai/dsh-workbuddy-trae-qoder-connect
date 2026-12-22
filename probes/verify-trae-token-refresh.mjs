/**
 * Trae token 自动续期（2026-12-21）：快照过期后插件用 refreshToken 自己换新 token，
 * 不再要求用户装 Trae App 重新导出。离线：fetch 打桩、宿主包全部打桩。
 *
 * 钉住三件事：
 *  1. 过期 + 有 refreshToken ⇒ 续期并把**轮换后的** refreshToken 原子写回文件；
 *  2. 并发 resolve() 只刷新一次（轮换后旧值作废，第二次刷新必失败）；
 *  3. 续期失败不改文件，照旧报「已过期」。
 *
 * 反向验证：删掉 `refreshing ??=` 去重【2】必须变红；锁内不重读文件【5】必须变红。
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "trae-refresh-"));
const stub = join(dir, "stub.mjs");
writeFileSync(stub, [
  "import { writeFileSync } from 'node:fs';",
  "const p = new Proxy(function () {}, { get: (_, k) => (k === 'then' ? undefined : p), apply: () => p, construct: () => p });",
  "export default p;",
  "export const createProvider = p, openAICompletionsApi = p, PiAiAdapter = p, resolveRetryPolicy = p, resolveDshHome = () => '/nonexistent';",
  "export async function withFileLock(file, op) { await globalThis.beforeLock?.(file); return op(); }",
  "export async function writeFileAtomic(file, data, opts) { writeFileSync(file, data, opts); }",
  "",
].join("\n"));
const loader = join(dir, "loader.mjs");
writeFileSync(loader, `export async function resolve(s, c, n) { return /^@(deepseek-ai|earendil-works)\\//.test(s) ? { url: ${JSON.stringify(pathToFileURL(stub).href)}, shortCircuit: true } : n(s, c); }\n`);
register(pathToFileURL(loader).href, import.meta.url);

const { createCredentialStore } = await import(pathToFileURL(join(here, "..", "lib", "providers", "trae", "index.js")).href);

const jwt = (expSec) => `h.${Buffer.from(JSON.stringify({ exp: expSec })).toString("base64url")}.s`;
const now = Math.floor(Date.now() / 1000);
const file = join(dir, "trae.json");
const seed = { token: jwt(now - 60), refreshToken: "rt-old", userId: "42", host: "https://api.example" };
const store = createCredentialStore({ config: () => ({ credentialFile: file }), logger: { warn() {} } });

let pass = 0;
const check = async (name, fn) => { await fn(); pass += 1; console.log(`  ✓ ${name}`); };

try {
  await check("【1】过期 ⇒ 续期并写回轮换后的 refreshToken", async () => {
    writeFileSync(file, JSON.stringify(seed));
    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ Result: { Token: jwt(now + 86400), RefreshToken: "rt-new", TokenExpireAt: (now + 86400) * 1000 } }));
    };
    const cred = await store.resolve();
    assert.equal(cred.token, jwt(now + 86400));
    assert.equal(calls[0].url, "https://api.example/cloudide/api/v3/trae/oauth/ExchangeToken");
    assert.deepEqual(calls[0].body, { ClientID: "ono9krqynydwx5", RefreshToken: "rt-old", ClientSecret: "-", UserID: "42" });
    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(saved.refreshToken, "rt-new");
    assert.equal(saved.token, cred.token);
  });

  await check("【2】并发 resolve() 只刷新一次", async () => {
    writeFileSync(file, JSON.stringify(seed));
    let n = 0;
    globalThis.fetch = async () => {
      n += 1;
      await new Promise((r) => setTimeout(r, 20));
      return new Response(JSON.stringify({ Result: { Token: jwt(now + 86400), RefreshToken: `rt-${n}` } }));
    };
    await Promise.all([store.resolve(), store.resolve(), store.resolve()]);
    assert.equal(n, 1);
  });

  await check("【3】续期失败 ⇒ 文件不动，照旧报过期", async () => {
    writeFileSync(file, JSON.stringify(seed));
    globalThis.fetch = async () => new Response(JSON.stringify({ ResponseMetadata: { Error: { Message: "refresh token is invalid" } } }), { status: 400 });
    await assert.rejects(store.resolve(), /过期/u);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), seed);
  });

  await check("【5】等锁期间别的进程已续期 ⇒ 用它的结果，不拿作废的旧 refreshToken 再刷", async () => {
    writeFileSync(file, JSON.stringify(seed));
    const fresh = { ...seed, token: jwt(now + 86400), refreshToken: "rt-other-process" };
    globalThis.beforeLock = () => writeFileSync(file, JSON.stringify(fresh));
    let n = 0;
    globalThis.fetch = async () => { n += 1; throw new Error("不该刷新"); };
    try {
      assert.equal((await store.resolve()).token, fresh.token);
      assert.equal(n, 0, "拿作废的旧 refreshToken 又刷了一次");
    } finally {
      globalThis.beforeLock = undefined;
    }
  });

  await check("【4】未过期 ⇒ 不打网络", async () => {
    writeFileSync(file, JSON.stringify({ ...seed, token: jwt(now + 86400) }));
    globalThis.fetch = async () => { throw new Error("不该刷新"); };
    await store.resolve();
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${pass} 通过`);
