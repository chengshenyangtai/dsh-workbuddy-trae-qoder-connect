/**
 * 解析"当前装着的这份插件"的目录。
 *
 * 探针只关心**跑着的那份**,所以不写死目录名:改成按 profile 的依赖键找
 * ——包名改过一次(dsh-connect → dsh-workbuddy-trae-qoder-connect),写死的
 * 名字会让整批探针以 ENOENT 变红,而那看起来像"断言失败",实际只是路径没了。
 *
 * 判定用 `lib/providers/workbuddy/index.js` 这个组合,避免撞上其他插件的 lib/。
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PROFILE = join(homedir(), ".dsh", "profiles", "desktop");
/** 本仓库根（probes/ 的上一级）—— 没有安装副本时兜底用它。 */
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");

const hasMarker = (dir) => existsSync(join(dir, "lib", "providers", "workbuddy", "index.js"));

/** @returns {string} 插件包根目录(绝对路径) */
export function installedPackageDir() {
	if (process.env.DSH_CONNECT_DIR) return join(PROFILE, "node_modules", process.env.DSH_CONNECT_DIR);
	const root = join(PROFILE, "node_modules");
	try {
		const deps = JSON.parse(readFileSync(join(PROFILE, "package.json"), "utf8")).dependencies ?? {};
		for (const key of Object.keys(deps)) {
			if (key.includes("connect") && hasMarker(join(root, key))) return join(root, key);
		}
	} catch {
		/* profile 读不到就往下兜底 */
	}
	const installed = join(root, "dsh-workbuddy-trae-qoder-connect");
	if (hasMarker(installed)) return installed;
	/**
	 * 没装就回落到**仓库自己的源码**，而不是返回一个不存在的路径。
	 *
	 * 这些探针的用途是"证明提交上去的那份是对的"；在没装插件的机器（CI、刚 clone、
	 * 或用户临时卸载了插件）上直接 ENOENT 会让整批探针以 CRASH 的样子变红，看起来
	 * 像源码缺文件。回落时打一行提示，避免有人以为测的是"跑着的那份"。
	 */
	console.error(`[probes] 没有安装副本（${installed}），改为验证仓库源码：${REPO}`);
	return REPO;
}

/** @returns {string} 插件 lib/ 目录(绝对路径) */
export function installedLibDir() {
	return join(installedPackageDir(), "lib");
}
