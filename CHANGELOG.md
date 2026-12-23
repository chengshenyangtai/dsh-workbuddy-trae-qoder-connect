# 修复记录

## 0.3.13 · 2026-12-23

Doubao CN 接入统一每日签到，支持状态查询、电脑版活动页领取和结果复查。仅在手动点击签到或一键签到时尝试领取。未连接时显示手动领取提示。

## 0.3.12 · 2026-12-23

新增实验性豆包单账号渠道、登录脚本、额度面板和协议回归测试。同步脚本支持新目录和 --acp。

## 2026-12-23 (ftkey)

- **Trae 限流被报成 502「上游错误」，并被重试 6 次（0.3.11）**：上游把限流放在 HTTP 200 的 `event:error` 帧里（`{"code":4011,"message":"We're sorry, your requests have exceeded the rate limit..."}`），插件当成普通 `upstream` → shim 回 502，宿主按「上游故障」处理而 `SERVER` 可重试，于是一个明确说「别再发了」的限流被连打 6 次（1 次 + 5 次重试），反而加重风控；用户看到的文案也分不清是额度用完、登录失效还是限流。实测确认这是**账号级**限流：换模型 / function / 请求体都回 4011，同账号的倍率接口与额度接口正常（余额 1198.51 / 1200），假 token 先被 401 拦住（不是 IP 级）。修复三处：① 新增 `isTraeRateLimitError`（业务码 4011 或文案）→ `kind: rate_limited` → shim 回 **429**（宿主据此归 `RATE_LIMIT`）；② 错误文案说人话（是限流、不是额度用完、不是登录失效、不要重试）；③ Trae profile 的 `retryPolicy` 去掉 `RATE_LIMIT`，其余码字与 `maxRetries`/退避**逐字保持宿主默认**（只改限流这一处）。其它上游错误（2001 / 4001）行为不变，仍是 502。新增 `probes/verify-trae-rate-limit.mjs`（24 项，5 处撤回逐一变红；用真实 0.3.0-rc.4 `dsh-llm` 校验码字合法）。

## 2026-12-21 (ftkey)

- **自查修正（0.3.10）**：① Trae 续期改为持跨进程锁（`dsh-atomic-write` 的 `withFileLock`）+ 锁内重读、`writeFileAtomic` 写回 —— desktop 与 acp profile 可同时运行、共用一份 `trae.json`，0.3.8 的进程内去重挡不住两个进程拿同一个 refreshToken 各刷一次（轮换后第二次是复用作废令牌，上游若做复用检测会吊销整个令牌族）；探针新增【5】并反向验证。② `--login` 在 Windows 用 `rundll32 url.dll,FileProtocolHandler` 打开浏览器：`cmd /c start` 会把 URL 里的 `&` 当命令分隔符截断。
- **Trae 首次登录不再需要 Trae App（0.3.9）**：`export-trae-plain.mjs --login` 起本地回调，打开 `www.trae.cn/authorization`（`client_id=ono9krqynydwx5`，与插件续期同一个），回调里的 `userJwt` 直接给出 Token/RefreshToken；账号名用 GetUserInfo 现查（回调 userInfo 的中文昵称是双重编码的乱码）。产出与导出同格式的 `connect-auth/trae.json`，之后由 0.3.8 的自动续期维持。读不到 App 的 state.vscdb 时不覆盖已有 models.json。真实账号实测：登录 14 秒完成，新 token 调 GetUserInfo 200，用同一 ClientID 续期成功。新机器上的 deviceId 为随机生成，签到是否认它未实测。
- **Trae token 过期后只能装回 Trae App 重新导出（0.3.8）**：快照里一直带着 refreshToken（有效期约半年），插件却从不用它，14 天一到就显示「未登录」。`createCredentialStore().resolve()` 在 token 过期前 10 分钟内调用 `POST <host>/cloudide/api/v3/trae/oauth/ExchangeToken`（`ClientID=ono9krqynydwx5`、`ClientSecret="-"`、`UserID` 字符串）续期，拿到新 Token 后 tmp+rename 原子写回（上游轮换 refreshToken、旧值即刻作废）；并发调用共用一次刷新；失败不动文件、照旧报过期。本机真实账号实测续期成功、新 token 调 `GetUserInfo` 200。新增 `probes/verify-trae-token-refresh.mjs`（4 项，反向验证去重）。
- **WorkBuddy 下模型写出不存在的路径 `/Applications/the coding assistant.app/...`（ERR_MODULE_NOT_FOUND，0.3.7）**：指纹兜底正则把系统提示/工具说明里的安装路径 `/Applications/DeepSeek Harness.app/...` 也改写了，模型照抄改写后的路径去 import（如 `dsh-cua/lib/bridge.js`）。兜底正则改为跳过路径段（前面是 `/` `\`，或后面是 `/` `\` `.app`）；整句身份说明照改，单独的 vendor 二元组本就不触发 11128。探针新增一项并反向验证；`DSH_SCHEMASTERY` 环境变量可指定 schemastery 位置（DSH 0.3 不再把它装进 profile）。
- **DSH 0.3 带图请求失败 `Image request maxImageBytes must be a positive integer.`（INVALID_ATTACHMENT_REF，0.3.6）**：三家 provider 给 `PiAiAdapter` 的是手工拼的已解析 profile，绕过了宿主 `resolveProfiles()` 的默认值。0.3 的图片预算改读 `requestImageBudgetCount` 与内部字段 `maxImageBytes`，缺失时算出 NaN，一直传到 `dsh-attachment-local` 才被拒。`REQUEST_IMAGE_BUDGETS` 补齐 `maxImageBytes` / `requestImageBudgetCount` / `maxRequestImages` / `imageOffloadCountQuantum`（取宿主默认值，0.2 会忽略这些字段）。用真实 0.3.0-rc.4 `PiAiAdapter.imageRequestTarget` 验证：修复前 `maxImageBytes: NaN`，修复后 `786432`。新增 `probes/verify-image-budget-dsh03.mjs`。
- **DSH 0.3.0-rc.4 拒绝安装（0.3.5）**：宿主 peer 范围止于 `^0.2.0-rc.2`，DSH 0.3 判定不兼容。7 个 `@deepseek-ai/dsh-*` peer 追加 `^0.3.0-alpha.1`，`@earendil-works/pi-ai` 追加 `^1.9.0`（DSH 0.3 自带 1.9）。插件用到的 `resolveDshHome` / `withFileLock` / `writeFileAtomic` / `PiAiAdapter` / `resolveRetryPolicy` / `createProvider` / `api/openai-completions.lazy` 在 0.3 中均为向后兼容的增量变更；实测用 0.3.0-rc.4 宿主包 + pi-ai 1.9.0 加载全部入口模块无错误。

## 2026-11-20 (ftkey)

- **WorkBuddy 国区 PTC 模式 11128**：指纹清洗在抹掉 `DeepSeek Harness` 之后仍被拦。二分定位到 PTC 系统提示里的 `workspace root` 短语（前缀 `workspace roo` 可通过，补 `t` 即 11128）。`stripHarnessFingerprint` 改为先把 `workspace root` → `project directory`；并深拷贝清洗 messages/tools、加固 `developer`→`system`，国区 `chatStream` 也走 `prepareInternationalChatBody`（不再原样透传）。
- **Qoder PAT 首次 userinfo「没有返回用户 id」**：bootstrap 时尚无 uid，不能签 COSY；`fetchUserInfo` 在 uid 为空时改用裸 Bearer jobToken。
- **Qoder 403 code 112 + pricingUrl**：识别为订阅/额度门禁（不是密钥失效），`describeUpstreamFailure` 直接提示开通 https://qoder.com.cn/pricing，避免无意义重试成「API 密钥无效」。
- **Qoder 额度显示「不限量」实为无额度**：未订阅账号 `/sash/api/v2/me/usage` 返回 `userQuota:{total:0,remaining:0}` + `isQuotaExceeded:true`；旧逻辑把 `total===0` 当成 unlimited。改为永不从 0 推断不限量，透传 `isQuotaExceeded`，面板/渠道行显示「无额度」。


修 bug 是欠账还清，不算卖点，所以单独记在这里。每条都能在 git log 里对上。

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
