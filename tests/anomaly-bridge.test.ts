import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  evaluateAndWriteAnomaly,
  resolveSharedSessionKey,
} from "../src/utils/anomaly-bridge.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "agycraft-anomaly-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("anomaly-bridge", () => {
  it("writes ttft_spike marker only after consecutive rounds and notifies once per TTL", async () => {
    const stateDir = await makeTempDir();
    const notifyFn = vi.fn();
    const basePayload = { conversationId: "conv-ttft-1", ttft_ms: 35_000 };

    const first = await evaluateAndWriteAnomaly(basePayload, {
      stateDir,
      nowMs: 1_000,
      env: { AGYCRAFT_ANOMALY_NOTIFY: "1" },
      notifyFn,
    });
    expect(first).toBeNull();
    expect(notifyFn).not.toHaveBeenCalled();

    const second = await evaluateAndWriteAnomaly(basePayload, {
      stateDir,
      nowMs: 2_000,
      env: { AGYCRAFT_ANOMALY_NOTIFY: "1" },
      notifyFn,
    });
    expect(second?.kind).toBe("ttft_spike");
    expect(second?.consecutive).toBe(2);
    expect(notifyFn).toHaveBeenCalledTimes(1);

    const key = resolveSharedSessionKey(basePayload);
    const saved = JSON.parse(await readFile(path.join(stateDir, `${key}.anomaly.json`), "utf8"));
    expect(saved.kind).toBe("ttft_spike");

    // Third hit inside TTL does not spam notify-send
    await evaluateAndWriteAnomaly(basePayload, {
      stateDir,
      nowMs: 3_000,
      env: { AGYCRAFT_ANOMALY_NOTIFY: "1" },
      notifyFn,
    });
    expect(notifyFn).toHaveBeenCalledTimes(1);

    // Recovery clears marker
    const recovered = await evaluateAndWriteAnomaly(
      { conversationId: "conv-ttft-1", ttft_ms: 2_000 },
      { stateDir, nowMs: 4_000, env: {} },
    );
    expect(recovered).toBeNull();
    await expect(readFile(path.join(stateDir, `${key}.anomaly.json`), "utf8")).rejects.toThrow();
  });

  it("writes cache_collapse marker when input >= 80K and hit rate < 30% for 2 rounds", async () => {
    const stateDir = await makeTempDir();
    const payload = {
      conversationId: "conv-cache-1",
      input_tokens: 75_000,
      cache_read_tokens: 15_000, // 16.7%
    };

    expect(await evaluateAndWriteAnomaly(payload, { stateDir, nowMs: 1_000, env: {} })).toBeNull();
    const marker = await evaluateAndWriteAnomaly(payload, { stateDir, nowMs: 2_000, env: {} });
    expect(marker?.kind).toBe("cache_collapse");
    expect(marker?.cache_hit_pct).toBeCloseTo(16.7, 1);
  });

  it("writes rate_limit_429 marker immediately on first 429 error", async () => {
    const stateDir = await makeTempDir();
    const marker = await evaluateAndWriteAnomaly(
      { conversationId: "conv-429-1", error_code: "429" },
      { stateDir, nowMs: 1_000, env: {} },
    );
    expect(marker?.kind).toBe("rate_limit_429");
    expect(marker?.consecutive).toBe(1);
  });
});
