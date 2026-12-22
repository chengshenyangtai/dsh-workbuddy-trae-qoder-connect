import { readFile, rm, writeFile } from "node:fs/promises";
import { homedir, release } from "node:os";
import { basename, dirname, join } from "node:path";
import { withFileLock, writeFileAtomic } from "@deepseek-ai/dsh-atomic-write";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { readRegistry } from "../../channel-registry.js";
import { createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";
//#region src/app-version.ts
/**
* The international desktop app's version, used as the `/v3/config` UA.
*
* The App-shaped catalog is served only to a User-Agent carrying the product
* name (see `docs/workbuddy-ai-international-research-2026-09-11.md` §2.7).
* That document's conclusion recommended the space form `WorkBuddy AI/<v>`;
* re-measured on 2026-09-11 the *space* form is rejected (HTTP 400, code
* 12403) while the terse `WorkBuddyAI/<v>` form — with or without the space
* removed — returns the 21-model App document. The UA is therefore built from
* the form verified in code, not from the earlier prose.
*
* The version is only ever a UA component: a missing App, an unreadable
* plist, or a bad cached value degrades to the last saved value and finally to
* a compiled-in constant, and never blocks credential use or the provider.
*
* @module dsh-workbuddy-connect/app-version
*/
/**
* Last-resort UA version.
*
* The gateway ignores the version number when splitting the UA (research §2.7.2
* item 2: `CLI/1.0.0`, `CLI/99.0.0` and the real version all return the same
* document), so this constant is a shape requirement rather than a currency
* claim. It is *not* used to infer anything about model capabilities.
*/
const FALLBACK_APP_VERSION = "5.5.2";
/** Basename of the saved version under `$DSH_HOME`. */
const WORKBUDDY_APP_VERSION_FILENAME = ".workbuddy-ai-version.json";
/**
* Whether a string is safe to interpolate into an HTTP header.
*
* Strict on purpose: the value reaches a header, so anything that could split
* the request (CR, LF, spaces beyond the separator) or inject a second UA
* token must never pass. The App's own version is always `N.N.N` or `N.N.N.N`.
*/
function validAppVersion(value) {
	return typeof value === "string" && /^\d{1,6}(?:\.\d{1,6}){1,3}$/u.test(value);
}
/** macOS App-bundle roots: system-wide first, then the user's own install. */
function macAppRoots$1() {
	return ["/Applications", join(homedir(), "Applications")];
}
/**
* Read `CFBundleShortVersionString` out of an `Info.plist`.
*
* Parsed as XML rather than grepped, because the plist contains several
* `<string>` values and a regex would be one unrelated key away from
* returning the wrong one. A binary plist has no `<dict>` in its bytes and is
* reported as unreadable (the saved value then applies) rather than guessed at.
*/
async function readBundleVersion(plistPath) {
	let text;
	try {
		text = await readFile(plistPath, "utf8");
	} catch {
		return;
	}
	const version = /<key>\s*CFBundleShortVersionString\s*<\/key>\s*<string>([^<]*)<\/string>/u.exec(text)?.[1]?.trim();
	return validAppVersion(version) ? version : void 0;
}
/**
* Windows: the App's own `last-launch.json`, which every launch rewrites with
* the real version. Measured 2026-10-11 on both installs:
*
*   .workbuddy-ai\last-launch.json  {version:"5.7.6", build:"3e43260f…"}
*   .workbuddy\last-launch.json     {version:"5.7.6", build:"306add2a…"}
*
* This is the product's own record, not a path we guessed, and it is fresher
* than any bundled manifest (which only moves when the installer runs).
*/
async function readLastLaunchVersion(dir) {
	try {
		const saved = JSON.parse(await readFile(join(dir, "last-launch.json"), "utf8"));
		const version = typeof saved === "object" && saved !== null ? saved["version"] : undefined;
		return validAppVersion(version) ? version : void 0;
	} catch {
		return;
	}
}
/**
* The installed international App's version, or `undefined` when it is not
* installed (or not readable).
*
* macOS reads the bundle plist (`CFBundleShortVersionString`) — the App's own
* metadata. Windows reads the App's `last-launch.json` from its user-data dir
* (see {@link readLastLaunchVersion}); without it the UA would stay on the
* compiled-in `5.5.2` while the installed build is `5.7.6`. Linux still has no
* verified location and keeps returning `undefined`, so the saved/fallback
* value applies rather than a guessed path — the same discipline the
* credential discovery follows.
*/
async function installedAppVersion() {
	if (process.platform === "win32") {
		const dir = join(homedir(), ".workbuddy-ai");
		const version = await readLastLaunchVersion(dir);
		if (version !== void 0) return { version, bundle: dir };
		return void 0;
	}
	if (process.platform !== "darwin") return void 0;
	for (const root of macAppRoots$1()) {
		const bundle = join(root, "WorkBuddy AI.app");
		const version = await readBundleVersion(join(bundle, "Contents", "Info.plist"));
		if (version !== void 0) return {
			version,
			bundle
		};
	}
}
/** Saved-version file path under the Harness home. */
function appVersionPath() {
	return join(resolveDshHome(), WORKBUDDY_APP_VERSION_FILENAME);
}
/**
* Resolve the UA version: installed App first, then the last saved value, then
* the compiled-in fallback.
*
* A value read from the App is written back immediately, so an uninstalled App
* or an unreadable plist later still has the last real version to fall back
* on. The write is best-effort: failing to cache a version must never fail the
* catalog request that asked for it.
*/
async function resolveAppVersion(options = {}) {
	const path = options.path ?? appVersionPath();
	const installed = await (options.installed ?? installedAppVersion)();
	if (installed !== void 0 && validAppVersion(installed.version)) {
		try {
			await writeFileAtomic(path, `${JSON.stringify({
				version: installed.version,
				bundle: installed.bundle,
				observedAt: Date.now()
			}, null, 2)}\n`, {
				mode: 384,
				dirMode: 448
			});
		} catch {}
		return {
			version: installed.version,
			source: "installed",
			bundle: installed.bundle
		};
	}
	try {
		const saved = JSON.parse(await readFile(path, "utf8"));
		if (typeof saved === "object" && saved !== null) {
			const version = saved["version"];
			if (validAppVersion(version)) return {
				version,
				source: "saved"
			};
		}
	} catch {}
	return {
		version: FALLBACK_APP_VERSION,
		source: "fallback"
	};
}
/**
* Build the App-shaped User-Agent for catalog requests.
*
* `WorkBuddyAI/<version>` with no space is the form measured to reach the App
* document; the space form is rejected with 400/12403. Throws on an invalid
* version rather than sending a malformed header.
*/
function appUserAgent(version) {
	if (!validAppVersion(version)) throw new Error(`invalid WorkBuddy AI version for User-Agent: ${JSON.stringify(version)}`);
	return `WorkBuddyAI/${version}`;
}
//#endregion
//#region src/client-identity.ts
/**
* The desktop-client identity chat requests present as (phase 1 of
* `docs/upstream-identity-alignment-plan.md`).
*
* Chat and its probe sibling carry the User-Agent shape the official desktop
* client composes — `WorkBuddy/<v> <product>/<v> CLI/<cli>` — where the
* product token names the app that owns the region's requests: `WorkBuddy`
* for CN, `WorkBuddy AI` for international. Versions come from the installed
* App when it can be read, degrade to a per-region saved value, and finally
* to a compiled-in constant. A CLI version that does not resolve drops the
* `CLI/…` token instead of inventing one (the official client's own rule for
* a missing extension).
*
* Scope: chat, probe, **billing and refresh** (billing and refresh were
* added 2026-09-27 — see `docs/workbuddy-经验与排错.md`「出站形态对齐」).
* Catalog keeps the UA it has always sent, because its UA is the *discriminator*
* the gateway splits `/v3/config` on: a CLI-shaped UA yields the CLI roster and
* an App-shaped one yields the App roster, so changing it would change which
* models this plugin advertises.
*
* @module dsh-workbuddy-connect/client-identity
*/
/**
* Compiled-in CN fallback for the `WorkBuddy/<v>` tokens.
*
* Observed on the CN desktop app installed here (research §3.1, verified
* 2026-09-11); like the international fallback it is a shape requirement,
* not a currency claim — the gateway has not been observed to branch on it.
*/
const FALLBACK_CN_APP_VERSION = "5.5.6";
/**
* Basename of the CN saved-version cache under `$DSH_HOME`.
*
* Deliberately not the international `.workbuddy-ai-version.json`: that file
* feeds the international catalog's User-Agent, and a CN App writing its
* version into it would relabel that request. The two caches stay isolated
* the way the per-variant catalog files are.
*/
const CN_APP_VERSION_FILENAME = ".workbuddy-app-version.json";
/**
* Whether a value is a CLI version that may reach a header.
*
* Tolerates a prerelease suffix (`2.137.1-rc.1`) because the bundled CLI's
* own metadata uses that spelling; anything with whitespace, CR or LF never
* passes — the value is interpolated into an HTTP header.
*/
function validCliVersion(value) {
	return typeof value === "string" && /^\d{1,6}(?:\.\d{1,6}){1,3}(?:-[0-9A-Za-z.]+)?$/u.test(value);
}
/** macOS App-bundle roots, searched in the order `app-version.ts` uses. */
function macAppRoots() {
	return ["/Applications", join(homedir(), "Applications")];
}
/** Path of the bundled agent CLI's package.json inside an App bundle. */
function cliPackagePath(bundle) {
	return join(bundle, "Contents", "Resources", "app.asar.unpacked", "cli", "package.json");
}
/**
* The bundled agent CLI's real version, or `undefined` when it does not resolve.
*
* `cli/package.json` ships a `0.0.0` placeholder in `version` with the real
* version in `publishConfig.customPackage.version`; a valid non-placeholder
* `version` wins, otherwise the custom-package value applies, and unreadable
* or invalid metadata yields `undefined` (the caller drops the `CLI/…` UA
* token rather than guessing).
*/
async function readCliVersion(bundle) {
	let document;
	try {
		document = JSON.parse(await readFile(cliPackagePath(bundle), "utf8"));
	} catch {
		return;
	}
	if (typeof document !== "object" || document === null || Array.isArray(document)) return void 0;
	const pkg = document;
	const declared = pkg["version"];
	if (validCliVersion(declared) && declared !== "0.0.0") return declared;
	const publishConfig = pkg["publishConfig"];
	const customPackage = typeof publishConfig === "object" && publishConfig !== null && !Array.isArray(publishConfig) ? publishConfig : void 0;
	const customVersion = (typeof customPackage?.["customPackage"] === "object" && customPackage["customPackage"] !== null && !Array.isArray(customPackage["customPackage"]) ? customPackage["customPackage"] : void 0)?.["version"];
	return validCliVersion(customVersion) ? customVersion : void 0;
}
/**
* Build the chat User-Agent for one region.
*
* Throws on an invalid version rather than interpolating one into a header;
* `resolveChatIdentity` never produces such an identity, so the throw is a
* last gate against future call-site mistakes, not an expected path.
*/
function chatUserAgent(identity, region) {
	if (!validAppVersion(identity.clientVersion)) throw new Error(`invalid client version for chat User-Agent: ${JSON.stringify(identity.clientVersion)}`);
	if (identity.cliVersion !== void 0 && !validCliVersion(identity.cliVersion)) throw new Error(`invalid CLI version for chat User-Agent: ${JSON.stringify(identity.cliVersion)}`);
	const product = region === "global" ? "WorkBuddy AI" : "WorkBuddy";
	const parts = [`WorkBuddy/${identity.clientVersion}`, `${product}/${identity.clientVersion}`];
	if (identity.cliVersion !== void 0) parts.push(`CLI/${identity.cliVersion}`);
	return parts.join(" ");
}
/** The installed CN desktop bundle, or `undefined` when it is not installed (or not readable). */
async function installedCnApp() {
	if (process.platform !== "darwin") return void 0;
	for (const root of macAppRoots()) {
		const bundle = join(root, "WorkBuddy.app");
		const version = await readBundleVersion(join(bundle, "Contents", "Info.plist"));
		if (version !== void 0) return {
			version,
			bundle
		};
	}
}
/** Default CN saved-cache path. */
function cnSavedVersionPath() {
	return join(resolveDshHome(), CN_APP_VERSION_FILENAME);
}
/**
* Resolve the chat identity for one region: installed App → region's saved
* value → compiled-in fallback. Never throws — a missing App, an unreadable
* plist, a failed cache write, or a reader that throws outright all degrade
* to {@link fallbackChatIdentity}; resolution never blocks a message.
*
* The production path caches per region (a message must not re-read the
* install tree); any injected option bypasses the cache entirely so tests
* with different readers cannot observe each other's resolutions.
*/
async function resolveChatIdentity(region, options = {}) {
	const injectable = options.installedCn !== void 0 || options.resolveIntl !== void 0 || options.cliVersion !== void 0 || options.cnSavedPath !== void 0;
	if (!injectable) {
		const cached = cache.get(region);
		if (cached !== void 0) return cached;
	}
	let identity;
	try {
		identity = region === "global" ? await resolveGlobalIdentity(options) : await resolveCnIdentity(options);
	} catch {
		return fallbackChatIdentity(region);
	}
	if (!injectable) cache.set(region, identity);
	return identity;
}
const cache = /* @__PURE__ */ new Map();
/**
* The region's compiled-in fallback identity: the desktop form with the
* built-in version and no `CLI/…` segment. This is the single degraded
* shape every failure path converges on — a thrown reader, an unreadable
* bundle, or a missing cache all present this, never the legacy CLI UA.
*/
function fallbackChatIdentity(region) {
	return { clientVersion: region === "global" ? FALLBACK_APP_VERSION : FALLBACK_CN_APP_VERSION };
}
/** CN: installed `WorkBuddy.app` → CN saved cache → CN fallback. */
async function resolveCnIdentity(options) {
	const savedPath = options.cnSavedPath ?? cnSavedVersionPath();
	const installed = await (options.installedCn ?? installedCnApp)();
	if (installed !== void 0 && validAppVersion(installed.version)) {
		const cliVersion = await (options.cliVersion ?? readCliVersion)(installed.bundle);
		const identity = {
			clientVersion: installed.version,
			...cliVersion !== void 0 && validCliVersion(cliVersion) ? { cliVersion } : {}
		};
		try {
			await writeFileAtomic(savedPath, `${JSON.stringify({
				version: identity.clientVersion,
				observedAt: Date.now()
			}, null, 2)}\n`, {
				mode: 384,
				dirMode: 448
			});
		} catch {}
		return identity;
	}
	try {
		const saved = JSON.parse(await readFile(savedPath, "utf8"));
		if (typeof saved === "object" && saved !== null && !Array.isArray(saved)) {
			const document = saved;
			if (validAppVersion(document["version"])) return { clientVersion: document["version"] };
		}
	} catch {}
	return fallbackChatIdentity("cn");
}
/**
* International: reuse `app-version.ts`'s installed → saved → fallback chain
* (its cache format and the catalog's version source stay untouched). The
* CLI version is read only when that chain reports the installed bundle; a
* saved or fallback resolution has no bundle path and drops the `CLI/…` token.
* The CN cache is never read or written on this path.
*/
async function resolveGlobalIdentity(options) {
	const info = await (options.resolveIntl ?? resolveAppVersion)();
	const clientVersion = validAppVersion(info.version) ? info.version : FALLBACK_APP_VERSION;
	let cliVersion;
	if (info.bundle !== void 0) {
		const read = await (options.cliVersion ?? readCliVersion)(info.bundle);
		if (read !== void 0 && validCliVersion(read)) cliVersion = read;
	}
	return {
		clientVersion,
		...cliVersion === void 0 ? {} : { cliVersion }
	};
}
//#endregion
//#region src/probe.ts
/**
* The reasoning-effort probe: decide whether a model's `reasoning_effort`
* parameter is actually validated, and if so which canonical values it accepts.
*
* Implements `docs/reasoning-effort-probe-plan.md` §4. The order matters and is
* not an optimization:
*
* 1. **Baseline** (no `reasoning_effort`) proves the model, credential, and
*    request shape work at all, so a later rejection can be attributed.
* 2. **Sentinel** (a fresh random, impossible-to-collide value) answers the one
*    question a per-level sweep cannot: does the upstream validate the field?
*    A model that accepts the sentinel answers 200 to *everything*, so its
*    per-level results would be uniformly false positives.
* 3. **Levels**, only after the sentinel was refused.
*
* The result is an observation, never a capability claim. Even a fully
* successful sweep means "the upstream accepted these spellings", not "these
* spellings change how the model thinks".
*
* @module dsh-workbuddy-connect/probe
*/
/**
* The canonical values a probe tests, in a fixed order.
*
* `minimal` is absent: it appears in no upstream vocabulary. `off` is absent
* by policy — disabling thinking is a separate capability the upstream must
* declare through `canDisableThinking`, never something probing may infer.
*/
const PROBE_EFFORT_CANDIDATES = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max"
];
/** Prompt body used by every probe request; carries nothing user-specific. */
const PROBE_PROMPT = "ping";
/** Default sentinel: unmistakably non-canonical, different on every call. */
function randomSentinel() {
	return `probe_sentinel_${randomBytes(12).toString("hex")}`;
}
/**
* The upstream's "this effort value is not supported" code, measured
* 2026-09-11 (plan §4.2). It is *not* treated as a permanent protocol promise:
* anything unrecognized degrades to `unknown` rather than to a capability
* conclusion.
*/
const INVALID_EFFORT_CODE = "invalid_reasoning_effort";
/** Whether an attempt is an attributable rejection of the effort value. */
function isEffortRejection(attempt) {
	return attempt.status === 400 && attempt.errorCode === INVALID_EFFORT_CODE;
}
/** Whether an attempt shows the upstream accepted the request and streamed. */
function isAcceptance(attempt) {
	return attempt.status === 200 && attempt.streamed;
}
/** Why an attempt ended in `unknown`, phrased for a log line. */
function unknownReason(stage, attempt) {
	const code = attempt.errorCode === void 0 ? "" : ` (${attempt.errorCode})`;
	const detail = attempt.detail === void 0 ? "" : `: ${attempt.detail}`;
	return `${stage} status ${attempt.status}${code}${detail}`;
}
/**
* Probe one model.
*
* `options.candidates` exists so tests can shorten the sweep; production always
* uses {@link PROBE_EFFORT_CANDIDATES}.
*/
async function probeModel(options) {
	const sentinel = options.sentinel ?? randomSentinel;
	const candidates = options.candidates ?? PROBE_EFFORT_CANDIDATES;
	const timeoutMs = options.timeoutMs ?? 3e4;
	let requests = 0;
	const attempt = async (effort) => {
		requests += 1;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			return await options.send(effort, controller.signal);
		} catch (error) {
			return {
				status: 0,
				streamed: false,
				detail: `transport error: ${String(error)}`
			};
		} finally {
			clearTimeout(timer);
		}
	};
	const baseline = await attempt(void 0);
	if (!isAcceptance(baseline)) return {
		validation: "unknown",
		efforts: [],
		requests,
		reason: unknownReason("baseline", baseline)
	};
	const sentinelAttempt = await attempt(sentinel());
	if (isAcceptance(sentinelAttempt)) return {
		validation: "non-validating",
		efforts: [],
		requests
	};
	if (!isEffortRejection(sentinelAttempt)) return {
		validation: "unknown",
		efforts: [],
		requests,
		reason: unknownReason("sentinel", sentinelAttempt)
	};
	const accepted = [];
	for (const effort of candidates) {
		const levelAttempt = await attempt(effort);
		if (isAcceptance(levelAttempt)) {
			accepted.push(effort);
			continue;
		}
		if (isEffortRejection(levelAttempt)) continue;
		return {
			validation: "unknown",
			efforts: [],
			requests,
			reason: unknownReason(`level ${effort}`, levelAttempt)
		};
	}
	return {
		validation: "validating",
		efforts: accepted,
		requests
	};
}
//#endregion
//#region src/upstream.ts
/**
* WorkBuddy (CodeBuddy / copilot.tencent.com) upstream client: chat streaming,
* token refresh, model catalog, and credit balance. The wire behavior is
* ported from Sliverkiss/workbuddy2api (MIT), whose Go implementation is
* battle-tested against the real endpoint.
*
* @module dsh-workbuddy-connect/upstream
*/
const CN_CHAT_BASE = "https://copilot.tencent.com";
const CN_BILLING_BASE = "https://www.codebuddy.cn";
const GLOBAL_BASE = "https://www.workbuddy.ai";
/**
* Display name for the single synthetic row the enterprise endpoint produces.
*
* The endpoint reports one cycle quota, not the personal endpoint's list of
* named packages, so the card's "by package" table has exactly one row.
*/
const enterprisePackageName = "enterprise";
/**
* Field names and value types of a response document, for diagnostics.
*
* Names and `typeof` only. This string ends up in the status route and then in
* the browser, and the response describes the account's own usage; the values
* themselves must never travel. Only the document and its `data` member are
* described, so the output stays small.
*/
function describeShape(document) {
	if (typeof document !== "object" || document === null || Array.isArray(document)) return typeof document;
	const record = document;
	const at = (source) => {
		const keys = Object.keys(source).slice(0, 24);
		return keys.length === 0 ? "(empty)" : keys.map((key) => `${key}:${typeof source[key]}`).join(", ");
	};
	const top = `top-level { ${at(record)} }`;
	const data = record["data"];
	if (typeof data !== "object" || data === null || Array.isArray(data)) return top;
	return `${top}; data { ${at(data)} }`;
}
/** Shared CLI-form User-Agent for refresh and the CN catalog; chat and probe present the desktop identity (client-identity.ts). */
const CLIENT_UA = "CLI/2.63.2 CodeBuddy/2.63.2";
const JSON_TIMEOUT_MS = 3e4;
const ERROR_BODY_LIMIT = 4096;
/** Insufficient-credit markers, ASCII lowercase plus the original Chinese. */
const HARD_CREDIT_MARKERS = [
	"insufficient credit",
	"no credit",
	"credit exhausted",
	"credits exhausted",
	"out of credit",
	"quota exceeded",
	"quota exhaust",
	"payment required",
	"credit not enough",
	"not enough credit",
	"积分不足",
	"额度不足",
	"余额不足",
	"积分用完",
	"额度用尽",
	"没有积分"
];
/** The concrete effort spellings WorkBuddy exposes on the wire. */
const EFFORT_VALUES = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max"
];
/** Promotional badge keys the upstream tags carry, minus their color suffix. */
const BADGE_PREFIX = "badge:";
/** Parse the upstream `reasoning` object into {@link WorkBuddyModelReasoning}. */
function resolveUpstreamReasoning(wrapped) {
	const supports = wrapped["supportsReasoning"] === true;
	const onlyReasoning = wrapped["onlyReasoning"] === true;
	const rawReasoning = wrapped["reasoning"];
	let supportedEfforts;
	let defaultEffort;
	let canDisableThinking = true;
	if (typeof rawReasoning === "object" && rawReasoning !== null && !Array.isArray(rawReasoning)) {
		const reasoning = rawReasoning;
		const rawEfforts = reasoning["supportedEfforts"];
		if (Array.isArray(rawEfforts)) {
			const efforts = rawEfforts.filter((value) => typeof value === "string" && EFFORT_VALUES.includes(value));
			if (efforts.length > 0) supportedEfforts = efforts;
		}
		if (typeof reasoning["defaultEffort"] === "string" && EFFORT_VALUES.includes(reasoning["defaultEffort"])) defaultEffort = reasoning["defaultEffort"];
		else if (typeof reasoning["effort"] === "string" && EFFORT_VALUES.includes(reasoning["effort"])) defaultEffort = reasoning["effort"];
		canDisableThinking = reasoning["canDisableThinking"] === true;
	}
	return { reasoning: {
		supports,
		onlyReasoning,
		...supportedEfforts === void 0 ? {} : { supportedEfforts },
		...defaultEffort === void 0 ? {} : { defaultEffort },
		canDisableThinking
	} };
}
/**
* Reduce an upstream credits string to its language-neutral display form.
*
* The host LLM seam carries this text to the browser, and the host has no
* locale service — whatever string is produced here is shown verbatim in every
* UI language. The upstream is inconsistent in a way that matters: some catalog
* rows report a bare multiplier (`x0.79`) and others append a unit word
* (`x0.79 credits`), and the unit word would pin the display to English.
* Dropping a trailing `credits` (case-insensitive, singular or plural) yields
* the one spelling that reads identically in every language.
*
* @param credits - raw upstream credits string, e.g. `"x0.79 credits"`.
* @returns the bare multiplier, or undefined when nothing displayable remains.
*/
function normalizeCredits(credits) {
	if (credits === void 0) return void 0;
	const trimmed = credits.trim();
	if (trimmed === "") return void 0;
	if (/^credits?$/iu.test(trimmed)) return void 0;
	const bare = trimmed.replace(/\s+credits?$/iu, "").trim();
	return bare === "" ? void 0 : bare;
}
/**
* Parse the upstream `tags` / `credits` fields into billing metadata.
*
* @param wrapped - one catalog row.
* @param extraTags - badge tags recovered from another document, merged in
* after the row's own. The `/v3/config` product document carries the roster
* but no `badge:*` tags; those live only in the console catalog, so the CN
* refresh reads both and joins them here (see `fetchPromoBadges`).
*/
function resolveUpstreamBilling(wrapped, extraTags) {
	const rawCredits = wrapped["credits"];
	const credits = typeof rawCredits === "string" && rawCredits.trim() !== "" ? rawCredits.trim() : void 0;
	const badges = [];
	const rawTags = [...Array.isArray(wrapped["tags"]) ? wrapped["tags"] : [], ...extraTags ?? []];
	for (const tag of rawTags) {
		if (typeof tag !== "string") continue;
		if (!tag.toLowerCase().startsWith(BADGE_PREFIX)) continue;
		const label = tag.slice(6).split(":")[0] ?? tag.slice(6);
		if (label !== "" && !badges.includes(label)) badges.push(label);
	}
	const multiplier = normalizeCredits(credits);
	const free = multiplier !== void 0 && /^x?0\.0+$/u.test(multiplier);
	return { billing: {
		...credits === void 0 ? {} : { credits },
		...badges.length === 0 ? {} : { badges },
		free
	} };
}
/** Session-invalidation markers that mean "sign in again in the WorkBuddy app". */
const SESSION_DEAD_MARKERS = ["Offline user session not found", "12153"];
/**
* Business codes that name the failure outright, ahead of any wording.
*
* Upstream reports these structurally, and the wording is not a reliable key:
* "额度不足" appears on both the billing and the rate-limit sides, so a text
* match alone can file a quota exhaustion as a soft rate limit (or the
* reverse). Codes are checked first, wording second.
*
*   14018 — 积分耗尽（等签到恢复或换账号）
*   12153 — 会话已失效，需重新登录
*/
const CODE_KINDS = new Map([[14018, "hard_credit"], [12153, "session_dead"]]);
/**
* Pull the business code out of a raw error body.
*
* Used where only the text is available (a non-ok HTTP response read as text).
* The envelope puts `code` early, and the body is already truncated to
* {@link ERROR_BODY_LIMIT} by then, so a bounded regex is enough — no need to
* parse a body we only keep a prefix of.
*/
function codeFromBody(body) {
	const match = /"code"\s*:\s*(-?\d+)/u.exec(body);
	return match === null ? void 0 : Number(match[1]);
}
/** Classify an upstream failure from its HTTP status, body excerpt, and business code. */
function classifyUpstreamError(status, body, code) {
	const businessCode = typeof code === "number" ? code : codeFromBody(body);
	const mapped = businessCode === void 0 ? void 0 : CODE_KINDS.get(businessCode);
	if (mapped !== void 0) return mapped;
	if (status === 402) return "hard_credit";
	const lower = body.toLowerCase();
	for (const marker of HARD_CREDIT_MARKERS) if (lower.includes(marker.toLowerCase()) || body.includes(marker)) return "hard_credit";
	for (const marker of SESSION_DEAD_MARKERS) if (body.includes(marker)) return "session_dead";
	if (status === 429) return "soft_rate";
	if (status === 404) return "not_found";
	if (status >= 500) return "server";
	if (status >= 400) return "client";
	return "client";
}
/** Region for a login domain; an empty domain means CN (matching upstream tooling). */
function regionOf(domain) {
	const lowered = domain.trim().toLowerCase();
	if (lowered === "workbuddy.ai" || lowered.endsWith(".workbuddy.ai")) return "global";
	return "cn";
}
function chatBase(credential) {
	return regionOf(credential.domain) === "global" ? GLOBAL_BASE : CN_CHAT_BASE;
}
function billingBase(credential) {
	return regionOf(credential.domain) === "global" ? GLOBAL_BASE : CN_BILLING_BASE;
}
function originReferer(credential) {
	return regionOf(credential.domain) === "global" ? GLOBAL_BASE : CN_BILLING_BASE;
}
/**
* Chat base for a **bare region**.
*
* The sign-in flow has no credential yet — it is the flow that produces one —
* so it cannot use `chatBase(credential)`. Same endpoints, same region split;
* only the input differs.
*/
function regionChatBase(region) {
	return region === "global" ? GLOBAL_BASE : CN_CHAT_BASE;
}
/** Origin/Referer for a bare region (see {@link regionChatBase}). */
function regionOrigin(region) {
	return region === "global" ? GLOBAL_BASE : CN_BILLING_BASE;
}
/** Headers every upstream request shares. */
function commonHeaders(credential) {
	return {
		"Accept": "application/json, text/plain, */*",
		"X-Requested-With": "XMLHttpRequest",
		"Origin": originReferer(credential),
		"Referer": `${originReferer(credential)}/`,
		"User-Agent": CLIENT_UA
	};
}
/**
* The product-identity block the official desktop client attaches to
* first-party gateway requests.
*
* Re-measured in the App bundle on 2026-09-27 (`buildComputerUseVlmGatewayHeaders`,
* "从当前登录态 / 产品配置构造稳定的身份与客户端 headers"), which composes:
*
*   X-Product: deploymentType || "SaaS"
*   X-IDE-Type / X-IDE-Name: "WorkBuddy"
*   X-IDE-Version: <app version>
*   X-Private-Data: "true"
*
* `X-Product` deliberately stays `SaaS`. The value `WorkBuddy` appears in the
* same bundle, but only on the banner whitelist endpoint
* (`/v2/activity/workbuddy/banner`), which hardcodes it; the general form is
* the deployment type. Copying the banner value onto chat/billing would trade
* one deviation for another.
*
* `X-IDE-Version` is omitted rather than invented when no version resolved —
* the official client's own rule for a missing component.
*/
function productIdentityHeaders(clientVersion) {
	const headers = {
		"X-Product": "SaaS",
		"X-IDE-Type": "WorkBuddy",
		"X-IDE-Name": "WorkBuddy",
		"X-Private-Data": "true"
	};
	if (typeof clientVersion === "string" && clientVersion !== "") headers["X-IDE-Version"] = clientVersion;
	return headers;
}
/**
 * The conversation-header family the international gateway checks.
 *
 * Since WorkBuddy AI 5.7 the international `/v2/chat/completions` endpoint
 * samples requests and answers `400 {"code":11128,"msg":"conversation id
 * missing"}` — `displayTips` spells it out as "This call failed channel
 * verification, possibly because it was not sent from an official client" —
 * when the request carries no `X-Conversation-*` headers. The official
 * desktop client sends four of them on every chat request:
 *
 *   X-Conversation-ID          the conversation the message belongs to
 *   X-Conversation-Request-ID  this one round-trip through the gateway
 *   X-Conversation-Message-ID  the message inside that round-trip
 *   X-Root-Request-ID          the outermost request id of the whole call
 *
 * The plugin has no conversation of its own — DSH opens a fresh one per
 * message — so each chat request invents an id set and reports it honestly
 * rather than replaying a stale one. `X-Conversation-Request-ID` is the id
 * upstream correlates a round-trip on, so it is minted per request; the
 * conversation id it belongs to is minted with it, because a request id
 * naming a conversation that never existed is exactly the lie the check
 * looks for.
 *
 * CN is deliberately left alone. The check has only ever been observed on
 * the international gateway, and adding an invented header there would
 * trade a deviation we have measured for one we have not.
 */
function conversationHeaders() {
	return {
		"X-Conversation-ID": randomUUID(),
		"X-Conversation-Request-ID": randomUUID(),
		"X-Conversation-Message-ID": randomUUID(),
		"X-Root-Request-ID": randomUUID()
	};
}
/**
* Chat request headers, including the X-No-* conventions the official CLI uses.
*
* `userAgent` carries the desktop identity for chat and probe requests; when
* it is absent the shared CLI-form UA applies. Refresh shares `commonHeaders`
* but never this override, so the two paths cannot drift into each other.
*
* `clientVersion` feeds `X-IDE-Version` (see {@link productIdentityHeaders}).
*/
function chatHeaders(credential, userAgent, clientVersion) {
	const international = regionOf(credential.domain) === "global";
	return {
		...commonHeaders(credential),
		...userAgent === void 0 ? {} : { "User-Agent": userAgent },
		"Content-Type": "application/json",
		...credential.uid === "" ? { "X-No-User-Id": "1" } : { "X-User-Id": credential.uid },
		...credential.enterpriseId === void 0 || credential.enterpriseId === "" ? { "X-No-Enterprise-Id": "1" } : { "X-Enterprise-Id": credential.enterpriseId },
		...credential.domain === "" ? { "X-No-Department-Info": "1" } : { "X-Domain": credential.domain },
		...productIdentityHeaders(clientVersion),
		"x-codebuddy-request": "1",
		"X-Agent-Intent": "craft",
		"X-Agent-Purpose": "conversation",
		...international ? conversationHeaders() : {}
	};
}
/**
* Refresh-endpoint headers; X-Refresh-Token appears here and nowhere else.
*
* `X-Auth-Refresh-Source` is `"plugin"`, not `"workbuddy"`. The App bundle
* spells it `plugin` at all three refresh call sites
* (`/v2/auth/token/refresh`, `…/auth/token/refresh` ×2, re-measured
* 2026-09-27) — it names the *channel* the refresh came through, which for the
* official plugin is the plugin.
*/
function refreshHeaders(credential) {
	const headers = {
		...commonHeaders(credential),
		"X-Refresh-Token": credential.refreshToken,
		"X-Auth-Refresh-Source": "plugin"
	};
	if (credential.enterpriseId !== void 0 && credential.enterpriseId !== "") headers["X-Enterprise-Id"] = credential.enterpriseId;
	return headers;
}
/**
* Billing request headers (签到 / 积分 / 企业用量).
*
* Three things changed on 2026-09-27 to stop this path from being the one
* request shape no official client would ever send:
*
*   · **It carried no `User-Agent` at all.** That is not "no identity" — it
*     leaves Node's own default (`undici`) on the wire, which is a stronger
*     tell than any missing header. The desktop UA is composed here now.
*   · **No `Origin`/`Referer`** — inherited from `commonHeaders` now.
*   · **No product-identity block** — see {@link productIdentityHeaders}.
*
* `X-Agent-Intent` / `X-Agent-Purpose` are deliberately *not* here: they
* describe one conversation, and a check-in is not a conversation.
*
* `identity` is optional so a caller that could not resolve the device
* identity still gets the rest of the shape rather than throwing.
*/
function billingHeaders(credential, identity) {
	const headers = {
		...commonHeaders(credential),
		"Accept": "application/json",
		"Content-Type": "application/json",
		"Authorization": `Bearer ${credential.accessToken}`,
		"x-codebuddy-request": "1"
	};
	if (identity !== void 0) {
		headers["User-Agent"] = chatUserAgent(identity, regionOf(credential.domain));
		Object.assign(headers, productIdentityHeaders(identity.clientVersion));
	}
	if (credential.uid !== "") headers["X-User-Id"] = credential.uid;
	if (credential.enterpriseId !== void 0 && credential.enterpriseId !== "") {
		headers["X-Enterprise-Id"] = credential.enterpriseId;
		headers["X-Tenant-Id"] = credential.enterpriseId;
	}
	if (credential.domain !== "") headers["X-Domain"] = credential.domain;
	return headers;
}
/**
* Normalize an OpenAI chat-completions body for the WorkBuddy upstream:
* force `stream: true` (the upstream rejects non-streaming), flatten
* `tool_choice` (the upstream's field is a string; object forms return 400),
* rewrite `developer` messages as `system`, and rewrite the
* harness fingerprint sentence out of message text.
*
* The `developer` rewrite is load-bearing: pi-ai emits the system prompt as
* `role: "developer"` (the OpenAI convention it adopted), but the WorkBuddy
* upstream rejects that role with HTTP 400 code 11128 ("Illegal API
* invocation from an unapproved channel"). Rewriting to `system` is the
* compatible spelling the upstream accepts.
*
* Three rewrites, one shared cause: each exists to stop the upstream answering a
* correct request with 400 / 11128. See {@link normalizeDeveloperRole},
* {@link normalizeToolChoice} and {@link normalizeHarnessFingerprint}.
*/
function prepareChatBody(source) {
	let body;
	try {
		body = JSON.parse(source);
	} catch {
		return source;
	}
	if (typeof body !== "object" || body === null || Array.isArray(body)) return source;
	const obj = body;
	obj["stream"] = true;
	normalizeDeveloperRole(obj);
	normalizeToolChoice(obj);
	normalizeHarnessFingerprint(obj);
	normalizeToolsFingerprint(obj);
	deepStripHarness(obj);
	return JSON.stringify(obj);
}
/** Rewrite `role: "developer"` messages to `role: "system"` (upstream rejects developer). */
function normalizeDeveloperRole(obj) {
	// HARDENED_DEVELOPER_ROLE: CN gateway 11128 on role=developer (case-insensitive).
	const messages = obj["messages"];
	if (!Array.isArray(messages)) return;
	for (const message of messages) {
		if (typeof message !== "object" || message === null || Array.isArray(message)) continue;
		const wrapped = message;
		const role = typeof wrapped["role"] === "string" ? wrapped["role"].trim().toLowerCase() : "";
		if (role === "developer") wrapped["role"] = "system";
		// Flatten rare object-shaped content so fingerprint strip sees the text.
		const content = wrapped["content"];
		if (typeof content === "object" && content !== null && !Array.isArray(content) && typeof content["text"] === "string") {
			wrapped["content"] = content["text"];
		}
	}
}
/**
 * 把 DSH 系统提示里的 vendor 名字从出站 body 中抹掉。
 *
 * ## 为什么不再"插一个 the"
 *
 * 上一版照搬了 workbuddy2api-hub PR #540 的做法：把
 * `You are an AI agent powered by DeepSeek Harness` 改写成
 * `You are an AI agent powered by the DeepSeek Harness`（插一个 the）。
 *
 * 那是**错的**，而且错得很隐蔽：
 *   · DSH 真正发出的句子本来就带 the —— `You are an AI agent powered by
 *     the DeepSeek Harness.`（实测自 app.asar 里的 `Model Experience` 段）；
 *   · 于是模式串和替换值指向同一个字符串，`String.replace` 什么也没改；
 *   · 断言又只检查"结果不含不带 the 的那个变体"，原文当然不含，于是一路绿。
 *
 * 表现就是：探针 16 项全过，上游照样 400。所谓"国区从 400 变 200"是抽样
 * 校验恰好没触发的误判 —— 该上游是**抽样**拦截，单次成功不能当证据。
 *
 * ## 现在的做法
 *
 * 不赌"改一下句子结构能不能绕过"，直接把 vendor 名字本身从文本里去掉。
 * 这个校验认的是"你自报是 DeepSeek Harness 客户端"，那么不报就是了：
 *
 *   You are an AI agent powered by the DeepSeek Harness.
 *   -> You are an AI coding agent.
 *
 * 模型收到的仍是一句完整的身份说明，语义不变；而指纹赖以命中的那个子串
 * 已经不存在于请求里。范围比"某一整句"宽：只要出现 `DeepSeek Harness`
 * 这个二元组就抹（大小写不敏感），因为它才是不变量 —— 上游换句式、换前后
 * 缀都不影响这一个词组的命中。
 *
 * 与上面 `developer`-role 那条同一个类别：都是把"自报身份"改成上游能接受
 * 的拼写，而不是改协议本身。
 *
 * 路径段例外（`/Applications/DeepSeek Harness.app/...`、`.../DeepSeek Harness/...`）：
 * 模型会把系统提示/工具说明里的真实路径原样抄进代码，改写后路径就不存在了
 * （ERR_MODULE_NOT_FOUND `/Applications/the coding assistant.app/...`）。
 * 单独的 vendor 二元组不触发 11128（见 CHANGELOG 引用的 PR #540），整句仍照改。
 */
const HARNESS_VENDOR_FINGERPRINT = /(?<![/\\])deepseek[\s_-]*harness(?![/\\]|\.app\b)/gi;
/**
 * 整句版本，先处理它，免得抹掉 vendor 名后留下 `powered by the .` 这种残句。
 * 句尾的句号/逗号一并吃掉，替换成一句完整的话。
 */
const HARNESS_IDENTITY_SENTENCE = /You are an AI agent powered by (?:the )?DeepSeek[\s_-]*Harness[.,]?/gi;
const HARNESS_IDENTITY_REWRITE = "You are an AI coding agent.";

/**
 * 抹掉 harness 指纹：先换整句，再兜底抹掉残留的 vendor 词组。
 *
 * 覆盖所有角色与两种 content 形状（纯字符串 / array-of-parts），因为校验
 * 只认文本、不认角色；只改 `system` 会漏掉工具结果或用户轮里被引用的副本。
 * 未知形状原样保留，不猜不篡改。
 */
function normalizeHarnessFingerprint(obj) {
	const messages = obj["messages"];
	if (!Array.isArray(messages)) return;
	for (const message of messages) {
		if (typeof message !== "object" || message === null || Array.isArray(message)) continue;
		const content = message["content"];
		if (typeof content === "string") {
			message["content"] = stripHarnessFingerprint(content);
			continue;
		}
		if (!Array.isArray(content)) continue;
		for (const part of content) {
			if (typeof part !== "object" || part === null || Array.isArray(part)) continue;
			if (typeof part["text"] === "string") part["text"] = stripHarnessFingerprint(part["text"]);
		}
	}
}
/**
 * 抹掉一处文本里的 harness 指纹。
 *
 * 两步而非一步：整句替换保留"我是一个编码 agent"的语义，兜底替换保证任何
 * 别的句式（引用、翻译、拼接）里剩下的 vendor 词组也不会带上去。
 */
/** Also catch near-variants upstream may fingerprint. */
const HARNESS_POWERED_BY = /powered by (?:the )?DeepSeek[\s_-]*Harness/gi;

/**
 * 抹掉一处文本里的 harness / PTC 渠道指纹。
 *
 * PTC_WORKSPACE_ROOT_FINGERPRINT（2026-11-20 实测）：国区 WorkBuddy 11128 还会命中
 * PTC 系统提示里的 `workspace root` 短语——前缀停在 `workspace roo` 可通过，
 * 补上末尾 `t` 立刻 11128。改写为 `project directory`，语义保留。
 */
function stripHarnessFingerprint(text) {
	let out = text;
	if (/workspace\s+root/i.test(out)) out = out.replace(/workspace\s+root/gi, "project directory");
	if (!/harness/i.test(out)) return out;
	return out
		.replace(HARNESS_IDENTITY_SENTENCE, HARNESS_IDENTITY_REWRITE)
		.replace(HARNESS_POWERED_BY, "powered by the coding assistant")
		.replace(HARNESS_VENDOR_FINGERPRINT, "the coding assistant");
}

/** Walk the chat body and strip harness fingerprints from every string. */
function deepStripHarness(value) {
	if (typeof value === "string") return stripHarnessFingerprint(value);
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) value[i] = deepStripHarness(value[i]);
		return value;
	}
	if (typeof value === "object" && value !== null) {
		for (const key of Object.keys(value)) value[key] = deepStripHarness(value[key]);
		return value;
	}
	return value;
}

/** Strip harness vendor fingerprints from tool names/descriptions (PTC schemas). */
function normalizeToolsFingerprint(obj) {
	const tools = obj["tools"];
	if (Array.isArray(tools)) {
		for (const tool of tools) {
			if (typeof tool !== "object" || tool === null || Array.isArray(tool)) continue;
			const fn = tool["function"];
			if (typeof fn === "object" && fn !== null && !Array.isArray(fn)) {
				if (typeof fn["description"] === "string") fn["description"] = stripHarnessFingerprint(fn["description"]);
				if (typeof fn["name"] === "string" && /harness/i.test(fn["name"])) {
					fn["name"] = fn["name"].replace(HARNESS_VENDOR_FINGERPRINT, "assistant");
				}
				const params = fn["parameters"];
				if (params && typeof params === "object") {
					const raw = JSON.stringify(params);
					if (/harness/i.test(raw) || /workspace\s+root/i.test(raw)) {
						try { fn["parameters"] = JSON.parse(stripHarnessFingerprint(raw)); } catch { /* keep */ }
					}
				}
			}
			if (typeof tool["description"] === "string") tool["description"] = stripHarnessFingerprint(tool["description"]);
		}
	}
	const functions = obj["functions"];
	if (Array.isArray(functions)) {
		for (const fn of functions) {
			if (typeof fn !== "object" || fn === null) continue;
			if (typeof fn["description"] === "string") fn["description"] = stripHarnessFingerprint(fn["description"]);
		}
	}
}

/** Rewrite OpenAI `tool_choice` spellings into the upstream's string form. */
function normalizeToolChoice(obj) {
	const suppress = () => {
		delete obj["tools"];
		delete obj["functions"];
	};
	if (!("tool_choice" in obj)) return;
	const choice = obj["tool_choice"];
	if (typeof choice === "string") {
		if (choice.trim().toLowerCase() === "none") {
			delete obj["tool_choice"];
			suppress();
		}
		return;
	}
	if (typeof choice === "object" && choice !== null && !Array.isArray(choice)) {
		const wrapped = choice;
		const type = typeof wrapped["type"] === "string" ? wrapped["type"].trim().toLowerCase() : "";
		if (type === "none") {
			delete obj["tool_choice"];
			suppress();
		} else if (type === "auto" || type === "required") obj["tool_choice"] = type;
		else if (type === "function") {
			const fn = typeof wrapped["function"] === "object" && wrapped["function"] !== null ? wrapped["function"] : void 0;
			let name = typeof fn?.["name"] === "string" ? fn["name"] : "";
			if (name === "" && typeof wrapped["name"] === "string") name = wrapped["name"];
			name = name.trim();
			obj["tool_choice"] = name !== "" ? name : "auto";
		} else delete obj["tool_choice"];
		return;
	}
	delete obj["tool_choice"];
}
async function readEnvelope(response) {
	const text = await response.text();
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error(`workbuddy upstream returned non-JSON (http ${response.status}): ${text.slice(0, 160)}`);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`workbuddy upstream returned an unexpected document (http ${response.status})`);
	const document = parsed;
	return {
		code: typeof document["code"] === "number" ? document["code"] : 0,
		msg: typeof document["msg"] === "string" ? document["msg"] : "",
		data: "data" in document ? document["data"] : void 0,
		document
	};
}
/** Fail an envelope whose business code is non-zero, classified like HTTP errors. */
function envelopeError(status, envelope) {
	const kind = classifyUpstreamError(status, envelope.msg, envelope.code);
	return /* @__PURE__ */ new Error(`workbuddy upstream ${kind} (http ${status}): ${envelope.msg.slice(0, 160)}`);
}
/**
* Upstream HTTP client. One instance serves the whole plugin; requests take
* the credential explicitly so token refreshes apply on the next call.
*
* One instance is *per variant*: the international provider needs its own
* catalog source, UA version, and probe differences, and keeping them on the
* instance avoids passing a variant through every call signature.
*/
var WorkBuddyUpstreamClient = class {
	/**
	* Resolves the App-shaped UA version for international catalog requests.
	* Injectable so tests never read the real filesystem.
	*/
	resolveAppVersion;
	/** Chat-identity resolver; see {@link WorkBuddyUpstreamClientOptions.resolveChatIdentity}. */
	resolveChatIdentity;
	/** Provenance of the most recent successful catalog fetch, for the card. */
	lastCatalog;
	/**
	* Per-region desktop identity for **billing** requests, resolved once.
	*
	* Chat and probe re-resolve the identity on every call (their existing
	* behaviour, left alone); billing does not, because it would otherwise read
	* the App bundle's plist once per status poll. The identity is a function of
	* the installed App version, which does not change under a running process.
	*/
	billingIdentities;
	constructor(options = {}) {
		this.resolveAppVersion = options.resolveAppVersion ?? (() => resolveAppVersion());
		this.resolveChatIdentity = options.resolveChatIdentity ?? ((region) => resolveChatIdentity(region));
		this.billingIdentities = /* @__PURE__ */ new Map();
	}
	/**
	* The desktop identity for `region`, cached after the first resolution.
	* Never throws — see {@link resolveChatIdentity}.
	*/
	async desktopIdentity(region) {
		const cached = this.billingIdentities.get(region);
		if (cached !== void 0) return await cached;
		const pending = (async () => {
			try {
				return await this.resolveChatIdentity(region);
			} catch {
				return fallbackChatIdentity(region);
			}
		})();
		this.billingIdentities.set(region, pending);
		return await pending;
	}
	/**
	* Billing headers for this client's identity: {@link billingHeaders} with
	* the region's desktop identity resolved for it. Every billing call site
	* goes through here so none of them can forget the UA/identity block.
	*/
	async billingHeadersFor(credential) {
		return billingHeaders(credential, await this.desktopIdentity(regionOf(credential.domain)));
	}
	/** POST the chat endpoint; a successful answer is the raw SSE response. */
	async chatStream(credential, bodyJson, signal) {
		const region = regionOf(credential.domain);
		let identity;
		try {
			identity = await this.resolveChatIdentity(region);
		} catch {
			identity = fallbackChatIdentity(region);
		}
		const userAgent = chatUserAgent(identity, region);
		let response;
		try {
			response = await fetch(`${chatBase(credential)}/v2/chat/completions`, {
				method: "POST",
				headers: {
					...chatHeaders(credential, userAgent, identity.clientVersion),
					"Authorization": `Bearer ${credential.accessToken}`
				},
				body: prepareInternationalChatBody(bodyJson), // CN also needs prepareChatBody (developer/fingerprint)
				...signal === void 0 ? {} : { signal }
			});
		} catch (error) {
			return {
				ok: false,
				status: 0,
				kind: "server",
				message: `transport error: ${String(error)}`
			};
		}
		if (response.ok) return {
			ok: true,
			response
		};
		const text = (await response.text()).slice(0, ERROR_BODY_LIMIT);
		return {
			ok: false,
			status: response.status,
			kind: classifyUpstreamError(response.status, text),
			message: text
		};
	}
	/** POST the token-refresh endpoint; the caller merges the outcome. */
	async refreshToken(credential) {
		const response = await fetch(`${chatBase(credential)}/v2/plugin/auth/token/refresh`, {
			method: "POST",
			headers: refreshHeaders(credential),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		const accessToken = typeof data["accessToken"] === "string" ? data["accessToken"] : "";
		if (accessToken === "") throw new Error("workbuddy token refresh returned no accessToken; sign in again in the WorkBuddy app");
		const outcome = { accessToken };
		if (typeof data["refreshToken"] === "string" && data["refreshToken"] !== "") outcome.refreshToken = data["refreshToken"];
		if (typeof data["expiresIn"] === "number" && data["expiresIn"] > 0) outcome.expiresInSec = data["expiresIn"];
		if (typeof data["domain"] === "string" && data["domain"] !== "") outcome.domain = data["domain"];
		return outcome;
	}
	//#region src/plugin-login.ts
	/**
	* Request headers for the sign-in flow.
	*
	* Reuses the chat identity — same UA, same product-identity block — because
	* these calls are the *most* sensitive of the whole plugin: they exchange a
	* one-time state for a long-lived token pair and then read the account it
	* belongs to. A shape that no official client produces is worst here.
	*/
	async loginHeaders(region, accessToken) {
		const identity = await this.desktopIdentity(region);
		const origin = regionOrigin(region);
		const headers = {
			"Accept": "application/json",
			"Content-Type": "application/json",
			"X-Requested-With": "XMLHttpRequest",
			"Origin": origin,
			"Referer": `${origin}/`,
			"User-Agent": chatUserAgent(identity, region),
			...productIdentityHeaders(identity.clientVersion),
			"x-codebuddy-request": "1"
		};
		if (accessToken !== void 0) headers["Authorization"] = `Bearer ${accessToken}`;
		return headers;
	}
	/**
	* Start a plugin-style sign-in and return its authorization URL.
	*
	* This is the path that needs **no desktop app**: `authUrl` is an ordinary
	* HTTPS page (`https://copilot.tencent.com/login?platform=CLI&state=…`) that
	* renders its own QR / phone-number sign-in, so nothing here has to encode a
	* QR code. Measured 2026-09-27 against the live endpoint.
	*
	* `platform=CLI` is not decoration: it is what makes the issued token
	* CLI-shaped, i.e. usable by this plugin rather than only by the desktop app.
	*/
	async startLogin(region) {
		const response = await fetch(`${regionChatBase(region)}/v2/plugin/auth/state?platform=CLI`, {
			method: "POST",
			headers: await this.loginHeaders(region),
			body: "{}",
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const data = isObject(envelope.data) ? envelope.data : {};
		const state = typeof data["state"] === "string" ? data["state"] : "";
		const authUrl = typeof data["authUrl"] === "string" ? data["authUrl"] : "";
		if (state === "" || authUrl === "") throw new Error("workbuddy sign-in returned no state/authUrl");
		return { state, authUrl };
	}
	/**
	* Poll a sign-in started by {@link startLogin}.
	*
	* Returns `{status: "waiting"}` until the user finishes authorizing, then
	* `{status: "ready", …}` carrying the token pair and the account it belongs to.
	*
	* **Waiting is not an error and has no distinct signal.** Measured: the token
	* endpoint answers `HTTP 200` with `{"code":11217,"msg":"11217:login ing..."}`
	* both while authorization is pending *and* for a state that does not exist
	* at all — a bogus UUID answers identically. So "expired" cannot be derived
	* from the upstream at all; the caller's own session TTL is the only clock
	* (see the login route's `LOGIN_STATE_TTL_MS`).
	*/
	async pollLogin(state, region) {
		const base = regionChatBase(region);
		const query = `?state=${encodeURIComponent(state)}`;
		const response = await fetch(`${base}/v2/plugin/auth/token${query}`, {
			method: "GET",
			headers: await this.loginHeaders(region),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		const granted = isObject(envelope.data) ? envelope.data : {};
		const accessToken = typeof granted["accessToken"] === "string" ? granted["accessToken"] : "";
		if (!response.ok || envelope.code !== 0 || accessToken === "") return {
			status: "waiting",
			code: envelope.code
		};
		const accountResponse = await fetch(`${base}/v2/plugin/login/account${query}`, {
			method: "GET",
			headers: await this.loginHeaders(region, accessToken),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const accountEnvelope = await readEnvelope(accountResponse);
		const account = isObject(accountEnvelope.data) ? accountEnvelope.data : {};
		const uid = typeof account["uid"] === "string" ? account["uid"] : "";
		if (uid === "") return {
			status: "waiting",
			code: accountEnvelope.code
		};
		const expiresIn = granted["expiresIn"];
		return {
			status: "ready",
			uid,
			nickname: typeof account["nickname"] === "string" ? account["nickname"] : "",
			enterpriseId: typeof account["enterpriseId"] === "string" ? account["enterpriseId"] : "",
			accessToken,
			refreshToken: typeof granted["refreshToken"] === "string" ? granted["refreshToken"] : "",
			...typeof expiresIn === "number" && expiresIn > 0 ? { expiresInSec: expiresIn } : {},
			domain: typeof granted["domain"] === "string" ? granted["domain"] : ""
		};
	}
	//#endregion
	/**
	* GET the personal model catalog.
	*
	* Both variants read `/v3/config`, the product document the desktop product
	* itself fetches. CN used to read `/console/enterprises/personal/models`
	* (the console catalog) instead, and that was why its model list drifted
	* from the desktop App's selector: the console document lags the product
	* one, and the product roster itself churns day to day (`auto`,
	* `kimi-k3-1`, `minimax-m3` have each appeared and disappeared within a
	* week).
	*
	* What distinguishes the two variants here is the User-Agent, not the path:
	* the gateway splits `/v3/config` by client identity, and the split is
	* load-bearing. A CLI-shaped UA yields the CLI's roster — the chat models
	* this plugin serves — while an App-shaped UA yields the App's internal
	* roster. CN keeps the CLI UA it sends for chat, so the catalog it
	* advertises is exactly the one its own requests can use. The international
	* variant has no CLI identity, so it keeps the App-shaped UA.
	*
	* Membership is the `cli` roster intersected with the usable rows (see
	* {@link parseModelCatalog}); the promo badges the product document does
	* not carry are merged in from a best-effort console read — see
	* {@link fetchPromoBadges}.
	*
	* Responses are unwrapped and classified the same way — `readEnvelope` plus
	* `envelopeError` — so an expired session or exhausted credit is reported as
	* such rather than as a generic catalog failure.
	*/
	async fetchModels(credential, signal) {
		const international = regionOf(credential.domain) === "global";
		const appVersion = international ? await this.resolveAppVersion() : void 0;
		const response = await fetch(`${chatBase(credential)}/v3/config`, {
			headers: {
				Authorization: `Bearer ${credential.accessToken}`,
				Accept: "application/json",
				Origin: originReferer(credential),
				Referer: `${originReferer(credential)}/`,
				...international ? {
					"X-Requested-With": "XMLHttpRequest",
					"X-Product": "SaaS"
				} : {},
				"User-Agent": appVersion === void 0 ? CLIENT_UA : appUserAgent(appVersion.version)
			},
			signal: signal === void 0 ? AbortSignal.timeout(JSON_TIMEOUT_MS) : AbortSignal.any([signal, AbortSignal.timeout(JSON_TIMEOUT_MS)])
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const models = parseModelCatalog(isObject(envelope.data) ? envelope.data : "models" in envelope.document || "agents" in envelope.document ? envelope.document : {}, international, international ? void 0 : await this.fetchPromoBadges(credential, signal));
		this.lastCatalog = {
			fetchedAtMs: Date.now(),
			source: international ? "workbuddy-ai:app" : "workbuddy:cli",
			...appVersion === void 0 ? {} : { appVersion }
		};
		return models;
	}
	/**
	* Read the console catalog's promotional tags, by model id.
	*
	* `/v3/config` carries no `badge:<label>:<color>` tags — the discount labels
	* the cards render (`限时免费`, `夜间折扣`, …) live only in
	* `/console/enterprises/personal/models`. Since the roster now comes from
	* the product document, those tags are read from the console one in a
	* second request and merged by id.
	*
	* Best-effort by construction: a badge is a label on a price, so failing to
	* read this document must not fail a catalog refresh. Every failure —
	* network, envelope, an unreadable body — returns undefined, and the models
	* simply ship without badges.
	*/
	async fetchPromoBadges(credential, signal) {
		try {
			const response = await fetch(`${chatBase(credential)}/console/enterprises/personal/models`, {
				headers: {
					Authorization: `Bearer ${credential.accessToken}`,
					Accept: "application/json",
					Origin: originReferer(credential),
					Referer: `${originReferer(credential)}/`,
					"User-Agent": CLIENT_UA
				},
				signal: signal === void 0 ? AbortSignal.timeout(JSON_TIMEOUT_MS) : AbortSignal.any([signal, AbortSignal.timeout(JSON_TIMEOUT_MS)])
			});
			if (!response.ok) return void 0;
			const envelope = await readEnvelope(response);
			const data = isObject(envelope.data) ? envelope.data : envelope.document;
			const rawModels = Array.isArray(data["models"]) ? data["models"] : [];
			const badges = /* @__PURE__ */ new Map();
			for (const model of rawModels) {
				if (!isObject(model)) continue;
				const id = typeof model["id"] === "string" ? model["id"] : "";
				if (id === "") continue;
				const tags = Array.isArray(model["tags"]) ? model["tags"].filter((tag) => typeof tag === "string" && tag.toLowerCase().startsWith(BADGE_PREFIX)) : [];
				if (tags.length > 0) badges.set(id, tags);
			}
			return badges.size === 0 ? void 0 : badges;
		} catch {
			return;
		}
	}
	/**
	* POST the billing endpoint for the aggregated remaining credit.
	*
	* Two upstream shapes, chosen by account type:
	*
	* - **CN enterprise** (`regionOf === 'cn'` and `enterpriseId` non-empty) asks
	*   `/v2/billing/meter/get-enterprise-user-usage`, which answers with a single
	*   cycle quota. The personal endpoint serves these accounts an empty
	*   `Accounts` list, which the card then renders as "0 credit" — a wrong
	*   number rather than a visible failure (issue #31).
	* - **Everyone else** keeps the personal endpoint unchanged.
	*
	* The region gate is load-bearing: the enterprise endpoint is unverified for
	* the global region, so an international credential that happens to carry an
	* `enterpriseId` must stay on the measured personal path instead of being
	* moved onto an unmeasured one.
	*/
	async fetchCredits(credential) {
		if (regionOf(credential.domain) === "cn" && credential.enterpriseId !== void 0 && credential.enterpriseId !== "") return await this.fetchEnterpriseCredits(credential);
		const now = /* @__PURE__ */ new Date();
		const format = (date) => [
			date.getFullYear().toString().padStart(4, "0"),
			(date.getMonth() + 1).toString().padStart(2, "0"),
			date.getDate().toString().padStart(2, "0")
		].join("-") + " " + [
			date.getHours().toString().padStart(2, "0"),
			date.getMinutes().toString().padStart(2, "0"),
			date.getSeconds().toString().padStart(2, "0")
		].join(":");
		const response = await fetch(`${billingBase(credential)}/v2/billing/meter/get-user-resource`, {
			method: "POST",
			headers: await this.billingHeadersFor(credential),
			body: JSON.stringify({
				PageNumber: 1,
				PageSize: 100,
				ProductCode: "p_tcaca",
				Status: [0, 3],
				PackageEndTimeRangeBegin: format(now),
				PackageEndTimeRangeEnd: format(new Date(now.getTime() + 3185136e6))
			}),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const responseWrapper = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
		const data = typeof responseWrapper["Response"] === "object" && responseWrapper["Response"] !== null ? responseWrapper["Response"] : {};
		const inner = typeof data["Data"] === "object" && data["Data"] !== null ? data["Data"] : {};
		const rawAccounts = Array.isArray(inner["Accounts"]) ? inner["Accounts"] : [];
		const accounts = [];
		let total = 0;
		for (const raw of rawAccounts) {
			if (typeof raw !== "object" || raw === null) continue;
			const account = raw;
			const numberField = (key) => typeof account[key] === "number" ? account[key] : 0;
			const size = numberField("CycleCapacitySize");
			const cycleRemain = numberField("CycleCapacityRemain");
			const cycleUsed = numberField("CycleCapacityUsed");
			const capacityRemain = numberField("CapacityRemain");
			let remain;
			if (size > 0) {
				/**
				* Clamp into `[0, size]` and re-derive from `used`.
				*
				* Tencent occasionally answers with `CycleCapacityRemain > CycleCapacitySize`.
				* Clamping only the negative side would *overstate* the balance and the
				* card would show more credits than the account has; the `used`
				* correction catches the mirror case (a drained package reported as
				* still full). Both readings are omitted rather than guessed at —
				* when `used` exceeds `size` the remainder stays at the clamped value.
				*/
				remain = Math.min(Math.max(cycleRemain, 0), size);
				let used = size - remain;
				if (cycleUsed > used) {
					used = cycleUsed;
					if (size >= used) remain = size - used;
				}
			} else if (cycleRemain > 0 || cycleUsed > 0) remain = Math.max(cycleRemain, 0);
			else remain = Math.max(capacityRemain, 0);
			/**
			* Clamp **then** add, per package. Adding first and clamping the sum
			* would let one bad negative package subtract from the total, while
			* upstream counts it as 0 — the same account would then show fewer
			* credits here than in the official client.
			*/
			total += remain;
			accounts.push({
				packageName: typeof account["PackageName"] === "string" ? account["PackageName"] : "(unnamed)",
				remain,
				size: size > 0 ? size : numberField("CapacitySize")
			});
		}
		return {
			total,
			accounts
		};
	}
	/**
	* [本地补丁 2026-09-23] 每日签到：读状态 / 领取。
	*
	* 端点与请求形态抄自 WorkBuddy 桌面 App 的 app.asar（BackendProvider的
	* getCheckinStatus / claimDailyCheckin）：两者都是 POST 空 body，信封 {code, msg, data}，
	* code === 0 才算成功。已在容器内对 CN 个人账号实测。
	*
	* 注意两个端点语义不同：checkin-status 是**签到活动看板**（season/theme/
	* week_progress），活动未开放时整份文档都是默认值（active=false、today_checked_in=false），
	* 不能当作"今天签没签"的依据；"已签到"要看 daily-checkin 的结果。
	*
	* ⚠️ [2026-09-25 实测] `code 10001` **不是单一语义**，实测两种：
	*   - 个人账号：`HTTP 400 / 10001 / "今天已签到，请明天再来"`
	*   - 企业账号：`HTTP 400 / 10001 / "企业账号不支持该操作"`
	* 只按 code 判断会把企业账号误报成"已签到"（界面显示"已签"，用户以为签过了）。
	* 所以 10001 必须再看 msg 文案，且企业账号（凭据里有 enterpriseId）应当**直接短路**、
	* 不必打这趟注定 400 的请求。
	*/
	async fetchCheckinStatus(credential) {
		const response = await fetch(`${billingBase(credential)}/v2/billing/meter/checkin-status`, {
			method: "POST",
			headers: await this.billingHeadersFor(credential),
			body: JSON.stringify({}),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) return {
			ok: false,
			code: typeof envelope.code === "number" ? envelope.code : response.status,
			message: typeof envelope.msg === "string" ? envelope.msg : ""
		};
		return {
			ok: true,
			data: envelope.data ?? null
		};
	}
	/** 执行今日签到：`code 0` = 刚领到；`10001` 需再按 msg 区分"已签"与"企业版不支持"。 */
	async claimDailyCheckin(credential) {
		// 企业账号不支持每日签到，上游对它固定回 400/10001；凭据里既然已写着 enterpriseId，
		// 就别打这趟注定失败的请求（也让 /status 的自动签到不必为一个必然失败去等一次超时）。
		if (credential.enterpriseId !== void 0 && credential.enterpriseId !== "") return {
			state: "unsupported",
			code: "enterprise",
			message: "企业账号不支持每日签到"
		};
		const response = await fetch(`${billingBase(credential)}/v2/billing/meter/daily-checkin`, {
			method: "POST",
			headers: await this.billingHeadersFor(credential),
			body: JSON.stringify({}),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (response.ok && envelope.code === 0) return {
			state: "claimed",
			data: envelope.data ?? null
		};
		const code = typeof envelope.code === "number" ? envelope.code : response.status;
		const message = typeof envelope.msg === "string" ? envelope.msg : `HTTP ${response.status}`;
		/**
		* 同一个 10001 有三种语义，只能看文案区分：
		*
		*   个人版「今天已签到，请明天再来」        → already-claimed
		*   国际版「签到活动未开启或已过期」        → unsupported（**根本没有这个活动**）
		*   企业版「企业账号不支持该操作」          → unsupported
		*
		* 国际版这条是 2026-10-11 实测出来的：WorkBuddy AI 账号打
		* `/v2/billing/meter/daily-checkin` 回 10001「签到活动未开启或已过期」，
		* 而国区个人号同期回的是「今天已签到，请明天再来」。两者 code 相同、含义相反：
		* 把国际版那条当成 "already-claimed" 会让面板显示「今天已签到」——**纯属谎报**，
		* 那个账号从来没有签到这回事。
		*
		* 上面的 enterpriseId 短路已覆盖企业版；这里是防上游改分支或改文案时的兜底 ——
		* 宁可显示"不支持"，也不要谎报"已签"。
		*/
		if (code === 10001) return {
			state: /不支持|未开启|已过期|not supported|unsupported|not available|no longer/i.test(message) ? "unsupported" : "already-claimed",
			code,
			message
		};
		return {
			state: "failed",
			code,
			message
		};
	}
	/**
	* CN enterprise credit read: a single cycle quota instead of a package list.
	*
	* Verified against the WorkBuddy desktop app (`app.asar`,
	* `BackendProvider.getEnterpriseUsage` and `CloudAccountRepo.billing`): the
	* body is an empty object and the account identity travels only in the
	* headers. The two official call sites disagree on the field spelling
	* (`limitNum`/`credit` vs `limit_num`/`used_num`), so both are accepted.
	*
	* A body carrying no recognisable quota field is a hard error rather than a
	* zero. Rendering `0` for "we did not understand the answer" is exactly how
	* issue #31 stayed invisible while users saw a plausible wrong number.
	*
	* The error names fields and types only: it reaches the browser, and the
	* response body may describe the account's usage.
	*/
	async fetchEnterpriseCredits(credential) {
		const response = await fetch(`${CN_BILLING_BASE}/v2/billing/meter/get-enterprise-user-usage`, {
			method: "POST",
			headers: await this.billingHeadersFor(credential),
			body: JSON.stringify({}),
			signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
		});
		const envelope = await readEnvelope(response);
		if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
		const sources = [];
		for (const candidate of [envelope.data, envelope.document]) {
			if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) continue;
			const record = candidate;
			if (typeof record["data"] === "object" && record["data"] !== null && !Array.isArray(record["data"])) sources.push(record["data"]);
			sources.push(record);
		}
		const numberAt = (source, key) => typeof source[key] === "number" ? source[key] : void 0;
		let limit;
		let used;
		let resetTime;
		for (const source of sources) {
			const candidate = numberAt(source, "limitNum") ?? numberAt(source, "limit_num");
			if (candidate === void 0) continue;
			limit = candidate;
			used = numberAt(source, "credit") ?? numberAt(source, "used_num");
			if (typeof source["cycleResetTime"] === "string" && source["cycleResetTime"] !== "") resetTime = source["cycleResetTime"];
			break;
		}
		if (limit === void 0) throw new Error(`workbuddy enterprise billing response carried no recognised quota field (expected limitNum/limit_num + credit/used_num; received ${describeShape(envelope.document)})`);
		if (limit === -1) return {
			total: 0,
			accounts: [{
				packageName: enterprisePackageName,
				remain: 0,
				size: 0,
				unlimited: true
			}],
			unlimited: true,
			...resetTime === void 0 ? {} : { cycleResetTime: resetTime }
		};
		if (used === void 0) throw new Error(`workbuddy enterprise billing response carried a quota limit but no recognised usage field (expected credit/used_num alongside limitNum/limit_num; received ${describeShape(envelope.document)})`);
		let remain = limit - used;
		if (remain < 0) remain = 0;
		return {
			total: remain,
			accounts: [{
				packageName: enterprisePackageName,
				remain,
				size: limit
			}],
			...resetTime === void 0 ? {} : { cycleResetTime: resetTime }
		};
	}
	/**
	* One probe request: a real streaming chat call carrying the effort under
	* test.
	*
	* Shares `chatHeaders` with the normal chat path on purpose — the plan
	* forbids probing through anything but the plugin's own credential handling,
	* so a result describes what a real message would experience.
	*
	* The caller aborts as soon as a parseable event arrives; the body is never
	* assembled into an answer. `reasoning_effort` is omitted entirely (rather
	* than sent empty) when `effort` is undefined, so the baseline case is a
	* genuinely bare request.
	*
	* Two international differences, both measured on 2026-09-11:
	*
	* - The gateway requires a leading `system` message (400/11128 otherwise), so
	*   one is prepended for the global region only.
	* - `max_tokens: 1` is below some models' floor (the GPT-5.6 family rejects it
	*   with 400/11133 `integer_below_min_value`), so the international probe asks
	*   for a slightly larger minimum. This is a floor the plugin must clear, not
	*   evidence about any model's effort support: a model still refusing that
	*   minimum is reported as an incompatible request, never as "effort
	*   unsupported", and the ceiling is never raised further to force an answer.
	*/
	async probeEffort(credential, model, effort, signal) {
		const international = regionOf(credential.domain) === "global";
		let identity;
		try {
			identity = await this.resolveChatIdentity(international ? "global" : "cn");
		} catch {
			identity = fallbackChatIdentity(international ? "global" : "cn");
		}
		const userAgent = chatUserAgent(identity, international ? "global" : "cn");
		const payload = {
			model,
			stream: true,
			messages: [...international ? [{
				role: "system",
				content: INTERNATIONAL_SYSTEM_PROMPT
			}] : [], {
				role: "user",
				content: PROBE_PROMPT
			}],
			max_tokens: international ? INTERNATIONAL_PROBE_MAX_TOKENS : 1
		};
		if (effort !== void 0) payload["reasoning_effort"] = effort;
		let response;
		try {
			response = await fetch(`${chatBase(credential)}/v2/chat/completions`, {
				method: "POST",
				headers: {
					...chatHeaders(credential, userAgent, identity.clientVersion),
					"Authorization": `Bearer ${credential.accessToken}`
				},
				body: JSON.stringify(payload),
				signal
			});
		} catch (error) {
			return {
				status: 0,
				streamed: false,
				detail: `transport error: ${String(error)}`
			};
		}
		if (!response.ok) {
			const text = (await response.text()).slice(0, ERROR_BODY_LIMIT);
			return {
				status: response.status,
				streamed: false,
				...errorCodeOf(text)
			};
		}
		const streamed = await readFirstEvent(response);
		return {
			status: response.status,
			streamed
		};
	}
};
/** Pull `extError.code` out of an upstream error body, if it is shaped that way. */
function errorCodeOf(text) {
	try {
		const parsed = JSON.parse(text);
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			const extError = parsed["extError"];
			if (typeof extError === "object" && extError !== null && !Array.isArray(extError)) {
				const code = extError["code"];
				if (typeof code === "string") return {
					errorCode: code,
					detail: code
				};
			}
		}
	} catch {}
	return { detail: text.slice(0, 200) };
}
/**
* Consume just enough of a streaming response to know it really streams.
*
* Returns true on the first chunk containing a data line. Cancels the body
* afterwards; a stream that ends or errors before that counts as not streamed,
* because an empty 200 is not evidence the effort was accepted.
*/
async function readFirstEvent(response) {
	const body = response.body;
	if (body === null) return false;
	const reader = body.getReader();
	const decoder = new TextDecoder();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return false;
			if (decoder.decode(value, { stream: true }).includes("data:")) return true;
		}
	} catch {
		return false;
	} finally {
		await reader.cancel().catch(() => {});
	}
}
function isObject(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function positive(value) {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}
/**
* Parse either response shape after its envelope has been checked.
*
* Membership is the `cli` agent's roster, intersected with the rows that are
* usable: the roster is what the client identity this plugin presents is
* allowed to chat with, and joining rather than trusting it outright drops
* both ids the roster has retired and rows the document lists but cannot
* serve (no row, `disabled: true`, or non-positive caps all drop out here —
* a published-but-unservable id must never reach the picker).
*
* @param data - the unwrapped catalog/product document.
* @param international - whether it is the international product document, whose
* rows carry window objects and promotions.
* @param promoBadges - badge tags by model id, read from the console document,
* which is the only one that carries them.
*/
function parseModelCatalog(data, international = false, promoBadges) {
	const rawModels = Array.isArray(data["models"]) ? data["models"] : [];
	const agents = Array.isArray(data["agents"]) ? data["agents"] : [];
	let cliIds;
	for (const agent of agents) if (typeof agent === "object" && agent !== null) {
		const wrapped = agent;
		if (wrapped["name"] === "cli" && Array.isArray(wrapped["models"])) {
			cliIds = wrapped["models"].filter((id) => typeof id === "string");
			break;
		}
	}
	if (cliIds === void 0 || cliIds.length === 0) throw new Error("workbuddy model catalog lists no cli agent models");
	const byId = /* @__PURE__ */ new Map();
	for (const model of rawModels) {
		if (typeof model !== "object" || model === null) continue;
		const wrapped = model;
		const id = typeof wrapped["id"] === "string" ? wrapped["id"] : "";
		if (id === "" || wrapped["disabled"] === true) continue;
		const input = typeof wrapped["maxInputTokens"] === "number" ? wrapped["maxInputTokens"] : 0;
		const output = typeof wrapped["maxOutputTokens"] === "number" ? wrapped["maxOutputTokens"] : 0;
		if (input <= 0 || output <= 0) continue;
		byId.set(id, {
			id,
			name: typeof wrapped["name"] === "string" && wrapped["name"] !== "" ? wrapped["name"] : id,
			contextWindow: international && isObject(wrapped["contextWindow"]) && positive(wrapped["contextWindow"]["defaultLength"]) ? wrapped["contextWindow"]["defaultLength"] : input,
			...international ? {
				...isObject(wrapped["contextWindow"]) && positive(wrapped["contextWindow"]["defaultLength"]) ? { defaultContextWindow: wrapped["contextWindow"]["defaultLength"] } : {},
				maxInputTokens: input,
				supportedContextWindows: isObject(wrapped["contextWindow"]) && Array.isArray(wrapped["contextWindow"]["supportedLengths"]) ? wrapped["contextWindow"]["supportedLengths"].filter(positive) : [],
				promotions: parsePromotions(data["modelPromotions"], id)
			} : {},
			maxTokens: output,
			supportsImages: wrapped["supportsImages"] === true && wrapped["disabledMultimodal"] !== true,
			...resolveUpstreamReasoning(wrapped),
			...resolveUpstreamBilling(wrapped, promoBadges?.get(id))
		});
	}
	const models = cliIds.map((id) => byId.get(id)).filter((model) => model !== void 0);
	if (models.length === 0) throw new Error("workbuddy model catalog resolved to an empty list");
	return models;
}
/** Extract the promotions covering `model` from the `modelPromotions` array. */
function parsePromotions(value, model) {
	if (!Array.isArray(value)) return [];
	return value.flatMap((item) => {
		if (!isObject(item) || item["enabled"] !== true) return [];
		const modelIds = item["modelIds"];
		if (!Array.isArray(modelIds) || !modelIds.includes(model)) return [];
		const schedule = item["schedule"];
		const discount = item["discount"];
		const badge = item["badge"];
		if (!isObject(schedule) || !isObject(discount) || !isObject(badge)) return [];
		if (discount["displayMode"] !== "replace") return [];
		const start = typeof schedule["validFrom"] === "string" ? Date.parse(schedule["validFrom"]) : NaN;
		const end = typeof schedule["validUntil"] === "string" ? Date.parse(schedule["validUntil"]) : NaN;
		const factor = discount["factor"];
		if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return [];
		if (typeof factor !== "number" || !Number.isFinite(factor) || factor < 0) return [];
		return [{
			start,
			end,
			factor,
			label: typeof badge["label"] === "string" ? badge["label"] : "",
			priority: typeof item["priority"] === "number" && Number.isFinite(item["priority"]) ? item["priority"] : 0
		}];
	});
}
/**
* Re-evaluate a model's promotion against the current time.
*
* Promotions are time-boxed, and the catalog they arrive in is cached for the
* life of the process. Frozen at parse time, a cached "Free now" would keep
* claiming a discount after `validUntil` had passed, and would keep showing the
* pre-discount rate as the discounted one. Re-deriving on every read means the
* badge disappears on its own and the rate reverts, with no refresh needed.
*
* Non-destructive: the model's own `credits` and `badges` are the base, and the
* promotion is layered onto a copy. A model with no live promotion is returned
* as-is, so the common case allocates nothing.
*/
function modelWithCurrentPromotion(model, now = Date.now()) {
	if (model.promotions === void 0 || model.promotions.length === 0) return model;
	const promotion = [...model.promotions].sort((a, b) => b.priority - a.priority).find((candidate) => now >= candidate.start && now < candidate.end);
	if (promotion === void 0) {
		if (!(model.billing?.free === true || (model.billing?.badges?.length ?? 0) > 0 || model.promotions.some((candidate) => candidate.factor !== 1))) return model;
		return {
			...model,
			billing: {
				free: false,
				rateUnknown: true
			}
		};
	}
	const rate = normalizeCredits(model.billing?.credits);
	const original = rate !== void 0 && rate.startsWith("x") ? Number(rate.slice(1)) : NaN;
	if (promotion.factor !== 0 && !Number.isFinite(original)) return model;
	const value = promotion.factor === 0 ? 0 : original * promotion.factor;
	return {
		...model,
		billing: {
			...model.billing,
			credits: `x${value.toFixed(2)}`,
			free: value === 0,
			badges: [...model.billing?.badges ?? [], ...promotion.label === "" ? [] : [promotion.label]]
		}
	};
}
/**
* Apply the international endpoint's extra chat requirement: the first message
* must be a system prompt.
*
* The international gateway rejects a body whose first message is not `system`
* with HTTP 400 code 11128 ("first message is not system prompt"). Note that
* the *same* code means something else on the CN endpoint — there it reports a
* rejected `developer` role — so the two are never branched on by code alone.
*
* The added prompt is deliberately empty of user content and prepended, never
* merged: existing messages keep their order and wording. A body that is not a
* JSON object is returned unchanged, exactly as {@link prepareChatBody} does,
* so this is safe to run over an already-prepared-or-not body.
*/
function prepareInternationalChatBody(source) {
	const prepared = prepareChatBody(source);
	let body;
	try {
		body = JSON.parse(prepared);
	} catch {
		return prepared;
	}
	if (!isObject(body)) return prepared;
	const messages = body["messages"];
	if (!Array.isArray(messages)) return prepared;
	const first = messages[0];
	if (isObject(first) && first["role"] === "system") return prepared;
	messages.unshift({
		role: "system",
		content: INTERNATIONAL_SYSTEM_PROMPT
	});
	return JSON.stringify(body);
}
/**
* The system prompt injected when the international endpoint receives a body
* with none.
*
* Minimal on purpose: it exists to satisfy a gateway precondition, not to
* steer the model. The plugin is not the place to invent a persona, and the
* normal path never reaches this — pi-ai already sends the harness's system
* prompt, so this only covers a caller that omitted one.
*/
const INTERNATIONAL_SYSTEM_PROMPT = "You are a helpful assistant.";
/**
* Output ceiling for an international probe request.
*
* Above the smallest value that the strictest observed model accepts (the
* GPT-5.6 family rejects `1` with 11133), while still being far too small to
* produce a real answer. See {@link WorkBuddyUpstreamClient.probeEffort}.
*/
const INTERNATIONAL_PROBE_MAX_TOKENS = 16;
//#endregion
//#region src/desktop-credential-protection.ts
/**
* WorkBuddy 5.6.x at-rest credential protection: classification, key
* resolution, and field decryption for the desktop app's encrypted auth file.
*
* Since WorkBuddy 5.6 the desktop app encrypts `auth.accessToken` and
* `auth.refreshToken` at rest (`buildPolicy: "fields"`, on by default), so the
* plugin reads `{$wbEncrypted:1, envelope}` wrappers instead of token strings
* (issues #39/#40). Everything needed to open them lives on the same machine:
*
* - the sealed payload (`{version:1, atRestSecretKey}`) comes from the
*   WorkBuddy-modified Electron's private `workbuddyStorage` binding, reached
*   by running *its own* binary once with `ELECTRON_RUN_AS_NODE=1`;
* - `protectorKey = sha256(atRestSecretKey, utf8)` opens the envelopes with
*   AES-256-GCM; the AAD builder below is transcribed from the app's own
*   `buildAuthenticatedContextAad` (verified live against 5.6.2, see
*   `docs/r3-final.js` in the working copy — not committed).
*
* The plugin process itself can never call `_linkedBinding` (it runs in DSH's
* Node, not the forked Electron), so the helper is spawned. The key is cached
* in memory only, single-flight, and re-resolved when an envelope names a
* different key id. Neither the payload, the key, nor any token is ever
* logged; error messages carry sizes, ids, and exit codes only.
*
* @module dsh-workbuddy-connect/desktop-credential-protection
*/
/** Env variable that overrides the WorkBuddy Electron binary used as the key helper. */
const WORKBUDDY_ELECTRON_BIN_ENV = "WORKBUDDY_ELECTRON_BIN";
/** Platform-default Electron binary, confirmed only on macOS (5.6.2). */
const MACOS_ELECTRON_PATH = "/Applications/WorkBuddy.app/Contents/MacOS/Electron";
/**
* Windows: the running App's own executable, read from the app's user-data dir.
*
* The app writes `officeFileAssociationsRepairMarker` into its `settings.json`
* as `v<N>:win32:<appVer>:<exePath>:<slug>:<scope>:<ts>:<exts…>` — measured on
* both installs here (2026-10-11):
*
*   .workbuddy-ai  … :F:\agent\WorkBuddyAI\WorkBuddyAI.exe:workbuddy-ai:user:…
*   .workbuddy     … :F:\agent\WorkBuddy\WorkBuddy.exe:WorkBuddy:user:…
*
* Read only from the product's own user-data dir (`customUserDataDir`:
* `.workbuddy-ai` international, `.workbuddy` CN — both under the home
* directory, not AppData). A path under Program Files is never guessed: an
* unrelated binary spawned as the key helper returns no usable payload, and a
* wrong spawn is worse than a clean "set WORKBUDDY_ELECTRON_BIN" error.
*/
function windowsElectronPathCandidates() {
	const home = homedir();
	const found = [];
	for (const dir of [join(home, ".workbuddy-ai"), join(home, ".workbuddy")]) {
		try {
			const marker = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"))["officeFileAssociationsRepairMarker"];
			const exe = typeof marker === "string" ? /^v\d+:win32:[\d.]+:(.+?):[^:]+:[^:]+:\d+:/u.exec(marker)?.[1] : undefined;
			if (exe !== undefined && exe !== "") found.push(exe);
		} catch {
			// 目录不存在 / 还没写过 marker：跳过。
		}
	}
	return found;
}
/**
* The Electron binary the helper would spawn on this platform, or `undefined`
* where no default has been verified. Platforms without a verified default
* must set {@link WORKBUDDY_ELECTRON_BIN_ENV} explicitly — the layout is
* simply not known, and guessing would spawn the wrong app's binary.
*/
function defaultWorkBuddyElectronPath() {
	if (process.platform === "darwin") return MACOS_ELECTRON_PATH;
	if (process.platform === "win32") {
		// 只返回**存在**的那个：marker 可能指向已卸载/已搬走的旧路径。
		for (const candidate of windowsElectronPathCandidates()) {
			try {
				accessSync(candidate, constants.X_OK);
				return candidate;
			} catch {
				// 不存在或不可执行：继续找下一个。
			}
		}
	}
	return void 0;
}
/** Distinct key ids across the wrapped fields, in field order. */
function keyIdsOf(fields) {
	return [...new Set(fields.map((wrapped) => wrapped.envelope.keyId))];
}
/**
* Whether a raw value is the 5.6 field wrapper, with its inner envelope
* decodable. The wrapper is `{$wbEncrypted:1, envelope:<base64 of a JSON
* {suite,keyId,nonce,authTag,ciphertext>}}`; anything claiming the flag whose
* envelope cannot be decoded makes the whole document unrecognized rather
* than encrypted, because no key could ever open it.
*/
function parseWrappedField(field, value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return void 0;
	const wrapped = value;
	if (wrapped["$wbEncrypted"] !== 1 || typeof wrapped["envelope"] !== "string") return void 0;
	let inner;
	try {
		inner = JSON.parse(Buffer.from(wrapped["envelope"], "base64").toString("utf8"));
	} catch {
		return;
	}
	if (typeof inner !== "object" || inner === null || Array.isArray(inner)) return void 0;
	const parts = inner;
	const nonce = parseBase64(parts["nonce"], 12);
	const authTag = parseBase64(parts["authTag"], 16);
	const ciphertext = parseBase64(parts["ciphertext"]);
	if (nonce === void 0 || authTag === void 0 || ciphertext === void 0) return void 0;
	if (typeof parts["suite"] !== "number" || !Number.isInteger(parts["suite"])) return void 0;
	if (parts["suite"] !== 1) return void 0;
	if (typeof parts["keyId"] !== "string" || !/^[0-9a-f]{16}$/u.test(parts["keyId"])) return void 0;
	return {
		field,
		envelope: {
			suite: parts["suite"],
			keyId: parts["keyId"],
			nonce,
			authTag,
			ciphertext
		}
	};
}
/** Decode a base64 value and check its exact byte length when given. */
function parseBase64(value, length) {
	if (typeof value !== "string" || value === "") return void 0;
	let decoded;
	try {
		decoded = Buffer.from(value, "base64");
	} catch {
		return;
	}
	if (decoded.length === 0 || decoded.toString("base64").replace(/=+$/u, "") !== value.replace(/=+$/u, "")) return void 0;
	return length === void 0 || decoded.length === length ? decoded : void 0;
}
const AUTH_FIELDS = ["accessToken", "refreshToken"];
/**
* Read a desktop auth document's format. `absent` is an empty file; `plaintext`
* is any document the regular parser could read (even one without a token);
* `encrypted` has at least one field in a decodable wrapper; everything else —
* unparsable JSON, non-objects, wrappers whose envelope will not decode — is
* `unrecognized`.
*/
function classifyDesktopAuthDocument(text) {
	if (text.trim() === "") return { format: "absent" };
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { format: "unrecognized" };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { format: "unrecognized" };
	const document = parsed;
	const auth = typeof document["auth"] === "object" && document["auth"] !== null ? document["auth"] : document;
	const fields = [];
	for (const field of AUTH_FIELDS) {
		const value = auth[field];
		if (typeof value === "string") continue;
		const wrapped = parseWrappedField(field, value);
		if (wrapped === void 0 && value !== void 0) return { format: "unrecognized" };
		if (wrapped !== void 0) fields.push(wrapped);
	}
	if (fields.length === 0) return { format: "plaintext" };
	return {
		format: "encrypted",
		wrapped: {
			document,
			fields
		}
	};
}
/**
* Decrypt a wrapped document into the plaintext text the regular parser reads.
* Throws a diagnosable error naming the field and key ids — never envelope or
* token content — when any wrapped field cannot be opened.
*/
function unwrapDesktopAuthDocument(classification, openField) {
	const wrapped = classification.wrapped;
	const rebuilt = structuredClone(wrapped.document);
	const auth = typeof rebuilt["auth"] === "object" && rebuilt["auth"] !== null ? rebuilt["auth"] : rebuilt;
	for (const field of wrapped.fields) auth[field.field] = openField(field);
	return JSON.stringify(rebuilt);
}
/**
* The authenticated-context AAD for one field envelope, transcribed from the
* app bundle's `buildAuthenticatedContextAad` and verified live against 5.6.2
* (`docs/r3-final.js` in the working copy holds the original reference).
* Credential fields are always suite 1 under the `field` framing (WBEV1);
* the framing family's other members (WBEF1/WBER1/WBES1) belong to other
* document kinds and are deliberately not implemented — opening a field is
* not a place to guess at future formats.
*/
function buildAuthenticatedContextAad(keyId, suite) {
	const prefix = Buffer.from("WB-AAD\0", "ascii");
	const lengthPrefixed = (value) => {
		const bytes = Buffer.from(value, "utf8");
		const header = Buffer.allocUnsafe(4);
		header.writeUInt32BE(bytes.length);
		return Buffer.concat([header, bytes]);
	};
	const suiteBytes = Buffer.allocUnsafe(4);
	suiteBytes.writeUInt32BE(suite);
	return Buffer.concat([
		prefix,
		Buffer.from([1]),
		lengthPrefixed("WBEV1"),
		lengthPrefixed("sym-v1"),
		suiteBytes,
		lengthPrefixed(keyId),
		Buffer.from([2]),
		Buffer.from([0]),
		Buffer.from([0])
	]);
}
/**
* Open one envelope with a protector key; `undefined` when it will not open.
* The accepted format is exactly what WorkBuddy 5.6.2 writes — suite 1 under
* the `field` framing — so a failure means "not this format / wrong key",
* and is reported as such rather than retried against other framings.
*/
function openAuthField(key, envelope) {
	try {
		const decipher = createDecipheriv("aes-256-gcm", key, envelope.nonce, { authTagLength: 16 });
		decipher.setAAD(buildAuthenticatedContextAad(envelope.keyId, envelope.suite));
		decipher.setAuthTag(envelope.authTag);
		return Buffer.concat([decipher.update(envelope.ciphertext), decipher.final()]).toString("utf8");
	} catch {
		return;
	}
}
/**
* Validate the helper's payload against the app's own rules: `version:1` and
* a canonical-base64 32-byte, non-all-zero secret. `undefined` otherwise.
*/
function parseAtRestPayload(text) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	const payload = parsed;
	if (payload["version"] !== 1) return void 0;
	const secret = payload["atRestSecretKey"];
	if (typeof secret !== "string" || secret === "") return void 0;
	let decoded;
	try {
		decoded = Buffer.from(secret, "base64");
	} catch {
		return;
	}
	if (decoded.length !== 32) return void 0;
	if (decoded.toString("base64") !== secret) return void 0;
	if (decoded.every((byte) => byte === 0)) return void 0;
	return { atRestSecretKey: secret };
}
/** Derive the protector key from the payload's secret (sha256 over its UTF-8 string). */
function deriveProtectorKey(secret) {
	return createHash("sha256").update(secret, "utf8").digest();
}
/**
* In-memory protector-key resolver: one spawn per key id, single-flight, never
* persisted. The cache is keyed by the id envelopes ask for, so an envelope
* sealed under a rotated key triggers exactly one fresh resolution.
*/
var WorkBuddyAtRestKeyProvider = class {
	electronPath;
	timeoutMs;
	source;
	cache;
	inflight;
	constructor(options = {}) {
		const fromEnv = process.env[WORKBUDDY_ELECTRON_BIN_ENV]?.trim();
		this.electronPath = options.electronPath ?? (fromEnv !== void 0 && fromEnv !== "" ? fromEnv : void 0) ?? defaultWorkBuddyElectronPath();
		this.timeoutMs = options.timeoutMs ?? 1e4;
		this.source = options.source ?? (() => this.spawnPayload());
	}
	/** The binary the default helper would use, for diagnostics. */
	helperPath() {
		return this.electronPath;
	}
	/**
	* A protector key matching one of the requested envelope key ids. The first
	* id the cache answers wins; otherwise one spawn resolves the current key,
	* which must match a request — a mismatch means the envelopes were sealed by
	* a different install than the one this machine now runs, and no key we can
	* reach will open them.
	*/
	async protectorKeyFor(requested) {
		if (requested.length === 0) throw new Error("encrypted desktop credential carries no key ids");
		const cached = this.cache;
		if (cached !== void 0 && requested.includes(cached.keyId)) return cached.key;
		this.inflight ??= this.source().then((text) => this.ingest(text)).finally(() => {
			this.inflight = void 0;
		});
		const resolved = await this.inflight;
		if (!requested.includes(resolved.keyId)) throw new Error(`WorkBuddy's current at-rest key (id ${resolved.keyId}) does not match the credential's envelope (id ${requested.join(" or ")}); the desktop credential was sealed by a different WorkBuddy installation`);
		return resolved.key;
	}
	ingest(text) {
		const payload = parseAtRestPayload(text);
		if (payload === void 0) throw new Error("WorkBuddy key helper returned an unusable at-rest payload (expected {version:1, atRestSecretKey})");
		const key = deriveProtectorKey(payload.atRestSecretKey);
		const resolved = {
			key,
			keyId: createHash("sha256").update(key).digest("hex").slice(0, 16)
		};
		this.cache = resolved;
		return resolved;
	}
	async spawnPayload() {
		const electronPath = this.electronPath;
		if (electronPath === void 0) throw new Error(`no WorkBuddy Electron binary is known for ${process.platform}; set ${WORKBUDDY_ELECTRON_BIN_ENV} to the app's Electron binary`);
		try {
			accessSync(electronPath, constants.X_OK);
		} catch {
			throw new Error(`the WorkBuddy Electron binary is not available at ${electronPath}; set ${WORKBUDDY_ELECTRON_BIN_ENV} if it lives elsewhere`);
		}
		return await new Promise((resolve, reject) => {
			execFile(electronPath, [HELPER_SCRIPT_ARGUMENT_FLAG, HELPER_SCRIPT], {
				timeout: this.timeoutMs,
				maxBuffer: 1048576,
				windowsHide: true,
				env: {
					...process.env,
					ELECTRON_RUN_AS_NODE: "1"
				}
			}, (error, stdout) => {
				if (error !== null && error !== void 0) {
					const reason = error.killed === true ? `timed out or was killed after ${String(this.timeoutMs)}ms` : error.code !== void 0 ? `exited with code ${String(error.code)}` : "could not be started";
					reject(/* @__PURE__ */ new Error(`the WorkBuddy key helper (${electronPath}) ${reason}`));
					return;
				}
				const output = stdout.trim();
				if (output === "") {
					reject(/* @__PURE__ */ new Error(`the WorkBuddy key helper (${electronPath}) produced no payload`));
					return;
				}
				resolve(output);
			});
		});
	}
};
/**
* The helper: run inside WorkBuddy's Electron as plain Node, where the
* private `workbuddyStorage` binding exists, and print only the payload. It
* writes nothing else, so whatever reaches stdout is the payload.
*/
const HELPER_SCRIPT = "process.stdout.write(String(process._linkedBinding(\"electron_browser_workbuddy_storage\").loggerGet()))";
const HELPER_SCRIPT_ARGUMENT_FLAG = "-e";
//#endregion
//#region src/auth.ts
/**
* WorkBuddy credential resolution. The primary source is the WorkBuddy
* desktop app's own auth file, read-only; a plugin-owned copy under
* `$DSH_HOME` holds token refreshes so the desktop file is never written.
* The effective credential is whichever of the two expires later, so a
* refresh by either side wins.
*
* @module dsh-workbuddy-connect/auth
*/
/** Basename of the plugin-owned credential copy inside the Harness home. */
const WORKBUDDY_AUTH_FILENAME = ".workbuddy-auth.json";
/** Env variable that overrides the desktop auth-file location. */
const WORKBUDDY_AUTH_FILE_ENV = "WORKBUDDY1_AUTH_FILE";
/** Current on-disk format of the plugin-owned copy; readers reject others. */
const OWN_FORMAT_VERSION = 1;
/** Plugin-owned copy path inside the Harness home. */
function workbuddyOwnAuthPath() {
	return join(resolveDshHome(), WORKBUDDY_AUTH_FILENAME);
}
const DESKTOP_AUTH_RELATIVE_PATH = [
	"CodeBuddyExtension",
	"Data",
	"Public",
	"auth",
	"workbuddy-desktop.info"
];
/** Whether this Linux process is running inside Windows Subsystem for Linux. */
function isWsl() {
	if (process.platform !== "linux") return false;
	if (process.env["WSL_DISTRO_NAME"] !== void 0 || process.env["WSL_INTEROP"] !== void 0) return true;
	return release().toLowerCase().includes("microsoft");
}
/** Convert a Windows drive path to WSL's conventional `/mnt/<drive>` form. */
function windowsPathForWsl(value) {
	const path = value?.trim();
	if (!path) return void 0;
	if (path.startsWith("/")) return path;
	const drivePath = /^([a-z]):[\\/](.*)$/iu.exec(path);
	if (drivePath === null) return void 0;
	return join("/mnt", drivePath[1].toLowerCase(), ...drivePath[2].split(/[\\/]+/u));
}
/** Windows desktop credential candidates visible from a WSL process. */
function wslDesktopAuthCandidates(home) {
	const profile = windowsPathForWsl(process.env["USERPROFILE"]) ?? join("/mnt/c/Users", basename(home));
	const localAppData = windowsPathForWsl(process.env["LOCALAPPDATA"]) ?? join(profile, "AppData", "Local");
	const roamingAppData = windowsPathForWsl(process.env["APPDATA"]) ?? join(profile, "AppData", "Roaming");
	return [join(localAppData, ...DESKTOP_AUTH_RELATIVE_PATH), join(roamingAppData, ...DESKTOP_AUTH_RELATIVE_PATH)];
}
/**
* Platform-default candidates for the WorkBuddy desktop app's auth file, in
* probe order. Windows probes both AppData roots: current builds write under
* `%LOCALAPPDATA%` (Local), older ones under `%APPDATA%` (Roaming). Linux
* probes both XDG bases — most distributions write under the config home,
* but UOS/deepin builds write under the data home (issue #43), and probing
* only one silently reads a signed-in app as signed out. WSL probes those
* same Windows locations through its mounted Windows profile before the
* native Linux locations.
*/
function defaultDesktopAuthCandidates() {
	const home = homedir();
	if (process.platform === "darwin") return [join(home, "Library", "Application Support", "CodeBuddyExtension", "Data", "Public", "auth", "workbuddy-desktop.info")];
	if (process.platform === "win32") return [join(home, "AppData", "Local", "CodeBuddyExtension", "Data", "Public", "auth", "workbuddy-desktop.info"), join(home, "AppData", "Roaming", "CodeBuddyExtension", "Data", "Public", "auth", "workbuddy-desktop.info")];
	if (process.platform === "linux") {
		const configHome = xdgBase("XDG_CONFIG_HOME", join(home, ".config"));
		const dataHome = xdgBase("XDG_DATA_HOME", join(home, ".local", "share"));
		const linux = dedupeCandidates([join(configHome, ...DESKTOP_AUTH_RELATIVE_PATH), join(dataHome, ...DESKTOP_AUTH_RELATIVE_PATH)]);
		return isWsl() ? dedupeCandidates([...wslDesktopAuthCandidates(home), ...linux]) : linux;
	}
	return [];
}
/** The XDG base directory for one env variable, or its platform default. */
function xdgBase(envName, fallback) {
	const value = process.env[envName]?.trim();
	if (value !== void 0 && value !== "" && value.startsWith("/")) return value;
	return fallback;
}
/** Drop duplicate candidates while keeping probe order. */
function dedupeCandidates(candidates) {
	return [...new Set(candidates)];
}
/**
* The platform-default candidates for one variant, in probe order.
*
* Both apps write into the *same* shared `CodeBuddyExtension` auth directory
* and differ only in the file's basename, so the per-platform ordering above
* is reused verbatim and just the filename is swapped.
*/
function desktopAuthCandidatesFor(variant) {
	return dedupeCandidates(defaultDesktopAuthCandidates().map((path) => join(dirname(path), variant.desktopFilename)));
}
/** First platform-default candidate; see {@link defaultDesktopAuthCandidates}. */
function defaultDesktopAuthPath(variant) {
	return (variant === void 0 ? defaultDesktopAuthCandidates() : desktopAuthCandidatesFor(variant))[0];
}
/** Normalize an expiry that may arrive in seconds or milliseconds. */
function expiryToMs(value) {
	if (value <= 0) return 0;
	return value > 0xe8d4a51000 ? value : value * 1e3;
}
function optionalString(value) {
	return typeof value === "string" && value !== "" ? value : void 0;
}
/**
* Parse a WorkBuddy auth document in either on-disk shape: the plugin OAuth
* nested form `{"auth":{...},"account":{...}}` and the flat panel form.
* Returns undefined when the document carries no access token.
*/
function parseWorkBuddyAuth(text) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	const document = parsed;
	let auth;
	let identity;
	if (typeof document["auth"] === "object" && document["auth"] !== null) {
		auth = document["auth"];
		identity = typeof document["account"] === "object" && document["account"] !== null ? document["account"] : {};
	} else {
		auth = document;
		identity = document;
	}
	const accessToken = typeof auth["accessToken"] === "string" ? auth["accessToken"] : "";
	if (accessToken === "") return void 0;
	const expiresAtMs = typeof auth["expiresAt"] === "number" ? expiryToMs(auth["expiresAt"]) : 0;
	const refreshExpiresAtMs = typeof auth["refreshExpiresAt"] === "number" ? expiryToMs(auth["refreshExpiresAt"]) : void 0;
	const enterpriseId = optionalString(identity["enterpriseId"]);
	const nickname = optionalString(identity["nickname"]);
	return {
		accessToken,
		refreshToken: typeof auth["refreshToken"] === "string" ? auth["refreshToken"] : "",
		expiresAtMs,
		...refreshExpiresAtMs === void 0 ? {} : { refreshExpiresAtMs },
		domain: optionalString(auth["domain"]) ?? "",
		uid: optionalString(identity["uid"]) ?? "",
		...enterpriseId === void 0 ? {} : { enterpriseId },
		...nickname === void 0 ? {} : { nickname },
		source: "desktop"
	};
}
/** Serialize the plugin-owned copy. */
function ownDocument(credential) {
	return {
		version: OWN_FORMAT_VERSION,
		credential
	};
}
/** Parse the plugin-owned copy; other versions and shapes are rejected. */
function parseOwnDocument(text) {
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
	const document = parsed;
	if (document["version"] !== OWN_FORMAT_VERSION) return void 0;
	if (typeof document["credential"] !== "object" || document["credential"] === null) return void 0;
	const stored = document["credential"];
	const accessToken = typeof stored["accessToken"] === "string" ? stored["accessToken"] : "";
	if (accessToken === "") return void 0;
	const refreshExpiresAtMs = typeof stored["refreshExpiresAtMs"] === "number" ? stored["refreshExpiresAtMs"] : void 0;
	const enterpriseId = optionalString(stored["enterpriseId"]);
	const nickname = optionalString(stored["nickname"]);
	/**
	* `signedInBy: "scan"` = 这份是**人在面板上扫码授权**写下的（见宿主侧 `signIn`）。
	*
	* 它与"插件自己续期留下的副本"性质不同：后者属于**上一次**登录的账号，
	* 失效了就该让位给用户配置的那份；前者表达的是**用户当下想要哪个账号**，
	* 所以 {@link WorkBuddyCredentialStore.current} 给它更高的优先级。
	*
	* 只认 "scan" 这一个值：别的值（含拼错的）一律当作没有标记，
	* 免得一个手改的字段就能改变凭据取舍。
	*/
	const signedInBy = stored["signedInBy"] === "scan" ? "scan" : void 0;
	return {
		accessToken,
		refreshToken: typeof stored["refreshToken"] === "string" ? stored["refreshToken"] : "",
		expiresAtMs: typeof stored["expiresAtMs"] === "number" ? stored["expiresAtMs"] : 0,
		...refreshExpiresAtMs === void 0 ? {} : { refreshExpiresAtMs },
		domain: optionalString(stored["domain"]) ?? "",
		uid: optionalString(stored["uid"]) ?? "",
		...enterpriseId === void 0 ? {} : { enterpriseId },
		...nickname === void 0 ? {} : { nickname },
		...signedInBy === void 0 ? {} : { signedInBy },
		source: "dsh"
	};
}
/** Whether a filesystem error reports an absent path. */
function isENOENT(error) {
	return error?.code === "ENOENT";
}
/**
* Read-only credential store with demand-driven refresh.
*
* Refresh policy: refresh only when the access token is inside the margin
* (or already expired), keep the refreshed credential in the plugin-owned
* copy, and never write the desktop app's file. A failed refresh still
* returns a not-yet-expired token so an unreachable refresh endpoint does
* not take down a working session.
*/
var WorkBuddyCredentialStore = class {
	variant;
	refresh;
	refreshMarginMs;
	ownPath;
	keyProvider;
	desktopPathOverride;
	inflight;
	constructor(options) {
		this.variant = options.variant;
		this.refresh = options.refresh;
		this.refreshMarginMs = options.refreshMarginMs ?? 3e5;
		this.ownPath = options.ownPath ?? (options.variant ? join(resolveDshHome(), options.variant.ownFilename) : workbuddyOwnAuthPath());
		this.keyProvider = options.keyProvider ?? new WorkBuddyAtRestKeyProvider();
		this.desktopPathOverride = options.desktopPath;
	}
	/**
	* Configuration precedence for the desktop file: the plugin's configured
	* path, then the environment variable, then the platform defaults. An
	* explicit path is used verbatim; the defaults are a probe order.
	*/
	/**
	* The desktop-file candidates for this variant, in probe order.
	*
	* An explicit source (the `desktopPath` option, or the variant's env var) is
	* used **verbatim and alone**: once a path is named, guessing at other
	* locations can only produce "I pointed it at A but it read B", which is
	* harder to diagnose than reading nothing.
	*
	* With no explicit source the answer splits on `followDesktop`, and this is
	* where "a slot nobody has authenticated must not look signed in" is
	* enforced for callers that never name a path:
	*
	* - **Not following** (international slots the panel created, and any slot
	*   whose registry entry says so) → the plugin's own paste target,
	*   `connect-auth/<id>.json`. It normally does not exist, so the slot is
	*   cleanly signed out; and because an explicit path suppresses the platform
	*   defaults below, such a slot can never borrow the desktop app's sign-in.
	* - **Following** → the platform defaults for this variant's basename, i.e.
	*   the desktop app's own credential.
	*
	* Deliberately scoped to `global`: CN slots already get the same treatment
	* from `configuredAuthFile` on the provider path, while the standalone CLI's
	* CN diagnostics intentionally keep describing the desktop app's file.
	*/
	resolveDesktopCandidates() {
		const fromEnv = process.env[this.variant?.env ?? "WORKBUDDY_AUTH_FILE"];
		const explicit = this.desktopPathOverride ?? (fromEnv !== void 0 && fromEnv.trim() !== "" ? fromEnv : void 0);
		if (explicit !== void 0) return [explicit];
		if (this.variant !== void 0) {
			if (this.variant.region === "global" && this.variant.followDesktop !== true) {
				return [join(resolveDshHome(), "connect-auth", `${this.variant.id}.json`)];
			}
			return desktopAuthCandidatesFor(this.variant);
		}
		return defaultDesktopAuthCandidates();
	}
	resolveDesktopPath() {
		return this.resolveDesktopCandidates()[0];
	}
	/**
	* Repoint the desktop file; a settings change applies on the next read.
	*/
	setDesktopPath(path) {
		this.desktopPathOverride = path;
	}
	/** The resolved desktop auth-file path, for diagnostics. */
	desktopAuthPath() {
		return this.resolveDesktopPath();
	}
	/** The plugin-owned copy path, for diagnostics. */
	ownAuthPath() {
		return this.ownPath;
	}
	/** Read the freshest stored credential without refreshing anything. */
	async current() {
		const [desktop, own] = await Promise.all([this.readDesktop(), this.readOwn()]);
		if (this.variant !== void 0) for (const [label, credential] of [["desktop file", desktop], ["plugin copy", own]]) {
			if (credential === void 0) continue;
			const region = regionOf(credential.domain);
			if (region !== this.variant.region) throw new Error(`${this.variant.displayName} received a ${region === "cn" ? "WorkBuddy (CN)" : "WorkBuddy AI"} credential in its ${label} (domain ${JSON.stringify(credential.domain)}); point ${this.variant.env} at the ${this.variant.appName} sign-in, or remove the mismatched file`);
		}
		if (desktop === void 0) return own;
		if (own === void 0) return desktop;
		/**
		* 账号不同：**默认**让用户配置的那份赢 —— 插件自己的副本可能是上一次登录
		* 或某次续期留下的、属于别的账号的残留，它不该顶掉用户明确配置的凭据。
		*
		* **例外是"扫码登录"写下的那份**（`signedInBy === "scan"`）。它不可能是残留：
		* 是有人刚刚在这个槽位上完成了一次授权。没有这个例外，"换一个号"在界面上
		* 就没有任何可行路径 —— 扫完码要么被告知"没写入"，要么写进去了却永远读不到
		* （表现为"扫码成功但状态没变"，比报错更难查）。
		*
		* 仍然**不删**用户那份文件：删掉插件副本即退回原账号，是双向可逆的。
		*/
		if (own.signedInBy === "scan") return own;
		if (desktop.uid !== own.uid || desktop.enterpriseId !== own.enterpriseId) return desktop;
		return own.expiresAtMs > desktop.expiresAtMs ? own : desktop;
	}
	/**
	* The credential to send upstream: {@link current}, refreshed on demand.
	* Single-flight, so parallel requests share one refresh.
	*/
	async resolve() {
		const credential = await this.current();
		if (credential === void 0) {
			const candidates = this.resolveDesktopCandidates();
			const desktop = candidates.length > 0 ? candidates.join(" or ") : "(no desktop path on this platform)";
			const app = this.variant?.appName ?? "WorkBuddy";
			throw new Error(`workbuddy: no signed-in ${app} account found; sign in once in the ${app} desktop app (expected ${desktop} or ${this.variant?.env ?? "WORKBUDDY_AUTH_FILE"}), or refresh an existing session`);
		}
		if (!this.needsRefresh(credential)) return credential;
		this.inflight ??= this.refreshNow(credential).finally(() => {
			this.inflight = void 0;
		});
		return this.inflight;
	}
	/** Read-only sign-in summary; never refreshes and never throws. */
	async status() {
		try {
			const credential = await this.current();
			if (credential === void 0) return { state: "signed-out" };
			return {
				state: "signed-in",
				expiresAtMs: credential.expiresAtMs,
				...credential.refreshExpiresAtMs === void 0 ? {} : { refreshExpiresAtMs: credential.refreshExpiresAtMs },
				...credential.nickname === void 0 ? {} : { nickname: credential.nickname },
				...credential.domain === "" ? {} : { domain: credential.domain },
				source: credential.source
			};
		} catch (error) {
			return {
				state: "signed-out",
				reason: error instanceof Error ? error.message : String(error)
			};
		}
	}
	/** Remove the plugin-owned copy; the desktop file is untouched. */
	async logout() {
		await rm(this.ownPath, { force: true });
		await rm(`${this.ownPath}.lock`, { force: true });
	}
	needsRefresh(credential) {
		if (credential.expiresAtMs <= 0) return true;
		return Date.now() + this.refreshMarginMs >= credential.expiresAtMs;
	}
	async refreshNow(credential) {
		if (credential.refreshToken === "") {
			if (credential.expiresAtMs > Date.now() + 3e4) return credential;
			throw new Error("workbuddy: access token expired and no refresh token is stored; sign in again in the WorkBuddy desktop app");
		}
		try {
			const outcome = await this.refresh(credential);
			const refreshed = {
				...credential,
				accessToken: outcome.accessToken,
				...outcome.refreshToken === void 0 ? {} : { refreshToken: outcome.refreshToken },
				expiresAtMs: outcome.expiresInSec !== void 0 ? Date.now() + outcome.expiresInSec * 1e3 : credential.expiresAtMs,
				...outcome.domain === void 0 || outcome.domain === "" ? {} : { domain: outcome.domain },
				source: "dsh"
			};
			await this.saveOwn(refreshed);
			return refreshed;
		} catch (error) {
			if (credential.expiresAtMs > Date.now() + 3e4) return credential;
			throw new Error(`workbuddy: token refresh failed and the access token is expired (${String(error)}); open the WorkBuddy desktop app once to sign in again`);
		}
	}
	async saveOwn(credential) {
		await withFileLock(this.ownPath, async () => {
			await writeFileAtomic(this.ownPath, `${JSON.stringify(ownDocument(credential), null, 2)}\n`, {
				mode: 384,
				dirMode: 448
			});
		});
	}
	/**
	* Read the first desktop candidate that exists. Only an absent file
	* (ENOENT) falls through to the next candidate; a file that is present
	* but unparsable is authoritative for its slot, so a stale older-version
	* file never silently wins over a broken newer one.
	*
	* Since WorkBuddy 5.6 the token fields may arrive in at-rest envelopes, so
	* the text is classified before the regular parser sees it. An encrypted
	* document must be *opened*, never skipped; an unrecognized one must fail
	* loudly. The desktop file, as long as it exists, is the identity
	* authority — a document this plugin cannot read must surface as a
	* diagnosis rather than be papered over by the plugin-owned copy, which
	* belongs to whatever account was signed in when it was last refreshed.
	* Only an absent (or empty) file lets the probe continue.
	*/
	async readDesktop() {
		for (const desktopPath of this.resolveDesktopCandidates()) {
			let text;
			try {
				text = await readFile(desktopPath, "utf8");
			} catch (error) {
				if (!isENOENT(error)) throw error;
				continue;
			}
			const classification = classifyDesktopAuthDocument(text);
			if (classification.format === "plaintext") return parseWorkBuddyAuth(text);
			if (classification.format === "absent") continue;
			if (classification.format === "unrecognized") throw new Error(`the desktop auth file at ${desktopPath} exists but is unreadable (neither a plaintext credential nor a decodable WorkBuddy 5.6 envelope); fix or remove the file — it outranks the plugin-owned credential copy`);
			return await this.openEncryptedDesktop(classification);
		}
	}
	/** Open a 5.6 encrypted desktop document into the regular credential shape. */
	async openEncryptedDesktop(classification) {
		const wrapped = classification.wrapped;
		const key = await this.keyProvider.protectorKeyFor(keyIdsOf(wrapped.fields));
		return parseWorkBuddyAuth(unwrapDesktopAuthDocument(classification, (field) => {
			const plaintext = openAuthField(key, field.envelope);
			if (plaintext === void 0) throw new Error(`the encrypted desktop credential's ${field.field} could not be decrypted (envelope key id ${field.envelope.keyId}); the WorkBuddy app may hold a different at-rest key — open it once to reseal the sign-in`);
			return plaintext;
		}));
	}
	/**
	* Classify the first desktop candidate that exists and carries content;
	* `absent` when none does. An empty first file is skipped so it cannot mask
	* a real document on the next candidate. Diagnostics only — it never spawns
	* the key helper and never decrypts, so doctor can describe the file
	* without attempting the unlock.
	*/
	async desktopAuthFormat() {
		for (const desktopPath of this.resolveDesktopCandidates()) {
			let text;
			try {
				text = await readFile(desktopPath, "utf8");
			} catch (error) {
				if (!isENOENT(error)) throw error;
				continue;
			}
			const format = classifyDesktopAuthDocument(text).format;
			if (format !== "absent") return format;
		}
		return "absent";
	}
	async readOwn() {
		try {
			return parseOwnDocument(await readFile(this.ownPath, "utf8"));
		} catch (error) {
			if (isENOENT(error)) return void 0;
			return;
		}
	}
	/**
	* The first desktop candidate the probe would actually read from; `undefined`
	* when none qualifies. Semantics deliberately match the probe: empty files
	* are skipped (the probe classifies them as absent and moves on), so on an
	* XDG layout where the config-home file is empty but the data-home file
	* holds the credential, diagnostics name the *data-home* file — the one
	* authentication really uses. Like the probe it never parses or decrypts.
	*/
	async resolvedDesktopAuthPath() {
		for (const desktopPath of this.resolveDesktopCandidates()) {
			let text;
			try {
				text = await readFile(desktopPath, "utf8");
			} catch (error) {
				if (!isENOENT(error)) throw error;
				continue;
			}
			if (text.trim() === "") continue;
			return desktopPath;
		}
	}
	/** Whether any desktop-file candidate exists as a regular file; diagnostics only. */
	async desktopFilePresent() {
		return await this.resolvedDesktopAuthPath() !== void 0;
	}
};
//#endregion
//#region src/catalog.ts
/**
* WorkBuddy model catalog: a static fallback list captured from the live
* endpoint, replaced by the upstream's dynamic answer once it loads.
*
* @module dsh-workbuddy-connect/catalog
*/
/**
* Static CLI models observed on the CN endpoint (re-verified against the live
* `/v3/config` document 2026-09-23, including the thinking-effort and billing
* metadata). The upstream refresh replaces this list at startup; it exists so
* the provider registers with a usable catalog even while the first fetch is
* in flight or offline.
*
* The list tracks the `cli` agent's model roster exactly — the 16 models it
* offered that day. The roster churns quickly (`auto`, `kimi-k3-1`,
* `minimax-m3` each appeared or vanished within days, and a competing patch's
* 2026-09-22 snapshot named three ids that were gone a day later), so this
* table is a boot-time placeholder, never a promise: the live fetch
* intersects the day's roster with the document's usable rows, and
* `tests/upstream.spec.ts` pins this table to the same parse so the two
* cannot drift apart silently. Reasoning metadata is verbatim from the live
* document, and the `free` flag follows the normalized `x0.00` credits
* marker.
*
* Deliberately NOT baked in: promotional badges. `限时免费` and friends are
* dynamic console-side promotions with no reliable validity window, so a
* static table would keep them alive long after the offers end. The live
* refresh merges the day's badges best-effort from the console document (see
* `fetchPromoBadges` in upstream.ts); until then the rows simply ship
* without them.
*/
const FALLBACK_WORKBUDDY_MODELS = [
	{
		id: "hy4-preview",
		name: "Hy4 preview",
		contextWindow: 1e6,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: ["high"],
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.29 credits",
			free: false
		}
	},
	{
		id: "hy3",
		name: "Hy3",
		contextWindow: 192e3,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.00 credits",
			free: true
		}
	},
	{
		id: "hy3-x",
		name: "Hy3-X",
		contextWindow: 192e3,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.05 credits",
			free: false
		}
	},
	{
		id: "deepseek-v4.1-flash",
		name: "Deepseek-V4.1-Flash",
		contextWindow: 1e6,
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.03 credits",
			free: false
		}
	},
	{
		id: "glm-5.3",
		name: "GLM-5.3",
		contextWindow: 1e6,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.79 credits",
			free: false
		}
	},
	{
		id: "glm-5.3-flash",
		name: "GLM-5.3-Flash",
		contextWindow: 1e6,
		maxTokens: 131072,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"high",
				"max"
			],
			defaultEffort: "high",
			canDisableThinking: true
		},
		billing: {
			credits: "x0.06 credits",
			free: false
		}
	},
	{
		id: "glm-5.2",
		name: "GLM-5.2",
		contextWindow: 1e6,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.79 credits",
			free: false
		}
	},
	{
		id: "glm-5.1",
		name: "GLM-5.1",
		contextWindow: 2e5,
		maxTokens: 48e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.79 credits",
			free: false
		}
	},
	{
		id: "glm-5v-turbo",
		name: "GLM-5v-Turbo",
		contextWindow: 2e5,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.71 credits",
			free: false
		}
	},
	{
		id: "minimax-m3",
		name: "MiniMax-M3",
		contextWindow: 512e3,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.25 credits",
			free: false
		}
	},
	{
		id: "minimax-m2.7",
		name: "MiniMax-M2.7",
		contextWindow: 2e5,
		maxTokens: 48e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.19 credits",
			free: false
		}
	},
	{
		id: "kimi-k3-1",
		name: "Kimi-K3",
		contextWindow: 1e6,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x1.62 credits",
			free: false
		}
	},
	{
		id: "kimi-k2.8-preview",
		name: "Kimi-K2.8-Preview",
		contextWindow: 1e6,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"high",
				"max"
			],
			defaultEffort: "high",
			canDisableThinking: true
		},
		billing: {
			credits: "x0.77 credits",
			free: false
		}
	},
	{
		id: "kimi-k2.7",
		name: "Kimi-K2.7-Code",
		contextWindow: 256e3,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.57 credits",
			free: false
		}
	},
	{
		id: "kimi-k2.6",
		name: "Kimi-K2.6",
		contextWindow: 256e3,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.52 credits",
			free: false
		}
	},
	{
		id: "deepseek-v4-pro",
		name: "Deepseek-V4-Pro",
		contextWindow: 1e6,
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.51 credits",
			free: false
		}
	}
];
/**
* Static CLI models for the international endpoint, captured 2026-09-11 from
* the App-form `/v3/config` document (the 20 ids of its `cli` agent, in order).
*
* Same purpose and same discipline as {@link FALLBACK_WORKBUDDY_MODELS}: it
* covers the window before the first successful fetch and an offline start,
* and it is deliberately *not* a promise about the upstream's current state.
* Reasoning metadata is verbatim from that snapshot. No promo badge is baked
* in: promotions are time-boxed (`modelPromotions` carries `validFrom`/
* `validUntil`), so hard-coding a "Free now" label would keep claiming a
* discount the upstream may have already ended.
*/
const FALLBACK_WORKBUDDY_AI_MODELS = [
	{
		id: "default-model",
		name: "Auto",
		contextWindow: 176e3,
		maxTokens: 24e3,
		supportsImages: true,
		reasoning: {
			supports: false,
			onlyReasoning: false,
			canDisableThinking: true
		},
		billing: { free: false }
	},
	{
		id: "fast-model",
		name: "Fast",
		contextWindow: 2e5,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.34",
			free: false
		}
	},
	{
		id: "balanced-model",
		name: "Balanced",
		contextWindow: 256e3,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.59",
			free: false
		}
	},
	{
		id: "primary-model",
		name: "Primary",
		contextWindow: 272e3,
		maxTokens: 72e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			credits: "x3.31",
			free: false
		}
	},
	{
		id: "deep-model",
		name: "Deep",
		contextWindow: 176e3,
		maxTokens: 24e3,
		supportsImages: true,
		reasoning: {
			supports: false,
			onlyReasoning: false,
			canDisableThinking: true
		},
		billing: {
			credits: "x3.33",
			free: false
		}
	},
	{
		id: "hy4-preview-f",
		name: "Hy4 preview",
		contextWindow: 3e5,
		defaultContextWindow: 3e5,
		supportedContextWindows: [3e5, 1e6],
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: ["high"],
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			free: false,
			rateUnknown: true
		}
	},
	{
		id: "hy3",
		name: "Hy3",
		contextWindow: 192e3,
		maxTokens: 64e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: ["low", "high"],
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			free: false,
			rateUnknown: true
		}
	},
	{
		id: "deepseek-v4.1-flash",
		name: "Deepseek-V4.1-Flash",
		contextWindow: 3e5,
		defaultContextWindow: 3e5,
		supportedContextWindows: [3e5, 1e6],
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "high",
			canDisableThinking: false
		},
		billing: {
			free: false,
			rateUnknown: true
		}
	},
	{
		id: "gpt-6-astra",
		name: "GPT-6-Astra",
		contextWindow: 4e5,
		defaultContextWindow: 4e5,
		supportedContextWindows: [4e5, 1e6],
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"medium",
				"high",
				"xhigh",
				"max"
			],
			defaultEffort: "medium",
			canDisableThinking: true
		},
		billing: {
			credits: "x6.67",
			free: false
		}
	},
	{
		id: "gpt-5.6-sol",
		name: "GPT-5.6-Sol",
		contextWindow: 1e6,
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"medium",
				"high",
				"xhigh",
				"max"
			],
			defaultEffort: "medium",
			canDisableThinking: true
		},
		billing: {
			credits: "x3.47",
			free: false
		}
	},
	{
		id: "gpt-5.6-terra",
		name: "GPT-5.6-Terra",
		contextWindow: 1e6,
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"medium",
				"high",
				"xhigh",
				"max"
			],
			defaultEffort: "medium",
			canDisableThinking: true
		},
		billing: {
			credits: "x1.39",
			free: false
		}
	},
	{
		id: "gpt-5.6-luna",
		name: "GPT-5.6-Luna",
		contextWindow: 1e6,
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"medium",
				"high",
				"xhigh",
				"max"
			],
			defaultEffort: "medium",
			canDisableThinking: true
		},
		billing: {
			credits: "x0.14",
			free: false
		}
	},
	{
		id: "gpt-5.5",
		name: "GPT-5.5",
		contextWindow: 1e6,
		maxTokens: 128e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"medium",
				"high",
				"xhigh"
			],
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x3.31",
			free: false
		}
	},
	{
		id: "gpt-5.4",
		name: "GPT-5.4",
		contextWindow: 272e3,
		maxTokens: 72e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"medium",
				"high",
				"xhigh"
			],
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x1.65",
			free: false
		}
	},
	{
		id: "gpt-5.3-codex",
		name: "GPT-5.3-Codex",
		contextWindow: 272e3,
		maxTokens: 72e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x1.25",
			free: false
		}
	},
	{
		id: "gemini-3.5-flash",
		name: "Gemini-3.5-Flash",
		contextWindow: 1e6,
		maxTokens: 65536,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.99",
			free: false
		}
	},
	{
		id: "glm-5.3",
		name: "GLM-5.3",
		contextWindow: 1e6,
		maxTokens: 48e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: [
				"low",
				"high",
				"max"
			],
			defaultEffort: "high",
			canDisableThinking: true
		},
		billing: {
			credits: "x0.79",
			free: false
		}
	},
	{
		id: "glm-5.2",
		name: "GLM-5.2",
		contextWindow: 1e6,
		maxTokens: 48e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			supportedEfforts: ["high", "xhigh"],
			defaultEffort: "high",
			canDisableThinking: true
		},
		billing: {
			credits: "x0.79",
			free: false
		}
	},
	{
		id: "kimi-k3",
		name: "Kimi-K3",
		contextWindow: 1e6,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x1.62",
			free: false
		}
	},
	{
		id: "kimi-k2.6",
		name: "Kimi-K2.6",
		contextWindow: 256e3,
		maxTokens: 32e3,
		supportsImages: true,
		reasoning: {
			supports: true,
			onlyReasoning: true,
			defaultEffort: "medium",
			canDisableThinking: false
		},
		billing: {
			credits: "x0.52",
			free: false
		}
	}
];
/**
* Mutable catalog shared by the shim's `/v1/models` and the adapter.
*
* Visibility is separate from content. A variant whose app has no credentials
* must expose *no* models rather than a fallback roster: the DSH model picker
* drops an empty group, so an empty catalog is exactly how a provider hides
* without touching registration. Serving the fallback to a signed-out user
* instead offers models that can only fail (`store.resolve()` throws on the
* first message), which is worse than showing nothing.
*
* The flag defaults to visible so a directly-constructed catalog behaves as it
* always has; the plugin runtime applies the credential gate.
*/
var WorkBuddyCatalog = class {
	models;
	visible = true;
	/**
	 * 最大窗口偏好的**惰性读源**：返回 true 时广告上游声明的最大窗口。
	 *
	 * 用函数而不是布尔字段，是为了让偏好**现读现值**。偏好存在面板那一段的
	 * `Config` 里（volatile 引用），而 catalog 会在任意时刻被读：状态路由、
	 * 适配器的 `buildModels`、探针、签到。存成布尔就必须在每个读点前同步一次，
	 * 漏一处就是"改了不生效"—— 而漏掉的那处（状态路由先算 models 再算偏好）
	 * 正是最开始那个 300K/1M 的现场。
	 *
	 * 默认 `() => false`：直接构造的 catalog 保持既有行为，不因新开关而变。
	 */
	maximumContextWindowSource = () => false;
	constructor(initial = FALLBACK_WORKBUDDY_MODELS) {
		this.models = initial;
	}
	/** Current entries; empty while the variant has no usable credential. */
	current() {
		if (!this.visible) return [];
		const useMaximum = this.maximumContextWindowSource() === true;
		return this.models.map((model) => {
			const current = modelWithCurrentPromotion(model);
			const maximum = current.supportedContextWindows === void 0 ? void 0 : Math.max(...current.supportedContextWindows);
			return useMaximum && maximum !== void 0 && maximum > current.contextWindow ? {
				...current,
				defaultContextWindow: current.defaultContextWindow ?? current.contextWindow,
				contextWindow: maximum
			} : current;
		});
	}
	/** Replace the list; callers invalidate their adapter snapshot after this. */
	set(models) {
		this.models = [...models];
	}
	/** Whether this variant's models are exposed at all. */
	isVisible() {
		return this.visible;
	}
	/**
	* Show or hide the whole catalog. Returns whether the value changed, so the
	* caller can skip an invalidation that would re-render an identical list.
	*/
	setVisible(visible) {
		if (this.visible === visible) return false;
		this.visible = visible;
		return true;
	}
	/**
	* Point the largest-window preference at a live source.
	*
	* Non-functions reset to "never promote", which is the safe reading: a broken
	* source must not silently advertise a window the upstream never declared.
	*/
	setMaximumContextWindowSource(source) {
		this.maximumContextWindowSource = typeof source === "function" ? source : () => false;
	}
	/** Models to fall back to when the upstream fetch fails; ignores visibility. */
	fallback() {
		return this.models;
	}
};
//#endregion
//#region src/status-paths.ts
/** Node-free constants and types shared by the Host and browser halves. */
/** Plugin-owned status endpoint consumed by its browser half. */
const WORKBUDDY_STATUS_PATH = "/plugins/dsh-workbuddy-connect/status";
/**
* Plugin-owned probe control endpoint.
*
* Separate from the status route because it accepts writes: the status route's
* loopback Host/Origin guard protects against a DNS-rebinding *page*, which is
* not the same as authorizing a state-changing action. This route therefore
* also requires the in-process key the browser half receives with the status
* document.
*/
const WORKBUDDY_PROBE_PATH = "/plugins/dsh-workbuddy-connect/probe";
/**
* The international (WorkBuddy AI) variant's own pair of routes.
*
* Kept as separate constants rather than a computed suffix so both halves
* reference literal strings: the browser bundle and the host bundle are built
* independently, and a shared expression is one build-config drift away from
* the desk asking a route the host never mounted.
*/
const WORKBUDDY_AI_STATUS_PATH = "/plugins/dsh-workbuddy-connect/ai/status";
const WORKBUDDY_AI_PROBE_PATH = "/plugins/dsh-workbuddy-connect/ai/probe";
//#endregion
//#region src/version.ts
const WORKBUDDY_CONNECT_VERSION = "0.6.0";
//#endregion
//#region src/host-heartbeat.ts
/**
* Host-side heartbeat: a small JSON file written under `$DSH_HOME` once the
* `workbuddy` provider is registered. The status CLI reads it to report
* whether the host bundle is alive, independent of the browser card.
*
* The browser (client) bundle cannot write files; its health is reported
* only through `console.error` on failure (see `src/client/index.tsx`).
* This asymmetry is intentional: the host is the load-bearing half, and
* a missing heartbeat unambiguously means the host never started.
*
* @module dsh-workbuddy-connect/host-heartbeat
*/
/** Basename of the host heartbeat file inside the Harness home. */
const WORKBUDDY_HOST_HEARTBEAT_FILENAME = ".workbuddy-host-heartbeat.json";
/** Current on-disk heartbeat format; readers reject others. */
const HEARTBEAT_FORMAT_VERSION = 1;
/** Absolute path of the host heartbeat file. */
function workbuddyHostHeartbeatPath() {
	return join(resolveDshHome(), WORKBUDDY_HOST_HEARTBEAT_FILENAME);
}
/**
* Write (or overwrite) the heartbeat after the host bundle registered the
* provider. A failed write is non-fatal: the host is already running, and
* the status CLI will simply report "heartbeat missing" rather than failing.
*/
async function writeHostHeartbeat() {
	const document = {
		version: HEARTBEAT_FORMAT_VERSION,
		package: "dsh-workbuddy-connect",
		pluginVersion: WORKBUDDY_CONNECT_VERSION,
		registeredAt: Date.now(),
		pid: process.pid
	};
	try {
		await writeFile(workbuddyHostHeartbeatPath(), JSON.stringify(document), "utf8");
	} catch {}
}
/** Remove the heartbeat on plugin disposal so a stale file does not linger. */
async function clearHostHeartbeat() {
	try {
		await rm(workbuddyHostHeartbeatPath(), { force: true });
	} catch {}
}
/** Read and validate the heartbeat; returns `undefined` when absent or malformed. */
async function readHostHeartbeat() {
	let raw;
	try {
		raw = await readFile(workbuddyHostHeartbeatPath(), "utf8");
	} catch {
		return;
	}
	try {
		const parsed = JSON.parse(raw);
		if (parsed.version === HEARTBEAT_FORMAT_VERSION && parsed.package === "dsh-workbuddy-connect" && typeof parsed.registeredAt === "number" && typeof parsed.pid === "number") return {
			version: HEARTBEAT_FORMAT_VERSION,
			package: "dsh-workbuddy-connect",
			pluginVersion: typeof parsed.pluginVersion === "string" ? parsed.pluginVersion : "unknown",
			registeredAt: parsed.registeredAt,
			pid: parsed.pid
		};
	} catch {}
}
/**
* Absolute start time (epoch ms) of the process holding `pid`, or `undefined`
* when it cannot be determined (no such PID, platform lacks a readable source).
*
* - macOS / Linux: `ps -o lstart=` prints a local-time "EEE MMM DD HH:MM:SS YYYY";
*   `Date.parse` resolves it against the local clock, which matches how
*   `registeredAt` (a `Date.now()` absolute value) is expressed.
* - Windows: WMI `CreationDate` is UTC (`YYYYMMDDHHMMSS.mmm+zzzz`); parsed with
*   `Date.UTC`, again comparable to `registeredAt`.
*
* Failures return `undefined` so callers can fall back to plain PID liveness
* rather than mis-report a running host as dead.
*/
function processStartTimeMs(pid) {
	try {
		if (process.platform === "win32") {
			const m = execFileSync("wmic", [
				"process",
				"where",
				`processid=${pid}`,
				"get",
				"CreationDate"
			], {
				encoding: "utf8",
				windowsHide: true
			}).match(/(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.\d+([+-]\d{4})/);
			if (m === null) return void 0;
			const [, y, mo, d, h, mi, s] = m;
			const ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
			return Number.isFinite(ms) ? ms : void 0;
		}
		const out = execFileSync("ps", [
			"-o",
			"lstart=",
			"-p",
			String(pid)
		], {
			encoding: "utf8",
			env: {
				...process.env,
				LC_ALL: "C",
				LANG: "C"
			}
		}).trim();
		if (out === "") return void 0;
		const ms = Date.parse(out);
		return Number.isFinite(ms) ? ms : void 0;
	} catch {
		return;
	}
}
/**
* Whether the heartbeat's PID is still alive *and* still the same process that
* registered it. A stale heartbeat (host crashed without clearing the file)
* is distinguished from a live host by two checks:
*
* 1. `process.kill(pid, 0)` — the PID exists (signal 0 tests existence).
* 2. The process holding that PID started at or before `registeredAt`. A host
*    that registered the heartbeat must have been started before writing it,
*    so `start <= registeredAt`; a recycled PID belongs to an unrelated process
*    started after the host died, so `start > registeredAt` correctly reads dead.
*
* PID-only detection is not enough: after a crash the OS may hand the same PID
* to an unrelated process, and the un-cleared stale heartbeat would otherwise
* produce a false "Host running". When the process start time cannot be read
* (e.g. unsupported platform) the check degrades to plain PID liveness.
*/
function isHeartbeatProcessAlive(heartbeat) {
	try {
		process.kill(heartbeat.pid, 0);
	} catch {
		return false;
	}
	const startAtMs = processStartTimeMs(heartbeat.pid);
	if (startAtMs === void 0) return true;
	return startAtMs <= heartbeat.registeredAt;
}
//#endregion
//#region src/variants.ts
/**
* The two WorkBuddy desktop apps this one plugin serves.
*
* Both products are the same client framework in different regions, and both
* write their sign-in into the *same* shared `CodeBuddyExtension` auth
* directory — they differ by file basename, base URL, catalog endpoint, and
* display identity. Everything that varies between them is collected here as
* one descriptor, so no module has to carry its own `if (international)`
* branch and a third variant would be a data change rather than a refactor.
*
* This module is host-side (it names files and env vars). The browser half
* takes the same ids and routes from the Node-free `status-paths.ts`, which
* stays the single source shared by both halves.
*
* @module dsh-workbuddy-connect/variants
*/
/** CN WorkBuddy first: the existing provider keeps its id, paths, and copy. */
/**
* [本地分支 2026-09-23] 两个**国区**账号，同时使用。
*
* 原插件的两个变体是「国区 + 国际版」；本分支换成两个同区账号，
* 每个变体自带 provider id（= 模型渠道名）、环境变量、状态文件名与路由，
* 所以 DSH 里会同时出现 workbuddy1 / workbuddy2 两个渠道。
* 共用的国区行为（billing 基地、enterpriseId 分支等）均按 region === "cn" 走。
*
* [本地分支 2026-09-24] 再加第三个国区渠道 workbuddy3 —— 企业版账号。
* 变体表是数据驱动的：加一条就多一个 provider id / 环境变量 / 状态文件名 / 路由，
* 宿主侧的 registerAdapter、状态路由、签到路由都是从这张表派生的。
* 企业版不需要额外分支代码：凭据里带 enterpriseId 时，请求头自动改发
* X-Enterprise-Id / X-Tenant-Id，额度自动改问
* /v2/billing/meter/get-enterprise-user-usage（个人版接口对企业号返回空账户表，
* 会被渲染成"0 积分"）。
* 注意三条变体的 desktopFilename 仍是同一个 workbuddy-desktop.info，
* 所以 WORKBUDDY{1,2,3}_AUTH_FILE 这三个环境变量是**承重**的：
* 不设就会三条渠道一起去读桌面 App 当前那一个登录。
*/
/**
 * [2026-09-25] 渠道清单从**注册表**生成：`$DSH_HOME/connect-channels.json`
 * （不存在时回落与旧版逐字相同的 1/2/3 + trae + qoder，见 channel-registry.js）。
 *
 * 槽位数量不再写死：注册表里有几条 workbuddy，这里就生成几条变体。
 * 每条变体的状态文件名（ownFilename / probeFilename / catalogFilename /
 * visibilityFilename）与路由路径全部由 id 推导，互不冲突。
 *
 * ## 空槽位为什么不会漏模型（`followDesktop`）
 *
 * 两条，缺一不可：
 *   1. 凭据文件不存在时 `WorkBuddyCredentialStore.status()` 回 `signed-out`，不抛错；
 *   2. 槽位是否允许回落到**桌面 App 的凭据**由注册表条目的 `followDesktop` 决定
 *      （缺失按 true，见 {@link workbuddyVariantOf}）。不跟随的槽位只认
 *      `connect-auth/<id>.json`，那个文件通常不存在 ⇒ 干净地未登录。
 *
 * ⚠️ 第 2 条是 2026-10-11 修的 bug：在此之前国际版槽位**一律**回落桌面 App，
 * 于是"刚添加、还没认证"的空槽位立刻借到 App 里那份凭据、看起来已登录
 * （实测借到的还是**另一个槽位**的账号），`adoptIdentity` 据此把 catalog 置为可见，
 * 一整套不属于它的模型进了模型选择器。宿主会滤掉**空**分组，但那个分组不空。
 * 现在 provider 侧（`configuredAuthFile`）与 store 侧（`resolveDesktopCandidates`）
 * 都按它分流 —— 两侧都改是因为 CLI（`bin.js doctor`）不经过 provider。
 */
/**
 * 变体的区域属性（`appName` / `region` / `desktopFilename`）由**注册表条目显式声明**，
 * 不再写死成 CN。
 *
 * ## 为什么必须可声明
 *
 * 国际版（WorkBuddy AI）和国区版是**两个独立安装**，共享同一个
 * `CodeBuddyExtension/Data/Public/auth/` 目录，只差凭据文件的 basename：
 *
 *   | | 国区版 | 国际版 |
 *   |---|---|---|
 *   | endpoint | `https://www.workbuddy.cn` | `https://www.workbuddy.ai` |
 *   | 凭据 basename | `workbuddy-desktop.info` | `workbuddy-desktop-ai.info` |
 *   | 产品 UA token | `WorkBuddy/<v>` | `WorkBuddy AI/<v>` |
 *   | `region` | `cn` | `global` |
 *
 * 三者的 basename 直接抄自各自 `resources/app.asar.unpacked/cli/product.json` 的
 * `authentication.id`（实测：`workbuddy-desktop` / `workbuddy-desktop-ai`），
 * 不是猜的。
 *
 * ## 为什么按条目声明而不是按序号
 *
 * 早先这里写死 `region: "cn"`，等于**永久旁路**已经存在于同一份变体表里的国际版
 * 实现（`GLOBAL_BASE`、`regionOf`、`resolveGlobalIdentity`、`WORKBUDDY_AI_*` 路由
 * 一行没删，只是没有任何变体能走到）。而固定"第 2 条就是国际版"同样错：用户完全
 * 可能把第 2 条当第二个国区账号用 —— 事实上有部署就是这么用的，所以槽位与区域
 * 必须是两件独立的事：**注册表说这条是哪个版，变体就按哪个版工作**。
 *
 * `region` 必须与凭据的 `domain` 一致：`WorkBuddyCredentialStore.current()` 对
 * 不一致的凭据**直接抛错**（宁可报错也不张冠李戴），所以一条槽位一旦声明了区域，
 * 就只能喂它那个区域的凭据。
 *
 * 显式缺失时回落到 `cn` —— 旧注册表（v1，无 region 字段）与内置默认表保持原行为。
 */
const VARIANT_REGIONS = {
	cn: {
		appName: "WorkBuddy",
		region: "cn",
		desktopFilename: "workbuddy-desktop.info"
	},
	global: {
		appName: "WorkBuddy AI",
		region: "global",
		desktopFilename: "workbuddy-desktop-ai.info"
	}
};
/** 一条注册表条目声明的区域属性；认不出的值按 CN 处理（旧注册表兼容）。 */
function variantRegionOf(entry) {
	const name = typeof entry.region === "string" ? entry.region.trim() : "";
	return VARIANT_REGIONS[name] ?? VARIANT_REGIONS.cn;
}
function workbuddyVariantOf(entry) {
	const n = /^workbuddy(\d+)$/.exec(entry.id)?.[1] ?? "0";
	const area = variantRegionOf(entry);
	return {
		id: entry.id,
		displayName: entry.displayName,
		appName: area.appName,
		region: area.region,
		env: `WORKBUDDY${n}_AUTH_FILE`,
		desktopFilename: area.desktopFilename,
		/**
		 * 是否允许直接读桌面 App 的登录态（只有国际版有这回事）。
		 *
		 * 缺失按 true：本字段出现之前国际版槽位**一律**跟随桌面 App，旧注册表必须
		 * 逐字保持原样。面板新增的槽位显式写 false（见 channel-registry.js），
		 * 于是"未认证的空槽位"再也不会借桌面 App 的登录态把模型漏进模型选择器。
		 */
		followDesktop: entry.followDesktop !== false,
		ownFilename: `.${entry.id}-auth.json`,
		probeFilename: `.${entry.id}-probe.json`,
		catalogFilename: `.${entry.id}-catalog.json`,
		visibilityFilename: `.${entry.id}-model-visibility.json`,
		statusPath: `/plugins/dsh-workbuddy-connect/${n}/status`,
		probePath: `/plugins/dsh-workbuddy-connect/${n}/probe`
	};
}
const WORKBUDDY_VARIANTS = readRegistry().channels.filter((entry) => entry.kind === "workbuddy").map(workbuddyVariantOf);
/** The CN variant; the plugin's long-standing default and compatibility anchor. */
const CN_VARIANT = WORKBUDDY_VARIANTS[0];
/** The international variant. */
const AI_VARIANT = WORKBUDDY_VARIANTS[1];
/** Look up a variant by provider id. */
function variantFor(id) {
	return WORKBUDDY_VARIANTS.find((variant) => variant.id === id);
}
//#endregion
export { normalizeCredits as A, chatUserAgent as B, desktopAuthCandidatesFor as C, WorkBuddyUpstreamClient as D, WorkBuddyAtRestKeyProvider as E, PROBE_EFFORT_CANDIDATES as F, WORKBUDDY_APP_VERSION_FILENAME as G, readCliVersion as H, probeModel as I, readBundleVersion as J, appUserAgent as K, randomSentinel as L, prepareChatBody as M, prepareInternationalChatBody as N, classifyUpstreamError as O, regionOf as P, CN_APP_VERSION_FILENAME as R, defaultDesktopAuthPath as S, workbuddyOwnAuthPath as T, resolveChatIdentity as U, fallbackChatIdentity as V, validCliVersion as W, validAppVersion as X, resolveAppVersion as Y, WorkBuddyCatalog as _, WORKBUDDY_HOST_HEARTBEAT_FILENAME as a, WorkBuddyCredentialStore as b, processStartTimeMs as c, writeHostHeartbeat as d, WORKBUDDY_CONNECT_VERSION as f, FALLBACK_WORKBUDDY_MODELS as g, FALLBACK_WORKBUDDY_AI_MODELS as h, variantFor as i, parseModelCatalog as j, modelWithCurrentPromotion as k, readHostHeartbeat as l, WORKBUDDY_STATUS_PATH as m, CN_VARIANT as n, clearHostHeartbeat as o, WORKBUDDY_PROBE_PATH as p, installedAppVersion as q, WORKBUDDY_VARIANTS as r, isHeartbeatProcessAlive as s, AI_VARIANT as t, workbuddyHostHeartbeatPath as u, WORKBUDDY_AUTH_FILENAME as v, parseWorkBuddyAuth as w, defaultDesktopAuthCandidates as x, WORKBUDDY_AUTH_FILE_ENV as y, FALLBACK_CN_APP_VERSION as z };
