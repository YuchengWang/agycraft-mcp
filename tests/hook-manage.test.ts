import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isAgycraftHookCheckCommand,
  isAgycraftHookRecordCommand,
  resolveHookCommand,
  resolveTargetSettingsPaths,
  runHookDisable,
  runHookEnable,
  runHookStatus,
} from "../src/cli/hook-manage.js";
import { main as cliMain } from "../src/index.js";

describe("hook manage CLI (enable / disable / status)", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "agycraft-hook-manage-"));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it("matches agycraft-mcp hook-check and local dist/index.js hook-check commands accurately", () => {
    expect(isAgycraftHookCheckCommand("npx -y agycraft-mcp hook-check --lang zh")).toBe(true);
    expect(isAgycraftHookCheckCommand("agycraft-mcp hook-check")).toBe(true);
    expect(
      isAgycraftHookCheckCommand(
        "node /home/user/agycraft-mcp/dist/index.js hook-check --lang zh",
      ),
    ).toBe(true);

    expect(isAgycraftHookCheckCommand("npx -y agycraft-mcp record")).toBe(false);
    expect(isAgycraftHookCheckCommand("node /other/script.js hook-check")).toBe(false);
    expect(isAgycraftHookCheckCommand("")).toBe(false);
  });

  it("resolves target settings paths for agy, gemini, both, and custom --settings", () => {
    expect(resolveTargetSettingsPaths({ target: "agy", homeDir: tempDir })).toEqual([
      { target: "agy", path: join(tempDir, ".gemini", "antigravity-cli", "settings.json") },
    ]);
    expect(resolveTargetSettingsPaths({ target: "gemini", homeDir: tempDir })).toEqual([
      { target: "gemini", path: join(tempDir, ".gemini", "settings.json") },
    ]);
    expect(resolveTargetSettingsPaths({ target: "both", homeDir: tempDir })).toHaveLength(2);
    expect(
      resolveTargetSettingsPaths({
        target: "both",
        settingsPath: join(tempDir, "custom.json"),
        homeDir: tempDir,
      }),
    ).toEqual([{ target: "custom", path: join(tempDir, "custom.json") }]);
  });

  it("resolves hook command from --command, --local, argv1, or npx fallback", () => {
    expect(resolveHookCommand({ command: "custom-cmd hook-check", lang: "zh" })).toBe(
      "custom-cmd hook-check",
    );
    expect(
      resolveHookCommand({
        argv1: "/usr/local/bin/agycraft-mcp",
        lang: "zh",
      }),
    ).toBe("agycraft-mcp hook-check --lang zh");
    expect(
      resolveHookCommand({
        argv1: "/tmp/vitest-runner.js",
        lang: "en",
      }),
    ).toBe("npx -y agycraft-mcp hook-check --lang en");
    expect(() => resolveHookCommand({ command: "   " })).toThrow();
  });

  it("enable creates parent directories, preserves existing config, and is idempotent across npx/dist forms", async () => {
    const settingsPath = join(tempDir, "nested", "settings.json");

    // Dry-run does not create file
    const dryRes = await runHookEnable({
      settingsPath,
      command: "npx -y agycraft-mcp hook-check --lang zh",
      dryRun: true,
    });
    expect(dryRes.ok).toBe(true);
    expect(dryRes.dry_run).toBe(true);
    expect(dryRes.targets[0]?.status).toBe("enabled");
    await expect(access(settingsPath)).rejects.toThrow();

    // Real enable writes formatted 2-space JSON
    const enableRes = await runHookEnable({
      settingsPath,
      command: "npx -y agycraft-mcp hook-check --lang zh",
    });
    expect(enableRes.ok).toBe(true);
    expect(enableRes.targets[0]?.status).toBe("enabled");
    const raw1 = await readFile(settingsPath, "utf8");
    expect(raw1.endsWith("\n")).toBe(true);
    expect(JSON.parse(raw1)).toEqual({
      hooks: {
        Stop: [
          {
            hooks: [
              {
                type: "command",
                command: "npx -y agycraft-mcp hook-check --lang zh",
              },
            ],
          },
        ],
      },
    });

    // Idempotent second call -> unchanged
    const secondRes = await runHookEnable({
      settingsPath,
      command: "npx -y agycraft-mcp hook-check --lang zh",
    });
    expect(secondRes.targets[0]?.status).toBe("unchanged");

    // Updating from dist/index.js form updates in-place without duplicating
    await writeFile(
      settingsPath,
      JSON.stringify(
        {
          theme: "dark",
          toolPermission: "proceed-in-sandbox",
          hooks: {
            PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "echo pre" }] }],
            Stop: [
              { hooks: [{ type: "command", command: "echo user-stop" }] },
              {
                matcher: ".*",
                hooks: [
                  {
                    type: "command",
                    command: "node /opt/agycraft-mcp/dist/index.js hook-check --lang zh",
                  },
                ],
              },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const updateRes = await runHookEnable({
      settingsPath,
      command: "npx -y agycraft-mcp hook-check --lang en",
    });
    expect(updateRes.ok).toBe(true);
    expect(updateRes.targets[0]?.status).toBe("updated");

    const updated = JSON.parse(await readFile(settingsPath, "utf8")) as {
      theme: string;
      toolPermission: string;
      hooks: {
        PreToolUse: unknown[];
        Stop: Array<{ matcher?: string; hooks: Array<{ command: string }> }>;
      };
    };
    expect(updated.theme).toBe("dark");
    expect(updated.toolPermission).toBe("proceed-in-sandbox");
    expect(updated.hooks.PreToolUse).toHaveLength(1);
    expect(updated.hooks.Stop).toHaveLength(2);
    expect(updated.hooks.Stop[0]?.hooks[0]?.command).toBe("echo user-stop");
    expect(updated.hooks.Stop[1]?.matcher).toBe(".*");
    expect(updated.hooks.Stop[1]?.hooks[0]?.command).toBe(
      "npx -y agycraft-mcp hook-check --lang en",
    );
  });

  it("disable removes only agycraft hook-check entries, cleans empty shells, and exits safely when absent", async () => {
    const missingPath = join(tempDir, "missing.json");
    const missingRes = await runHookDisable({ settingsPath: missingPath });
    expect(missingRes.ok).toBe(true);
    expect(missingRes.targets[0]?.status).toBe("not_found");

    // Case 1: Only agycraft hook -> cleans hooks.Stop and hooks, preserves top-level fields
    const onlyAgyPath = join(tempDir, "only-agy.json");
    await writeFile(
      onlyAgyPath,
      JSON.stringify(
        {
          mcpServers: { demo: { command: "echo" } },
          hooks: {
            Stop: [
              {
                hooks: [
                  {
                    type: "command",
                    command: "node /workspace/dist/index.js hook-check --lang zh",
                  },
                ],
              },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const dryDisable = await runHookDisable({ settingsPath: onlyAgyPath, dryRun: true });
    expect(dryDisable.ok).toBe(true);
    expect(dryDisable.targets[0]?.status).toBe("disabled");
    expect(JSON.parse(await readFile(onlyAgyPath, "utf8")).hooks).toBeDefined();

    const realDisable = await runHookDisable({ settingsPath: onlyAgyPath });
    expect(realDisable.ok).toBe(true);
    expect(realDisable.targets[0]?.status).toBe("disabled");
    expect(JSON.parse(await readFile(onlyAgyPath, "utf8"))).toEqual({
      mcpServers: { demo: { command: "echo" } },
    });

    // Idempotent second disable
    const secondDisable = await runHookDisable({ settingsPath: onlyAgyPath });
    expect(secondDisable.ok).toBe(true);
    expect(secondDisable.targets[0]?.status).toBe("already_disabled");

    // Case 2: Mixed hooks in same group and other Stop/PreToolUse entries preserved
    const mixedPath = join(tempDir, "mixed.json");
    await writeFile(
      mixedPath,
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [{ hooks: [{ type: "command", command: "echo pre" }] }],
            Stop: [
              {
                matcher: ".*",
                hooks: [
                  { type: "command", command: "echo keep-me" },
                  { type: "command", command: "npx -y agycraft-mcp hook-check" },
                ],
              },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const mixedDisable = await runHookDisable({ settingsPath: mixedPath });
    expect(mixedDisable.ok).toBe(true);
    expect(JSON.parse(await readFile(mixedPath, "utf8"))).toEqual({
      hooks: {
        PreToolUse: [{ hooks: [{ type: "command", command: "echo pre" }] }],
        Stop: [
          {
            matcher: ".*",
            hooks: [{ type: "command", command: "echo keep-me" }],
          },
        ],
      },
    });
  });

  it("status reports active, inactive, not_found, and refuses to overwrite invalid JSON", async () => {
    const agySettings = join(tempDir, ".gemini", "antigravity-cli", "settings.json");
    await mkdir(join(tempDir, ".gemini", "antigravity-cli"), { recursive: true });
    await writeFile(
      agySettings,
      JSON.stringify({
        hooks: {
          Stop: [
            {
              hooks: [
                {
                  type: "command",
                  command: "node /repo/dist/index.js hook-check --lang zh",
                },
              ],
            },
          ],
        },
      }),
      "utf8",
    );

    const statusBoth = await runHookStatus({ target: "both", homeDir: tempDir });
    expect(statusBoth.ok).toBe(true);
    expect(statusBoth.targets[0]).toMatchObject({
      target: "agy",
      exists: true,
      enabled: true,
      status: "active",
    });
    expect(statusBoth.targets[1]).toMatchObject({
      target: "gemini",
      exists: false,
      enabled: false,
      status: "not_found",
    });

    const badJsonPath = join(tempDir, "bad.json");
    await writeFile(badJsonPath, "{ invalid json", "utf8");
    const badRes = await runHookEnable({ settingsPath: badJsonPath });
    expect(badRes.ok).toBe(false);
    expect(badRes.targets[0]?.status).toBe("error");
    expect(await readFile(badJsonPath, "utf8")).toBe("{ invalid json");
  });

  it("supports end-to-end CLI invocation via main(['hook', ...]) and rejects invalid flags", async () => {
    const settingsPath = join(tempDir, "cli-settings.json");
    const logs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const prevExit = process.exitCode;
    console.log = (msg?: unknown) => {
      logs.push(String(msg ?? ""));
    };
    console.error = () => {};

    try {
      await cliMain([
        "hook",
        "enable",
        "--settings",
        settingsPath,
        "--command",
        "npx -y agycraft-mcp hook-check --lang zh",
        "--json",
      ]);
      expect(process.exitCode).toBe(0);
      const enableOut = JSON.parse(logs.at(-1) ?? "{}") as { ok: boolean; targets: Array<{ status: string }> };
      expect(enableOut.ok).toBe(true);
      expect(enableOut.targets[0]?.status).toBe("enabled");

      await cliMain(["hook", "status", "--settings", settingsPath, "--json"]);
      expect(process.exitCode).toBe(0);
      const statusOut = JSON.parse(logs.at(-1) ?? "{}") as { targets: Array<{ enabled: boolean }> };
      expect(statusOut.targets[0]?.enabled).toBe(true);

      await cliMain(["hook", "disable", "--settings", settingsPath, "--json"]);
      expect(process.exitCode).toBe(0);
      const disableOut = JSON.parse(logs.at(-1) ?? "{}") as { targets: Array<{ status: string }> };
      expect(disableOut.targets[0]?.status).toBe("disabled");

      await cliMain(["hook", "enable", "--target", "invalid-target"]);
      expect(process.exitCode).toBe(1);

      await cliMain(["hook", "unknown-subcmd"]);
      expect(process.exitCode).toBe(1);
    } finally {
      console.log = origLog;
      console.error = origErr;
      process.exitCode = prevExit;
    }
  });

  it("supports kind='record' for PostInvocation hooks.json while preserving statusLine and other hooks", async () => {
    expect(isAgycraftHookRecordCommand("npx -y agycraft-mcp record")).toBe(true);
    expect(isAgycraftHookRecordCommand("agycraft-mcp record")).toBe(true);
    expect(
      isAgycraftHookRecordCommand("node /home/user/agycraft-mcp/dist/index.js record"),
    ).toBe(true);
    expect(isAgycraftHookRecordCommand("npx -y agycraft-mcp hook-check --lang zh")).toBe(false);
    expect(isAgycraftHookRecordCommand("node /other/script.js record")).toBe(false);

    expect(resolveTargetSettingsPaths({ kind: "record", homeDir: tempDir })).toEqual([
      { target: "agy", path: join(tempDir, ".gemini", "config", "hooks.json") },
    ]);
    expect(
      resolveHookCommand({
        kind: "record",
        argv1: "/usr/local/bin/agycraft-mcp",
        lang: "zh",
      }),
    ).toBe("agycraft-mcp record");

    const hooksJsonPath = join(tempDir, ".gemini", "config", "hooks.json");

    // Dry-run does not create file
    const dryEnable = await runHookEnable({
      kind: "record",
      homeDir: tempDir,
      command: "npx -y agycraft-mcp record",
      dryRun: true,
    });
    expect(dryEnable.ok).toBe(true);
    expect(dryEnable.kind).toBe("record");
    expect(dryEnable.targets[0]?.status).toBe("enabled");
    await expect(access(hooksJsonPath)).rejects.toThrow();

    // Seed hooks.json with statusLine and third-party PostInvocation + PreToolUse hooks
    await mkdir(join(tempDir, ".gemini", "config"), { recursive: true });
    await writeFile(
      hooksJsonPath,
      JSON.stringify(
        {
          statusLine: { type: "command", command: "echo status-line" },
          hooks: {
            PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "echo pre" }] }],
            PostInvocation: [
              {
                matcher: ".*",
                hooks: [{ type: "command", command: "echo third-party-post", timeout: 1000 }],
              },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const enableRes = await runHookEnable({
      kind: "record",
      homeDir: tempDir,
      command: "npx -y agycraft-mcp record",
    });
    expect(enableRes.ok).toBe(true);
    expect(enableRes.targets[0]?.status).toBe("enabled");

    const afterEnable = JSON.parse(await readFile(hooksJsonPath, "utf8")) as {
      statusLine: { command: string };
      hooks: {
        PreToolUse: unknown[];
        PostInvocation: Array<{
          matcher?: string;
          hooks: Array<{ type: string; command: string; timeout?: number }>;
        }>;
      };
    };
    expect(afterEnable.statusLine).toEqual({ type: "command", command: "echo status-line" });
    expect(afterEnable.hooks.PreToolUse).toHaveLength(1);
    expect(afterEnable.hooks.PostInvocation).toHaveLength(2);
    expect(afterEnable.hooks.PostInvocation[1]).toEqual({
      matcher: ".*",
      hooks: [{ type: "command", command: "npx -y agycraft-mcp record", timeout: 3000 }],
    });

    // Idempotent second enable -> unchanged
    const secondEnable = await runHookEnable({
      kind: "record",
      homeDir: tempDir,
      command: "npx -y agycraft-mcp record",
    });
    expect(secondEnable.targets[0]?.status).toBe("unchanged");

    // Updating to local dist/index.js form updates in-place without duplicating
    const updateRes = await runHookEnable({
      kind: "record",
      homeDir: tempDir,
      command: "node /opt/agycraft-mcp/dist/index.js record",
    });
    expect(updateRes.targets[0]?.status).toBe("updated");

    const statusRes = await runHookStatus({ kind: "record", homeDir: tempDir });
    expect(statusRes.ok).toBe(true);
    expect(statusRes.kind).toBe("record");
    expect(statusRes.targets[0]?.enabled).toBe(true);
    expect(statusRes.targets[0]?.status).toBe("active");
    expect(statusRes.targets[0]?.commands).toEqual([
      "node /opt/agycraft-mcp/dist/index.js record",
    ]);

    // Disable removes only agycraft record entry, preserves statusLine and third-party hooks
    const disableRes = await runHookDisable({ kind: "record", homeDir: tempDir });
    expect(disableRes.ok).toBe(true);
    expect(disableRes.targets[0]?.status).toBe("disabled");
    expect(JSON.parse(await readFile(hooksJsonPath, "utf8"))).toEqual({
      statusLine: { type: "command", command: "echo status-line" },
      hooks: {
        PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: "echo pre" }] }],
        PostInvocation: [
          {
            matcher: ".*",
            hooks: [{ type: "command", command: "echo third-party-post", timeout: 1000 }],
          },
        ],
      },
    });

    // Idempotent second disable -> already_disabled
    const secondDisable = await runHookDisable({ kind: "record", homeDir: tempDir });
    expect(secondDisable.targets[0]?.status).toBe("already_disabled");

    // Empty shell cleanup when PostInvocation only has agycraft record
    const customHooksPath = join(tempDir, "only-record-hooks.json");
    await writeFile(
      customHooksPath,
      JSON.stringify({
        statusLine: { type: "command", command: "echo keep-status" },
      }),
      "utf8",
    );
    await runHookEnable({
      kind: "record",
      settingsPath: customHooksPath,
      command: "npx -y agycraft-mcp record",
    });
    const cleanDisable = await runHookDisable({
      kind: "record",
      settingsPath: customHooksPath,
    });
    expect(cleanDisable.targets[0]?.status).toBe("disabled");
    expect(JSON.parse(await readFile(customHooksPath, "utf8"))).toEqual({
      statusLine: { type: "command", command: "echo keep-status" },
    });
  });
});
