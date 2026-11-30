import { describe, expect, it } from "vitest";
import { frozenMs, nextWidth } from "@/components/stream/weak-signal-steps";

describe("the weak signal picture", () => {
  it("is always much coarser than the clip (480 px wide)", () => {
    for (let step = 0; step < 100; step += 1) expect(nextWidth(step)).toBeLessThan(100);
  });

  it("freezes now and then, but moves most of the time", () => {
    const freezes = Array.from({ length: 100 }, (_, step) => frozenMs(step)).filter((ms) => ms > 0);
    expect(freezes.length).toBeGreaterThan(5);
    expect(freezes.length).toBeLessThan(25);
    expect(frozenMs(0)).toBe(0);
  });
});
