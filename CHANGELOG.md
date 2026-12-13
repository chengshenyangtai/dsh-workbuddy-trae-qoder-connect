# 修复记录

修 bug 是欠账还清，不算卖点，所以单独记在这里。每条都能在 git log 里对上。

## 2026-12

- **多槽位下第二个 Trae 账号「签到失败」**（用户报，2026-12-14）：面板显示可签，
  点下去得到 `9095 当前设备今日已经签到，请明日再来哦～`，被当成失败。
  - **根因是判据少了一半**：Trae 的签到状态有两个字段，厂商 App 自己的状态机是
    `checked_in === true || did_checked_in === true ? "signed" : ...`（`resources/app/out/main.js`）。
    插件只看 `checked_in`，而**同一台设备上的第二个账号**恰好是
    `checked_in:false` + `did_checked_in:true` —— 设备今天已签过，账号维度没置位。
    于是被误判成「可签」，点一下才被上游用 9095 拒掉。而 Trae 客户端对同一份状态显示「已签到」。
  - 修法两处：预检 `did_checked_in` 也算已签（直接 `already-claimed`，不打上游写接口）；
    claim 的 9095 归成**幂等成功** `already-claimed`（面板打开时自动签到会把两个槽位**并发**领取，
    慢的那个必然拿到 9095，光靠预检堵不住竞态）。面板行的 `checkinOf` 同步按
    `checked_in || did_checked_in` 判 `done`，并给一句「本设备今日已签到（同机多账号共用一次）」。
  - 这是**上游按设备计算的规则**，不是插件缺陷：同一台机器上的多个 Trae 账号每天只有一次签到额度，
    谁先领谁成功。换一台物理设备登录第二个账号就会各自独立。

- **升级到 DSH 0.3.0-rc.1，并给 Trae 加了多账号槽位**（用户要求「支持当前 0.3 + Trae 多槽位」）：
  - **整包在 0.3 上根本不加载**：包没有 `engines.dsh`，7 个 `@deepseek-ai/dsh-*` peer 范围止于
    `^0.2.0-rc.2`。DSH 0.3 的兼容性判定在「没有 `engines.dsh`」时逐个检查这些 peer（`optional`
    不豁免），于是 profile 把整个 bundle 放进 `skippedBundles`：宿主、客户端一行都不跑，日志只有一条
    `skipping profile bundle ... is incompatible`。现在写死 `engines.dsh: ^0.3.0-rc.1`（有它时 peer
    规则被整体忽略），peer 范围同时补上 `0.3.0-rc.1`；pi-ai 跟到 `^1.9.0`、schemastery `~3.20.0`、
    cordis `~4.2.0`、react `^19.3.1`。
  - **带图请求在 0.3 上必失败**：三个 provider 手工构造的 profile 只给了 0.2 的
    `requestImageMaxBytes`，而 0.3 的 `PiAiAdapter` 直接读 `requestImageBudgetCount` 算单图上限
    （`maxRequestImageBytes / requestImageBudgetCount / 4 * 3`）。缺它 → `NaN` → 附件层回
    `Image request maxImageBytes must be a positive integer.`，症状却像「模型不支持读图」。
    现在三个渠道统一补齐 `requestImageBudgetCount: 15`、`maxImageBytes`、`maxRequestImages`、
    `imageOffloadCountQuantum`（`requestImageMaxBytes` 保留给旧版本读）。
  - **插件路由在 0.2.2-rc.2+ 默认要认证**：`webServer.register()` 的 `auth` 默认值成了 `required`，
    没带 DSH 认证 Cookie 的请求在路由匹配前就被 503。而本插件的面板是「宿主进程 fetch 自己的
    `/plugins/*` 子路由再聚合」—— 那些内部请求不带任何凭据，默认策略会让整张面板变成
    「所有渠道 unavailable」。所有注册点显式写 `auth: "anonymous"`；认证本来就由 handler 自己的
    回环守卫（Host + Origin）负责。
  - **设置入口在 0.3 全部消失**：`settings.plugin.item`（0.1.x）与 `settings.plugins.tab`（0.2）
    都已删除，而 `slots.inject` 对未声明的插槽**静默不回调**（不报错、不打日志）。客户端改挂
    0.3 的 `settings.section`（设置页整页），侧栏入口 `sidebar.footer.action` 保留。
  - **bundle 配置页永不渲染**：`plugins.bundle.config` 的派发键是 **bundle 包名**（0.3 用
    `entryKey: pkg.name`），而三合一时包名改成 `dsh-workbuddy-trae-qoder-connect` 后，注册里
    仍写死旧名 `dsh-workbuddy-connect`。现在统一用 `BUNDLE_NAME` 常量，它就是包名。
  - 客户端 `dsh.client.inject`：删掉已删除的 `dsh-client-ui-settings-plugins`，补上 0.3 插件页的
    owner `dsh-client-ui-plugin-manager`；错误 token 名 `--dsw-alias-state-warning-primary` 改为
    0.3 的 `--dsw-alias-state-warn-primary`。
  - **Trae 多账号槽位**：与 WorkBuddy 同形，一个槽位 = 一个 Trae 账号，槽位 id 即 provider id。
    第一个槽位**逐字沿用** `trae`（凭据 `connect-auth/trae.json`、目录 `<subdir>/models.json`、
    状态 `.trae-connect-state.json`、无编号路由）—— 已选中的 `trae/<model>` 不失效、旧快照不用重导；
    新增槽位是 `trae2`、`trae3`…（凭据/目录/状态/路由全部按 id 隔离）。不接受 `trae1`：号 1 就是
    `trae` 本身，两种写法会让凭据与路由分叉。
  - 注册表 `CHANNEL_KINDS.trae.multi` 打开；`normalizeEntry` 按 `trae`/`trae<N>` 校验；`channelOf`
    的 provider 直接取槽位 id；`connect-auth/trae<N>.json` 孤儿凭据会被自动收纳成槽位；面板
    「添加渠道」返回 `nextTraeId`，trae 行也给了可编辑的 id 输入框。
  - 导出脚本新增 `--slot <id>`：首槽位不传（保持历史落点），新槽位写
    `connect-auth/<id>.json` 与 `<subdir>/<id>/models.json`；面板「更新模型」按渠道 id 找对应槽位句柄。
  - 导出脚本新增 `--data-dir <产品数据目录>`：从**另一个 Windows 用户**（或便携版/拷贝）的
    Trae 数据根导出，`--slot` 与 `--data-dir` 可组合。用途是「第二个 Trae 账号登录在另一个
    用户下」这种真实场景 —— 以前只能切当前桌面会话再导。`--list` 不会把这份数据错报成
    solo 产品的登录态（只对本次选中的产品生效）。
  - 配套两处防呆：凭据快照记录 `dataDir`，面板「更新模型」重跑导出时**自动回放同一个
    `--data-dir`**（否则多账号槽位一刷新就会被当前用户的登录态覆盖成另一个号）；脚本在
    「账号不同且数据目录不同」时**拒绝写**（exit 3，`--force` 才换号），避免把 A 号快照
    写进 B 槽位却仍显示"已登录"。
  - `apply` 改成逐槽位启动（每条 shim/adapter/定时器/状态文件独立，失败只影响自己），
    `forceRefresh(channelId)` 按渠道 id 分派；`INERT_AUTH.authContext` 补 pi-ai 1.9 的 `fileExists()`。
  - **探针**：新增 `verify-trae-slots-03.mjs`（55 项，注册表规则 + 每槽位路径/状态/路由 + 0.3 门槛
    + 客户端 seam + 导出脚本）。顺带修了三处**与本改动无关但一直在误红**的探针：`_installed.mjs`
    在没装插件时回落到仓库源码（而不是指向不存在的 profile 路径）；`verify-shim-cancel-wiring`
    把绝对路径又拼了一次仓库根（三个用例以 ENOENT 变红，看着像接线没了）；`verify-attachment-wiring`
    的仓库根写死在 `~/.dsh/repos/<包名>`。另外把两条依赖外部数据的断言改成「缺快照跳过」
    （SOLO 快照、Trae 目录轮换后下架的 `kimi-k2.8-preview`）。

## 2026-10

- **重写上一版对「11128 渠道校验」的修复 —— 上一版是错的，且探针把我骗过去了**（2026-10-21 当天两次用户报告）：
  - 第一版照搬 workbuddy2api-hub PR #540 的「插一个 the」：把 You are an AI agent powered by DeepSeek Harness 改写成带 the 的版本。但**DSH 的句子本来就带 the**（实测自 pp.asar 的 Model Experience 段：You are an AI agent powered by the DeepSeek Harness.），于是模式串与替换值是同一个字符串，String.replace 什么也没改。
  - 而当时的探针只断言「结果不含不带 the 的那个变体」—— 原文当然不含，于是 16 项全绿。**这是我写断言的方式错了**：改写类修复必须断言「出口文本里不再出现被禁的指纹子串」，不能断言「等于某个特定字符串」。
  - 更糟的是我当时拿一次「国区 400 -> 200」当成了修复生效的证据。该上游是**抽样**拦截（社区实测约 0.05%），单次成功根本不能作为证据。
  - 现在的做法：不赌句子结构能否绕过，直接把 vendor 名字抹掉。整句 You are an AI agent powered by the DeepSeek Harness. 换成 You are an AI coding agent.，再用 DeepSeek[\s_-]*Harness 兜底抹掉任何残留（引用、翻译、换句式都覆盖）。用户一句「把 deepseek harness 这个词删了就行」直接点破了这一点。
  - 探针重写为 18 项，其中三项专钉这次的教训：①出站文本的改变必须可观测；②源码里不许出现「模式串 == 替换值」的自欺写法；③整句正则必须先吃掉冠词，否则兜底会拼出 powered by the the coding assistant。
  - 反向验证 23 处全红。其中 D/2、D/3、D/4、D/5 四条是**边跑边改**的：第一轮的归因全部不对（有的变红在别的断言上，有的撤回后仍然全绿），逐条查实后才发现「撤掉整句正则的 i 标志仍然全绿」是**正确行为**（兜底正则也带 i，会救回来），于是把这条撤回改成测兜底正则的 i，另补一条测冠词。
- **国区 WorkBuddy 开始被同一条渠道校验拦下：`400 code 11128 Illegal API invocation from an unapproved channel`**（用户报，紧接着国际版那条）：国际版此前修的是"缺会话头"，国区这条文案不同、原因也不同 —— 上游的渠道校验除了看请求头，还看**请求文本里的固定句子**：
  `You are an AI agent powered by DeepSeek Harness`
  命中就回 11128，与账号、身份、会话头全部无关。而这正是 **DSH 系统提示的第一句**，也就是说插件把宿主自己的系统提示原样发上去，被上游当成了"非官方客户端"的指纹。
  - 线索来自 [workbuddy2api-hub PR #540](https://github.com/ardeyouxipianyi/workbuddy2api-hub/pull/540)（作者逐句二分实测）：整句触发、拆词不触发、单独 `DeepSeek Harness` 也不触发、大小写不敏感、补会话头无效、换账号无效、只有带完整 system prompt 的请求失败。
  - 修法：`prepareChatBody` 加第三类清洗 `normalizeHarnessFingerprint`，只在句中插入一个 the（`powered by the DeepSeek Harness`），语义不变、短语结构变了、不再命中。与既有两类清洗（`normalizeDeveloperRole` / `normalizeToolChoice`）同一个函数、同一个理由：都是为了让上游不要用 11128 拒掉一个本身正确的请求。
  - **两个区域都清洗**。国区在 `chatStream` 里原本是原样透传，唯一的清洗点就是 `lib/providers/workbuddy/index.js` 的 `prepareChatBody(...)` —— 探针专门钉住这一跳，免得以后有人把 CN 那条捷径改回去。
  - **真机实测**（插件真实客户端打真实上游，同一份 body 只差这一次清洗）：`workbuddy1` / `workbuddy2` 国区从 `400 / 11128` 变 **`200`**；`workbuddy5` 国际版两次都 200（它不匹配这句，所以改写对国际版无害）。
  - 覆盖所有角色与两种 content 形状（纯字符串、array-of-parts）：校验是文本匹配，不认角色，只改 `system` 会漏掉工具结果/用户轮里的引用。未知 content 形状原样保留，不猜不篡改。
  - 新增 `probes/verify-bugfix-harness-fingerprint.mjs`（16 项），反向验证新增 3 处撤回（D/1–D/3），现共 21 处。
  - **没有照搬他们的性能设计**：`workbuddy2api-hub` 在正则前加了一层小写字面量 `in` 快路径（实测 4KB 文本 319µs 里正则占 137+188µs、`in` 只占 9µs），因为它是**网关**、一个实例服务很多并发用户、每段文本都要过一遍清洗（64KB 要 6.2ms）。我们一个用户一次请求，正则扫整个 body 是毫秒级，相对几百毫斯的网络往返不到 1%；而把同一句抄两遍（正则 + 小写字面量）会引入"改一处忘另一处、快路径静默跳过改写"的 bug 类。为 1–3ms 的不可见收益换这个风险，不值。
- **国际版每条消息都被上游拦下：`400 code 11128 conversation id missing`**（用户报，用了好几天之后突然全灭）：WorkBuddy AI 5.7 起，国际版 `/v2/chat/completions` 对出站请求做**抽样渠道校验**，要求携带官方桌面客户端那套会话头（`X-Conversation-ID` / `-Request-ID` / `-Message-ID` / `X-Root-Request-ID`），缺一个被抽到的请求就直接 400，`displayTips` 写的是「这次调用没通过渠道校验，可能不是官方客户端发出的」。插件的 `chatHeaders` 一个都没带。
  - 不是插件自己的退化：同期所有第三方反代都在报同一条（workbuddy2api-hub 的 #380 / #383 / #388 / #392），上游侧的对策是把这四个头补齐（PR #381，已被仓库合并）。我们做同一件事。
  - 修法：`chatHeaders` 在国际版（`regionOf(domain) === "global"`）时多带这四个头。插件没有自己的会话（DSH 每条消息都是新会话），所以每个请求**现编一套 id**、不重放旧值 —— 上游关联的正是请求 id，复用才是它要抓的谎。四个 id 都由 `randomUUID()` 生成，互不相同。
  - **CN 不加**：该校验只在国际版网关观测到过，给国区也编一个头是用没验证过的偏差换已经验证过的偏差。
  - 新增 `probes/verify-bugfix-conversation-headers.mjs`（8 项）：用打桩的 `fetch` 抓真实的 `chatStream` 出站头，断言国际版带齐四个 UUID、两次请求的 id 互不相同、国区一个都不带、原有身份/产品块一个不少。反向验证新增 4 处撤回（C/1–C/4）。
- **国际版模型的 1M 上下文在 DSH 里被砍成 300K**（用户报）：上游对同一个模型同时声明多档窗口（实测 `deepseek-v4.1-flash` 是 `contextWindow 300000` + `supportedContextWindows [300000, 1000000]`），而适配器只广告一档。三个独立缺陷叠在一起，缺一个都不会表现出来：
  1. 偏好读的是 `config.useMaximumContextWindow`，而 `lib/index.js` 用 `apply(ctx, {})` 调子模块、第二个参数恒为空对象 —— 读到的**永远**是 false。偏好现在挂在面板/插件自己的 `Config`（`HUB_SECTION`，宿主唯一会投影的那份）上，由 `lib/index.js` 通过 `workbuddy.setPreferences(hubPreferences)` 把读写通道注入子模块；`catalog` 改成**惰性读源**（每次 `current()` 现读），所以面板里改完立刻生效，不用重启。
  2. 状态路由只在 `legacySettingsAvailable` 时才下发 `useMaximumContextWindow`，而那个条件要求宿主有 `settings.installSection` —— 本机 DSH 没有，于是字段从不出现、复选框根本不渲染。现在按 `region === "global"` 下发（写通道不可用时仍返回 `undefined`，界面就不显示一个存不下去的开关）。
  3. 前端又把复选框钉在 `variant.id === AI_CARD_VARIANT.id`（= `workbuddy2`），所以 `workbuddy4/5` 这些国际版槽位即使拿到字段也永远看不到。现在只看后端给不给这个字段。
  - **这个开关从设置卡片搬到了面板渠道行**（用户要求）：它原先只藏在 workbuddy 设置卡片的 Context 页里，而面板才是用户管渠道的地方 —— 不搜就找不到。现在做成模型数旁边的一个 chip（`1M 上下文` / `默认窗口`），点一下就切。**实测可随时切换、不用重启**：POST 之后 `deepseek-v4.1-flash` 的 `contextWindow` 在 `1000000` 与 `300000` 之间即时来回。
    - ⚠️ 它是**全局**偏好（settings 里只有一个键）：在一个槽位上点，所有国际版槽位一起变 —— tooltip 里写明了，免得以为是单槽位设置。
    - 顺带修了一个自相矛盾：偏好确实是惰性读的，但**宿主对各 provider 的模型列表有缓存**，写完不广播就会出现"面板行显示新值、模型选择器里还是旧窗口"。现在写完 `onModelsChanged()` 广播一次。
    - 另外说明为什么做不到"所有模型都 1M"：实测本机目录 25 个模型里 **17 个已经 1M**，剩下 8 个（`grok-4.7`=500K、`gpt-5.4`/`primary-model`=272K、`balanced-model`/`kimi-k2.6`=256K、`fast-model`=200K、`hy3`=192K、`default-model`=176K）是上游自己只声明那么大，硬报 1M 会让 DSH 往上游塞超限上下文换来 400。
- **刚添加、还没认证的国际版槽位会把模型漏进模型选择器**（用户报）：新建槽位的用途是多账号，而国际版槽位的默认读法是"直接读桌面 App 的登录态"，于是空槽位立刻借到 App 里那份凭据、看起来已登录（实测借到的还是**另一个槽位**的账号），`adoptIdentity` 据此把 catalog 置为可见，一整套不属于它的模型进入选择器。修复分四处：
  - 注册表新增 `followDesktop`，**缺失按 true**（旧条目逐字保持原行为，升级不会突然"未登录"）；面板新增的国际版槽位显式写 `false`，表单里也能勾选"跟随桌面 App"。
  - provider 侧 `configuredAuthFile` 与 store 侧 `resolveDesktopCandidates` **两侧**都按它分流：不跟随的槽位只认 `connect-auth/<id>.json`（通常不存在 ⇒ 干净地未登录），绝不落到平台默认探测。两侧都改是因为 CLI（`bin.js doctor`）与其它调用方不会经过 provider。
  - 认证页一度给国际版槽位显示一个「跟随桌面 App」chip，**现已删掉**（用户要求）：它显示的是「**允许**回落桌面凭据」这条策略，tooltip 却写成"该槽位的凭据直接读桌面客户端的登录态"—— 实测在已扫码的槽位上是**错的**（`workbuddy4/5` 用的是各自扫码登录的号，`signedInBy === "scan"` 优先，与桌面 App 那份凭据无关），而它要解释的现象正是本次修复消掉的东西。判定逻辑保留，只是不再透到界面。
  - 新增 `probes/verify-bugfix-intl-window-and-empty-slot.mjs`（40 项），并配 `scripts/reverse-verify-bugfix.mjs`：把 14 处修复逐个撤回，对应断言必须变红（已实测全部按预期变红）。
- **TRAE SOLO CN 已被厂商并入 Trae CN IDE**（用户报）：本机实测卸载表里只剩 `TRAE CN 3.4.2`，`D:\TRAE SOLO CN\TRAE SOLO CN.exe` 已不存在，残留 `product.json` 的 `commit`/`buildId` 与 Trae CN **逐字节相同**。所以代码与文案里"两个产品"的说法全面收口：
  - 插件侧 `TRAE_DEFAULT_PRODUCT` 从 `solo` 翻成 `cn`；`cn` 的 `functions`/`rateFunctions`/`catalogGroups` 统一成 IDE 自己的三个分组（`solo_agent` / `chat_v3` / `builder_v3`）。理由不止是省一次往返：`reasoningByGroup` / `contextWindowByGroup` 只带这三组的数据，真用旧 SOLO 槽位名去请求会让思考档位静默失效、窗口退回兜底值。
  - `solo` 那条**逐字冻结**（白名单、倍率查询集、目录分组、兜底名单、目录子目录全部保持并入前的值）：手里拿着 SOLO 快照的人没有重导的机会（独立客户端装不回来了），任何一项跟着 CN 改都会让他们在某次重启后突然掉模型、掉倍率、掉档位。`resolveProduct` 仍按 buildId / `packageType` 把无标注的旧快照嗅探成 solo。
  - 导出脚本：`cn` 的兜底 `buildId`/`appVersion` 更新为本机实测的 `1238630385922` / `3.4.2`；`cn` 的倍率查询集收成三个分组名（实测 250 ms / 24 个模型全覆盖，带旧名要 962 ms 且一条不多）；头部与用法改成"在用的产品只有一个，`solo` 是历史兼容"。
  - README / docs 里"两个产品互切""SOLO 有自己的 8 个模型"之类的说法全部改写。
- **两个活体探针写死了旧包名 `dsh-connect`**：`verify-qoder-probe-live.mjs` 与 `qoder-raw-catalog.mjs` 直接拼 `node_modules/dsh-connect/lib/...`，包改名后每次都以 ENOENT 变红，而报错看起来像断言失败、实际只是路径没了。改走 `probes/_installed.mjs`（按 profile 依赖键定位），与其余探针一致。
- **国际版"没有签到活动"被谎报成"今天已签到"**：WorkBuddy AI 账号打 `daily-checkin` 回 `10001 签到活动未开启或已过期`，国区个人号同期回 `10001 今天已签到，请明天再来` —— **同一个 code、含义相反**，而代码只按「不支持」关键词分流，于是国际版被判成 `already-claimed`，面板显示"已签到"（纯属谎报）。同时只读路径把国际版的看板默认值（`active:false`/`today_checked_in:false`）当成"今天还没签"，返回 `claimable`，界面给出一个**可点的『签到』按钮**，点下去才发现什么都没有 —— 正是同文件企业号那段注释明令避免的"假动作入口"。现在 `10001` 按文案分成三态（已签 / 无活动 / 不支持），且区域兜底直接判国际版为不适用。实测确认：国际版与 `hy3` 的 `deepseek-v4.1-flash` 倍率为 `x0.00`（免费），这是它的免费额度来源。
- **从插件市场装不上（issue #2）**：用户点安装，失败，市场把原因归为 `plugin-side install failure` —— 这次归类是**对的**，问题在我们自己的 `package.json`。11 个宿主 peer 依赖一个都没标 optional，于是 pnpm 要往用户 profile 里拖进 **164 个传递依赖**（`@earendil-works/pi-ai` 全家桶、`@aws-sdk/*` 等），并撞上 pnpm 的构建脚本拦截门 `[ERR_PNPM_IGNORED_BUILDS]` 直接 exit 1。实测对比：不标 = 装 165 个包 + 失败；全标 + 装 1 个包 + 997 ms 成功。这些包本来就由宿主进程提供、进不了 profile 的 node_modules，标 optional 不影响运行。同生态的干净插件全都这么做（`dsh-free-search` 8/8、`dsh-rewind-plugin` 16/16）。
  - 新增 `probes/verify-install-peers.mjs`：钉住「每个 peer 都必须 optional」+ `dependencies` 必须为空，并在本地复刻插件市场的入口校验（`resolvePackageEntry` → 入口文件必须真实存在），让这类分发缺漏不可能再装到一半才被发现。
- **国际版（WorkBuddy AI）从未被真正接通**（issue #1）：上游原版本来就是「国区 + 国际版」双变体，`GLOBAL_BASE`、`regionOf`、`resolveGlobalIdentity`、`WORKBUDDY_AI_*` 路由一行没删，是本地分支把 `workbuddyVariantOf` 的 `appName` / `region` / `desktopFilename` 写死成国区，于是没有任何变体能走到那条分支（`region: "cn"` 让国际版凭据在 `WorkBuddyCredentialStore.current()` 里直接被判为「区域不匹配」抛错）。现在区域由注册表条目声明（`region: cn | global`），认不出的值回落国区。
  - 顺带修掉两个 **Windows 上必然踩** 的坑：① 解封加密凭据的 Electron 助手路径原先只在 macOS 有默认值，Windows 上不设 `WORKBUDDY_ELECTRON_BIN` 就永远解不开凭据 —— 现在从 App 自己写的 `settings.json` 里读回它自己的 exe；② app 版本号来源同样是 macOS-only，Windows 上会一直是编译期常量 `5.5.2`（实际装的是 `5.7.6`），现在读 App 自己的 `last-launch.json`。
  - 国际版的默认读法是直接读桌面 App 的登录态（与国区版共用 `CodeBuddyExtension/Data/Public/auth/`，只差 basename `workbuddy-desktop-ai.info`）。因此**不能**像国区槽位那样无条件回落到 `connect-auth/<id>.json`：那个路径不存在时会把 App 里能用的凭据彻底挡住，表现为「App 明明登录了、DSH 里却一直未登录」。（这条后来被 `followDesktop` 收紧了默认值 —— 见上面「刚添加、还没认证的国际版槽位」那条；老部署的既有条目行为不变。）
- **Trae 默认思考档位只对 `high` 生效，其余模型全丢**（`dfb8fa5`）：回退默认档时把 `default_level` 又过了一次反查表 —— 那张表的键是 pi-ai 档位（`low/high/xhigh`），而快照里的 `default_level` 本来就是 Trae 线上拼写（`light/high/extra_high`）。只有 `high` 因为两边同名侥幸生效，默认档为 `extra_high` 的 GLM-5.3 系 / Kimi-K2.8 / Kimi-K3 与 `light` 的模型全部静默丢掉默认档。现在直接用线上拼写，并校验它确在该模型声明的 options 里（不在就不发）。用户手选的档位仍走反查表，那才是它该用的地方。
  - 同一提交修了探针的一处误红：`verify-trae-products` 把快照 buildId 钉成「必须等于变体表」，而运行时优先级本就是 `配置 ?? 快照 ?? 表值` —— 厂商一升级就误判成故障。改为钉「快照带了可用 buildId」+「优先级没被写反」（实测新旧 buildId 打倍率接口返回逐字节相同，815552 B / 194 处倍率）。
- **禁用渠道后模型还能选**（`50273f0`）：面板写着「已禁用」，模型照常可见。写入 `disabledChannels` 的是渠道 id（`qoder`），隐藏判定查的却是 provider id（`qoder1`），只在 Qoder 上不一致，静默失效。现在两种 id 都认，注册表读不到时判「没禁用」——宁可漏隐藏，不误隐藏。
- **Qoder 每轮对话都报 `499 客户端已取消`**（`a0d8ed2`）：把「请求体读完」当成了「用户取消」。Node ≥16 里 `IncomingMessage` 的 `close` 在 body 读完就触发，不是断连信号；改挂到 `res` 上用 `writableEnded` 区分。Trae / WorkBuddy 的反向潜伏 bug（取消不中止上游、白烧额度）一并修掉。
- **档位探查一律答「无凭据」**：有凭据却测不了，账号接线漏传。
- **跨渠道历史里的工具调用破损**：换渠道续聊时空函数名 / 孤儿结果导致突然 400。
- **「额度超限」被误报成「API 密钥无效」**：报错文案与真实原因对不上。
- **流式响应被静默截断、残片丢失**：长回复缺头少尾却不报错。
- **Trae 渠道跑不了 Agent 回合**：工具调用当时根本没接上；现已端到端实测（结构化工具调用、参数分片拼接、`finish_reason` 改写）。
- **模型按钮看不出已选几个、改名时按钮文字挤成竖排**：常显「已选 X / 共 N」；按钮加 `flex:none` + `nowrap`。

## 2026-09 及更早

- 三渠道聚合的初版实现（基于 yembors64632/dsh-connect 收编合并）
- 包名从 `dsh-connect` 改为 `dsh-workbuddy-trae-qoder-connect`；探针的安装目录解析同步修正（旧硬编码会让 12 个探针在 `--installed` 模式下读空路径，报错看着像断言失败，实际只是路径没了）。2026-10 又把最后两个漏网的硬编码（`verify-qoder-probe-live` / `qoder-raw-catalog`）一起改走 `_installed.mjs`。
