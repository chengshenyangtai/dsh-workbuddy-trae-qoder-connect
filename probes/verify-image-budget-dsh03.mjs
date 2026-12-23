/**
 * DSH 0.3 带图请求报 `Image request maxImageBytes must be a positive integer.`
 * （INVALID_ATTACHMENT_REF）的回归探针（2026-12-21）。
 *
 * 四家 provider 都把**手工拼好的已解析 profile** 交给 `PiAiAdapter`，绕过了宿主的
 * `resolveProfiles()` 默认值填充。0.3 的 `resolveImageRequestBudget()` 改为读
 * `profile.requestImageBudgetCount` 与内部字段 `profile.maxImageBytes`：
 *
 *   allocated = floor(maxRequestImageBytes / requestImageBudgetCount / 4) * 3
 *   maxImageBytes = min(allocated, profile.maxImageBytes ?? catalog ?? 1 MiB)
 *
 * 少了 requestImageBudgetCount 就是 NaN，`NaN < 1` 为 false 不会被拦，一路传到
 * dsh-attachment-local 才被拒。本探针用同一公式算四家的预算，必须是正整数。
 *
 * ⚠️ 豆包渠道**只发文本**（带图请求在 shim 里降级成文字提示），但预算仍必须是
 * 正整数：写 0 会让带图请求在宿主侧算出 0 字节预算然后抛错，根本走不到降级提示。
 *
 * 反向验证：删掉任一 provider 里的 `requestImageBudgetCount`，本探针必须变红。
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const providers = join(dirname(fileURLToPath(import.meta.url)), "..", "lib", "providers");
let fail = 0;

for (const name of ["workbuddy", "trae", "qoder", "doubao"]) {
  const src = readFileSync(join(providers, name, "index.js"), "utf8");
  const literal = src.match(/const REQUEST_IMAGE_BUDGETS = (\{[\s\S]*?\});/u)?.[1];
  const budgets = literal === undefined ? {} : Function(`return ${literal}`)();
  const allocated = Math.floor(budgets.maxRequestImageBytes / budgets.requestImageBudgetCount / 4) * 3;
  const maxImageBytes = Math.min(allocated, budgets.maxImageBytes ?? 1048576);
  const ok = Number.isSafeInteger(maxImageBytes) && maxImageBytes > 0
    && Number.isSafeInteger(budgets.maxRequestImages) && budgets.maxRequestImages > 0
    && Number.isSafeInteger(budgets.imageOffloadCountQuantum)
    && budgets.imageOffloadCountQuantum > 0 && budgets.imageOffloadCountQuantum <= budgets.maxRequestImages;
  if (!ok) fail += 1;
  console.log(`  ${ok ? "✓" : "✗"} ${name}: maxImageBytes=${maxImageBytes}`);
}

if (fail > 0) process.exitCode = 1;
