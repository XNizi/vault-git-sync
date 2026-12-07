import { describe, expect, it } from "vitest";
import { SyncPolicy } from "../src/core/scheduler";

describe("SyncPolicy", () => {
  it("spaces commits, keeps an hourly budget and pauses after rate limits", () => {
    let t = 1_000_000;
    const p = new SyncPolicy({ pollMs: 10_000, editDebounceMs: 4_000, minCommitGapMs: 30_000, hourlyWriteBudget: 20 }, () => t);
    expect(p.mayPush()).toBe(true);
    p.recordSync(3, true, false);
    expect(p.mayPush()).toBe(false);
    expect(p.mayPush(true)).toBe(true); // leaving the app always flushes
    t += 30_000;
    expect(p.mayPush()).toBe(true);
    p.recordSync(15, true, false);
    t += 60_000;
    expect(p.writesLeft()).toBe(2);
    expect(p.mayPush(true)).toBe(false); // budget nearly gone
    t += 3_600_000;
    expect(p.writesLeft()).toBe(20);
    p.recordRateLimit(5);
    expect(p.canSync()).toBe(false);
    t += 60_000;
    expect(p.canSync()).toBe(true);
  });
});
