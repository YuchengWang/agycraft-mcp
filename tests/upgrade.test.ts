import { describe, it, expect, vi } from "vitest";
import { runUpgrade } from "../src/cli/upgrade.js";

describe("agycraft-mcp upgrade", () => {
  it("reports up_to_date when npm registry version is not newer", async () => {
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ version: "0.4.3" }), { status: 200 }),
    ) as unknown as typeof fetch;

    const res = await runUpgrade({
      currentVersion: "0.4.3",
      lang: "zh",
      fetchImpl: mockFetch,
    });
    expect(res.status).toBe("up_to_date");
    expect(res.latest_version).toBe("0.4.3");
    expect(res.source).toBe("npm_registry");
    expect(res.message).toContain("已是最新版本");
  });

  it("supports dry_run and executes npm install -g when newer version exists", async () => {
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ version: "0.5.0" }), { status: 200 }),
    ) as unknown as typeof fetch;
    const mockInstall = vi.fn(async () => ({ stdout: "added 1 package", stderr: "" }));

    const dry = await runUpgrade({
      currentVersion: "0.4.3",
      dryRun: true,
      lang: "en",
      fetchImpl: mockFetch,
      runNpmInstall: mockInstall,
    });
    expect(dry.status).toBe("dry_run");
    expect(dry.latest_version).toBe("0.5.0");
    expect(mockInstall).not.toHaveBeenCalled();

    const upgraded = await runUpgrade({
      currentVersion: "0.4.3",
      dryRun: false,
      lang: "zh",
      fetchImpl: mockFetch,
      runNpmInstall: mockInstall,
    });
    expect(upgraded.status).toBe("upgraded");
    expect(mockInstall).toHaveBeenCalledTimes(1);
    expect(upgraded.message).toContain("v0.4.3 -> v0.5.0");
  });
});
