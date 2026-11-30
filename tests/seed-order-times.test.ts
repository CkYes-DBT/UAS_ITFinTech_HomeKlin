import { describe, expect, it } from "vitest";
import { bookedAt } from "../scripts/seed.mjs";

// QA run 2026-11-29 (ADM_064): a demo order showed "Dibayar" earlier than "Dipesan".
describe("bookedAt", () => {
  const start = new Date("2026-11-14T07:00:00.000Z");

  it("is before both the payment and the start of the window", () => {
    for (const paid of [new Date("2026-11-14T06:00:00.000Z"), start, new Date("2026-11-14T11:00:00.000Z")]) {
      const booked = Date.parse(bookedAt(start, paid));
      expect(booked).toBeLessThan(paid.getTime());
      expect(booked).toBeLessThan(start.getTime());
    }
  });
});
