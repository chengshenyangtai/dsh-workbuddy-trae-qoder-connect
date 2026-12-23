import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
const HOME = os.homedir();

/** 平台候选浏览器路径。 */
function browserCandidates(explicitBrowser) {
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

export function findBrowser(explicitBrowser = process.env.DSH_DOUBAO_BROWSER) {
  for (const candidate of browserCandidates(explicitBrowser)) {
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
