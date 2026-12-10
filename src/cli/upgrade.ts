import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveLocale, type SupportedLocale } from "../i18n.js";
import { getPackageVersion, isNewerSemver } from "../paths.js";
import { loadCachedOrBundledStatusSnapshot } from "./doctor.js";

const execFileAsync = promisify(execFile);

export interface UpgradeOptions {
  dryRun?: boolean;
  lang?: string;
  currentVersion?: string;
  fetchImpl?: typeof fetch;
  runNpmInstall?: () => Promise<{ stdout: string; stderr: string }>;
}

export interface UpgradeResult {
  status: "up_to_date" | "dry_run" | "upgraded" | "check_failed";
  current_version: string;
  latest_version: string | null;
  source: "npm_registry" | "status_snapshot" | "unavailable";
  command: string;
  locale: SupportedLocale;
  message: string;
}

const NPM_LATEST_URL = "https://registry.npmjs.org/agycraft-mcp/latest";
const UPGRADE_COMMAND = "npm install -g agycraft-mcp@latest";

async function fetchLatestFromNpm(
  fetchImpl: typeof fetch,
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetchImpl(NPM_LATEST_URL, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      return null;
    }
    const data = (await res.json()) as { version?: unknown };
    return typeof data?.version === "string" && data.version.trim().length > 0
      ? data.version.trim().replace(/^v/i, "")
      : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function runUpgrade(options?: UpgradeOptions): Promise<UpgradeResult> {
  const locale: SupportedLocale = resolveLocale(options?.lang, process.env);
  const currentVersion = options?.currentVersion ?? getPackageVersion();
  const fetchImpl = options?.fetchImpl ?? fetch;

  let latestVersion = await fetchLatestFromNpm(fetchImpl);
  let source: UpgradeResult["source"] = latestVersion ? "npm_registry" : "unavailable";

  if (!latestVersion) {
    const snap = await loadCachedOrBundledStatusSnapshot();
    const snapVer = snap?.latest_versions?.agycraft_mcp;
    if (typeof snapVer === "string" && snapVer.trim().length > 0) {
      latestVersion = snapVer.trim().replace(/^v/i, "");
      source = "status_snapshot";
    }
  }

  if (!latestVersion) {
    return {
      status: "check_failed",
      current_version: currentVersion,
      latest_version: null,
      source: "unavailable",
      command: UPGRADE_COMMAND,
      locale,
      message:
        locale === "zh"
          ? `无法查询最新版本（当前 v${currentVersion}），请手动执行：${UPGRADE_COMMAND}`
          : `Could not check latest version (current v${currentVersion}). Run manually: ${UPGRADE_COMMAND}`,
    };
  }

  if (!isNewerSemver(latestVersion, currentVersion)) {
    return {
      status: "up_to_date",
      current_version: currentVersion,
      latest_version: latestVersion,
      source,
      command: UPGRADE_COMMAND,
      locale,
      message:
        locale === "zh"
          ? `agycraft-mcp 已是最新版本（v${currentVersion}）。`
          : `agycraft-mcp is already up to date (v${currentVersion}).`,
    };
  }

  if (options?.dryRun) {
    return {
      status: "dry_run",
      current_version: currentVersion,
      latest_version: latestVersion,
      source,
      command: UPGRADE_COMMAND,
      locale,
      message:
        locale === "zh"
          ? `[dry-run] 发现新版本 v${latestVersion}（当前 v${currentVersion}），将执行：${UPGRADE_COMMAND}`
          : `[dry-run] Update available: v${currentVersion} -> v${latestVersion}. Would run: ${UPGRADE_COMMAND}`,
    };
  }

  const installer =
    options?.runNpmInstall ??
    (() =>
      execFileAsync("npm", ["install", "-g", "agycraft-mcp@latest"], {
        timeout: 60_000,
      }));
  await installer();

  return {
    status: "upgraded",
    current_version: currentVersion,
    latest_version: latestVersion,
    source,
    command: UPGRADE_COMMAND,
    locale,
    message:
      locale === "zh"
        ? `已升级 agycraft-mcp：v${currentVersion} -> v${latestVersion}（重启你的 AI CLI 会话后生效）。`
        : `Upgraded agycraft-mcp: v${currentVersion} -> v${latestVersion} (restart your AI CLI session to take effect).`,
  };
}
