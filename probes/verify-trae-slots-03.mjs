#!/usr/bin/env node
/**
 * DSH 0.3 适配 + Trae 多账号槽位 —— 确定性验证（不联网、不重启 DSH、不碰 profile）。
 *
 * 覆盖两件事：
 *   1. 0.3 适配的**门槛与接线**：`engines.dsh` 必须覆盖 0.3.0-rc.1（没有它整包被跳过）、
 *      peer/客户端 inject 不再引用已删除的包、客户端设置页改挂 `settings.section`、
 *      bundle 配置页的 key 必须等于包名。
 *   2. Trae 多槽位：槽位 id 规则（`trae` / `trae2…`，不接受 `trae1`）、路由推导、
 *      注册表增删与孤儿收纳、provider/凭据/状态/目录按槽位隔离。
 *
 * 做法与同目录其它 verify-* 一致：provider 的 peer 依赖打包在 asar 里，外部 import 会
 * MODULE_NOT_FOUND —— 把它拷进临时目录、用极小的桩替换那几个 import，被测函数体不动。
 *
 * 用法：node probes/verify-trae-slots-03.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));

let pass = 0;
let fail = 0;
const ok = (label, cond, extra = '') => {
  if (cond) { pass += 1; console.log(`  OK    ${label}${extra ? `   ${extra}` : ''}`); }
  else { fail += 1; console.log(`  FAIL  ${label}${extra ? `   ${extra}` : ''}`); }
};

// ── 1) 注册表规则（直接 import，channel-registry 只依赖 node: 内建） ─────────
console.log('[1] Trae 槽位命名与路由推导');
const registry = await import(pathToFileURL(path.join(REPO, 'lib/channel-registry.js')).href);
const {
  CHANNEL_KINDS, TRAE_PRIMARY_SLOT, TRAE_SLOT_PATTERN, channelOf, isTraeSlotId,
  nextTraeSlotId, readRegistry, traeCheckinPath, traeSlotNumber, traeStatusPath, writeRegistry,
} = registry;

ok('trae 是多实例 kind', CHANNEL_KINDS.trae?.multi === true);
ok('第一个槽位 id 逐字保留为 "trae"', TRAE_PRIMARY_SLOT === 'trae');
ok('接受 trae / trae2 / trae99',
  isTraeSlotId('trae') && isTraeSlotId('trae2') && isTraeSlotId('trae99'));
ok('拒绝 trae1 / trae0 / trae01 / TRAE',
  !isTraeSlotId('trae1') && !isTraeSlotId('trae0') && !isTraeSlotId('trae01') && !isTraeSlotId('TRAE'));
ok('槽位号 trae=1 / trae7=7', traeSlotNumber('trae') === 1 && traeSlotNumber('trae7') === 7);
ok('第一个槽位沿用无编号历史路由',
  traeStatusPath('trae') === '/plugins/dsh-trae-connect/status'
  && traeCheckinPath('trae') === '/plugins/dsh-trae-connect/checkin');
ok('新槽位按号编号',
  traeStatusPath('trae2') === '/plugins/dsh-trae-connect/2/status'
  && traeCheckinPath('trae3') === '/plugins/dsh-trae-connect/3/checkin');
const channel = channelOf({ id: 'trae4', kind: 'trae', displayName: 'Trae D' });
ok('channelOf：槽位 id 即 provider id', channel?.provider === 'trae4' && channel?.id === 'trae4');
ok('channelOf：凭据落点按槽位命名', channel?.credentialHint === 'connect-auth/trae4.json');
ok('channelOf：路由按槽位号', channel?.statusPath === '/plugins/dsh-trae-connect/4/status');
ok('正则本身与 isTraeSlotId 同源', TRAE_SLOT_PATTERN.test('trae6') && !TRAE_SLOT_PATTERN.test('trae6x'));

// ── 2) 注册表行为（临时 DSH_HOME） ─────────────────────────────────────────
console.log('\n[2] 注册表：孤儿收纳 / 增删 / 排序');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-slots-probe-'));
process.env.DSH_HOME = HOME;
fs.mkdirSync(path.join(HOME, 'connect-auth'), { recursive: true });
// 只放一份 trae5 的凭据：没有显式注册表时应当被收纳成槽位
fs.writeFileSync(path.join(HOME, 'connect-auth', 'trae5.json'), '{"token":"x"}');
const orphan = readRegistry();
ok('无注册表时收纳 connect-auth/trae<N>.json', orphan.channels.some((entry) => entry.id === 'trae5'), orphan.channels.map((entry) => entry.id).join(','));
ok('收纳的槽位 kind=trae', orphan.channels.find((entry) => entry.id === 'trae5')?.kind === 'trae');
ok('默认表里仍只有第一个 trae 槽位（不凭空多出空槽位）',
  orphan.channels.filter((entry) => entry.kind === 'trae').length === 2);
ok('nextTraeSlotId 取第一个空号（trae2）', nextTraeSlotId() === 'trae2');

writeRegistry([
  { id: 'trae', kind: 'trae', displayName: 'Trae A' },
  { id: 'trae2', kind: 'trae', displayName: 'Trae B' },
  { id: 'trae1', kind: 'trae', displayName: '非法槽位' },
  { id: 'workbuddy1', kind: 'workbuddy', displayName: 'WB' },
  { id: 'qoder', kind: 'qoder', displayName: 'Q' },
]);
const explicit = readRegistry();
ok('显式注册表被尊重（不再是默认表）', explicit.explicit === true);
const explicitIds = explicit.channels.map((entry) => entry.id);
ok('非法 trae1 被丢弃、其它保留',
  !explicitIds.includes('trae1') && ['trae', 'trae2', 'workbuddy1', 'qoder'].every((id) => explicitIds.includes(id)),
  explicitIds.join(','));
ok('nextTraeSlotId 跳过已用号 → trae3', nextTraeSlotId() === 'trae3');

// ── 3) provider 侧：每槽位独立的凭据/状态/路由 ─────────────────────────────
console.log('\n[3] Trae provider：多槽位隔离');
const SANDBOX = path.join(os.tmpdir(), 'dsh-trae-slots-sandbox');
fs.rmSync(SANDBOX, { recursive: true, force: true });
fs.mkdirSync(SANDBOX, { recursive: true });
fs.writeFileSync(path.join(SANDBOX, 'package.json'), JSON.stringify({ name: 'trae-slots-sandbox', type: 'module', private: true }, null, 1));
for (const rel of fs.readdirSync(path.join(REPO, 'lib/shared')).filter((f) => f.endsWith('.js')).map((f) => `lib/shared/${f}`).concat(['lib/providers/trae/index.js', 'lib/channel-registry.js'])) {
  const dst = path.join(SANDBOX, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(path.join(REPO, rel), dst);
}
const stubs = {
  '@earendil-works/pi-ai': {
    files: {
      'index.js': 'export function createProvider(o){return o;}',
      'api.js': 'export function openAICompletionsApi(){return {id:"stub"};}',
    },
    exports: { '.': './index.js', './api/openai-completions.lazy': './api.js' },
  },
  '@deepseek-ai/dsh-llm-pi-ai': { files: { 'index.js': 'export class PiAiAdapter{constructor(o){this.o=o;}}' }, exports: { '.': './index.js' } },
  '@deepseek-ai/dsh-llm': { files: { 'index.js': 'export function resolveRetryPolicy(_v,label){return {label};}' }, exports: { '.': './index.js' } },
  '@deepseek-ai/dsh-home-paths': {
    files: {
      'index.js': `import { homedir } from "node:os"; import { join } from "node:path";
export function resolveDshHome(){ const c = process.env.DSH_HOME?.trim(); return c === undefined || c === "" ? join(homedir(), ".dsh") : c; }`,
    },
    exports: { '.': './index.js' },
  },
  '@deepseek-ai/schemastery': {
    files: {
      'index.js': `const leaf = { default(){ return leaf; }, description(){ return leaf; }, volatile(){ return leaf; }, array(){ return leaf; }, object(){ return leaf; } };
const z = new Proxy({}, { get: () => () => leaf });
export default z;`,
    },
    exports: { '.': './index.js' },
  },
};
for (const [name, stub] of Object.entries(stubs)) {
  const dir = path.join(SANDBOX, 'node_modules', ...name.split('/'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, type: 'module', exports: stub.exports }, null, 1));
  for (const [file, body] of Object.entries(stub.files)) fs.writeFileSync(path.join(dir, file), `${body}\n`);
}
const trae = await import(pathToFileURL(path.join(SANDBOX, 'lib/providers/trae/index.js')).href);
const { TRAE_PRODUCTS, createCredentialStore, createTraeAccountClient, traeWebStatus } = trae;

const storeA = createCredentialStore({ config: () => ({}), slotId: 'trae' });
const storeB = createCredentialStore({ config: () => ({}), slotId: 'trae2' });
ok('槽位 trae 的凭据落点仍是 connect-auth/trae.json',
  storeA.path() === path.join(HOME, 'connect-auth', 'trae.json'), storeA.path());
ok('槽位 trae2 的凭据落点独立',
  storeB.path() === path.join(HOME, 'connect-auth', 'trae2.json'), storeB.path());
ok('未传 slotId 的旧调用方式仍指向 trae（探针/脚本兼容）',
  createCredentialStore({ config: () => ({}) }).path() === path.join(HOME, 'connect-auth', 'trae.json'));

const credential = { userId: 'u1', account: 'acc', product: TRAE_PRODUCTS.cn, expiresAt: '2030-01-01T00:00:00.000Z' };
const statusDeps = (slotId, name) => ({
  slotId,
  providerId: slotId,
  displayName: name,
  product: () => TRAE_PRODUCTS.cn,
  store: { current: async () => credential, path: () => 'p' },
  catalog: { current: () => [{ id: 'm1', name: 'M1', rate: 0.5 }] },
  account: { fetchCredits: async () => ({ remain: 1 }), fetchCheckinStatus: async () => ({ enable: false }) },
  settings: () => ({ function: 'solo_agent' }),
  credentialFile: () => 'p',
  catalogFile: () => 'c',
});
const docB = await traeWebStatus(statusDeps('trae2', 'Trae B'));
ok('状态文档的 provider = 槽位 id', docB.provider === 'trae2', docB.provider);
ok('状态文档的 slot = 槽位 id', docB.slot === 'trae2', docB.slot);
ok('状态文档的渠道名带上槽位显示名', docB.channel.startsWith('Trae B ·'), docB.channel);
const docA = await traeWebStatus(statusDeps('trae', 'Trae'));
ok('第一个槽位的 provider 仍是 trae', docA.provider === 'trae' && docA.slot === 'trae');

// ── 3b) 签到语义：did_checked_in / 9095 都是「已签」 ───────────────────────
console.log('\n[3b] 签到：did_checked_in 与 9095 都是「已签」，不是失败');
const accountClient = createTraeAccountClient({ logger: { warn: () => {} } });
const checkinCredential = { token: 't', deviceId: 'd', accountBase: 'https://api.trae.cn', product: TRAE_PRODUCTS.cn };
const realFetch = globalThis.fetch;
async function withStubFetch(statusDoc, claimDoc, run) {
  const calls = [];
  globalThis.fetch = async (url) => {
    const target = String(url);
    calls.push(target);
    const body = target.endsWith('/claim') ? claimDoc : statusDoc;
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try { return await run(calls); } finally { globalThis.fetch = realFetch; }
}
const deviceSigned = await withStubFetch(
  { code: 0, enable: true, checked_in: false, did_checked_in: true, credits: 50 },
  { code: 0 },
  async (calls) => ({ result: await accountClient.claimDailyCheckin(checkinCredential), calls: calls.slice() }),
);
ok('did_checked_in=true → already-claimed，且**不打 claim**（少一次上游写请求）',
  deviceSigned.result.state === 'already-claimed' && deviceSigned.calls.length === 1,
  `state=${deviceSigned.result.state} calls=${deviceSigned.calls.length}`);
const raceClaim = await withStubFetch(
  { code: 0, enable: true, checked_in: false, did_checked_in: false },
  { code: 9095, message: '当前设备今日已经签到，请明日再来哦～' },
  async (calls) => ({ result: await accountClient.claimDailyCheckin(checkinCredential), calls: calls.slice() }),
);
ok('claim 回 9095 → already-claimed（并发领取时慢的那个是幂等成功，不是失败）',
  raceClaim.result.state === 'already-claimed' && raceClaim.calls.length === 2,
  `state=${raceClaim.result.state} code=${raceClaim.result.code}`);
const freshClaim = await withStubFetch(
  { code: 0, enable: true, checked_in: false, did_checked_in: false },
  { code: 0 },
  async () => accountClient.claimDailyCheckin(checkinCredential),
);
ok('真·首次领取（claim code 0）→ claimed', freshClaim.state === 'claimed', freshClaim.state);
const panelSrc = fs.readFileSync(path.join(REPO, 'lib', 'panel.js'), 'utf8');
ok('面板把 didCheckedIn 也当作已签（照抄厂商 App 的 signed 判定）',
  /checkin\.didCheckedIn === true/.test(panelSrc));

const traeSrc = fs.readFileSync(path.join(REPO, 'lib/providers/trae/index.js'), 'utf8');
const checks = [
  ['槽位清单来自注册表', /readRegistry\(\)[\s\S]{0,120}kind === TRAE_KIND/],
  ['每个槽位一条 shim（带 providerId）', /createTraeShim\(\{[^}]{0,160}providerId/],
  ['每槽位各自注册 adapter', /registerAdapter\(\[providerId\]/],
  ['每槽位各自的状态文件', /writeState\(providerId,/],
  ['隐藏钩子按 provider id 分派', /externalHidden\(providerId\)/],
  ['路由按槽位推导（不写死常量）', /traeStatusPath\(slotId\)[\s\S]{0,200}traeCheckinPath\(slotId\)/],
  ['apply 逐个槽位启动并隔离失败', /function apply\(ctx, config\)[\s\S]{0,900}startTraeSlot\(ctx, slot, config\)/],
  ['forceRefresh 按渠道 id 分派', /forceRefresh: async \(channelId\)[\s\S]{0,200}handles\.get\(channelId\)/],
];
for (const [label, pattern] of checks) ok(label, pattern.test(traeSrc));

// ── 4) 0.3 门槛与依赖元数据 ────────────────────────────────────────────────
console.log('\n[4] DSH 0.3 门槛与依赖声明');
ok('engines.dsh 存在（没有它 0.3 会跳过整包）', typeof pkg.engines?.dsh === 'string', pkg.engines?.dsh);
ok('engines.dsh 覆盖 0.3.0-rc.1', /0\.3\.0-rc\.1/.test(pkg.engines?.dsh ?? ''));
const dshPeers = Object.entries(pkg.peerDependencies ?? {}).filter(([name]) => name.startsWith('@deepseek-ai/dsh-'));
ok('每个 dsh peer 的范围都包含 0.3.0-rc.1', dshPeers.every(([, range]) => range.includes('0.3.0-rc.1')), `${dshPeers.length} 个`);
ok('pi-ai peer 跟到 1.9', pkg.peerDependencies?.['@earendil-works/pi-ai'] === '^1.9.0');
ok('react peer 跟到 19', /^\^19\./.test(pkg.peerDependencies?.react ?? ''));
ok('cordis peer 跟到 4.2', /4\.2/.test(pkg.peerDependencies?.['@deepseek-ai/cordis'] ?? ''));
ok('schemastery peer 跟到 3.20', /3\.20/.test(pkg.peerDependencies?.['@deepseek-ai/schemastery'] ?? ''));
ok('所有 peer 仍标 optional（安装期不拖传递依赖）',
  Object.keys(pkg.peerDependencies ?? {}).every((name) => pkg.peerDependenciesMeta?.[name]?.optional === true));
ok('dependencies 为空', Object.keys(pkg.dependencies ?? {}).length === 0);
const inject = pkg.dsh?.client?.inject ?? [];
ok('client inject 全是带 scope 的真包名', inject.every((name) => name.startsWith('@deepseek-ai/')), inject.join(','));
ok('client inject 不再引用已删除的 settings-plugins',
  !inject.includes('@deepseek-ai/dsh-client-ui-settings-plugins'));
ok('client inject 补上了插件页 owner（plugin-manager）',
  inject.includes('@deepseek-ai/dsh-client-ui-plugin-manager'));

// ── 5) 客户端：0.3 的设置页/bundle 配置页 seam ─────────────────────────────
console.log('\n[5] 客户端：设置页与 bundle 配置页');
const clientSrc = fs.readFileSync(path.join(REPO, 'lib/client.js'), 'utf8');
ok('注册 settings.section（0.3 设置页整页 seam）',
  /name:\s*"settings\.section"[\s\S]{0,200}id:\s*"dsh-connect"/.test(clientSrc));
ok('不再注册已删除的 settings.plugins.tab',
  !/name:\s*"settings\.plugins\.tab"/.test(clientSrc));
ok('bundle 配置页的 key 用 BUNDLE_NAME（= 包名）',
  /name:\s*"plugins\.bundle\.config"[\s\S]{0,160}key:\s*BUNDLE_NAME/.test(clientSrc));
ok('BUNDLE_NAME 等于 package.json name',
  new RegExp(`const BUNDLE_NAME = "${pkg.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`).test(clientSrc), pkg.name);
ok('旧包名不再被写死成 bundle 配置 key',
  !/name:\s*"plugins\.bundle\.config"[\s\S]{0,160}key:\s*"dsh-workbuddy-connect"/.test(clientSrc));

// ── 6) 导出脚本：按槽位分文件 ──────────────────────────────────────────────
console.log('\n[6] 导出脚本：--slot');
const exportSrc = fs.readFileSync(path.join(REPO, 'scripts/export-trae-plain.mjs'), 'utf8');
ok('解析 --slot', /args\.indexOf\('--slot'\)/.test(exportSrc));
ok('槽位 id 规则与插件一致（trae / trae<N>，无 trae1）',
  /\^trae\(\?:\[2-9\]\\d\*\)\?\$/.test(exportSrc));
ok('凭据镜像按槽位命名', /connect-auth', `\$\{slot\}\.json`/.test(exportSrc) || /connect-auth.*\$\{slot\}\.json/.test(exportSrc));
ok('非首槽位的模型目录按槽位分子目录', /outSubdir, slot/.test(exportSrc));
ok('首槽位仍写历史落点（不传 --slot 时）', /slot === 'trae'/.test(exportSrc));
ok('支持 --data-dir（另一个 Windows 用户下的 Trae 数据根）', /args\.indexOf\('--data-dir'\)/.test(exportSrc));
ok('--data-dir 只对本次选中的产品生效（不把 CN 登录谎报成 solo）',
  /dirName === selected\.dir/.test(exportSrc) && /dataRootOverride !== undefined/.test(exportSrc));
ok('凭据里记录 dataDir（面板刷新时据此回传 --data-dir）', /dataDir:\s*appSupportDir\(target\.dir\)/.test(exportSrc));
ok('账号/数据目录不符时拒绝覆盖（防把 A 号写进 B 槽位）',
  /拒绝写槽位/.test(exportSrc) && /--force/.test(exportSrc));

// ── 7) 面板「更新模型」按槽位回放 --data-dir ───────────────────────────────
console.log('\n[7] 面板刷新：按记录的数据目录重跑导出');
const indexSrc = fs.readFileSync(path.join(REPO, 'lib', 'index.js'), 'utf8');
ok('刷新前读回槽位凭据里的 dataDir', /function recordedTraeDataDir/.test(indexSrc)
  && /doc\?\.dataDir/.test(indexSrc));
ok('重跑导出时把 --data-dir 一并传下去',
  /recordedTraeDataDir\(slotId\)/.test(indexSrc) && /args\.push\("--data-dir", dataDir\)/.test(indexSrc));
ok('recordedTraeDataDir 用 DSH_HOME 下的 connect-auth/<slot>.json',
  /resolveDshHome\(\)[^\n]*connect-auth[^\n]*slotId/.test(indexSrc));

fs.rmSync(HOME, { recursive: true, force: true });
fs.rmSync(SANDBOX, { recursive: true, force: true });

console.log(`\nverify-trae-slots-03: ${pass} 通过 / ${fail} 失败`);
process.exitCode = fail ? 1 : 0;
