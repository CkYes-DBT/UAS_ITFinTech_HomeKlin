import { describe, expect, it } from "vitest";
import { openDay, parseScheduleDay, scheduleDayTotals, type ScheduleDay } from "@/components/agency/schedule-time";

// QA run 2026-11-29 (AGN_132): the schedule's week folds by day, so it is not one very long list.

const slot = (booked: number, capacity: number) => ({ booked, capacity }) as ScheduleDay["areas"][number]["slots"][number];
const day: ScheduleDay = {
  date: "2026-12-01",
  areas: [
    { areaId: "a", slots: [slot(1, 2), slot(0, 1)] },
    { areaId: "b", slots: [slot(2, 2)] },
  ],
};

describe("scheduleDayTotals", () => {
  it("counts a day's windows, booked places and places across its areas", () => {
    expect(scheduleDayTotals(day)).toEqual({ windows: 3, booked: 3, capacity: 5 });
  });
});

describe("parseScheduleDay", () => {
  it("reads ?day= as a date, and nothing else", () => {
    expect(parseScheduleDay("2026-12-01")).toBe("2026-12-01");
    expect(parseScheduleDay(["2026-12-02", "x"])).toBe("2026-12-02");
    for (const value of [undefined, "", "besok", "2026-1-1"]) expect(parseScheduleDay(value)).toBeNull();
  });
});

describe("openDay", () => {
  it("opens the first day listed and the day the address names", () => {
    expect(openDay("2026-12-01", 0, null)).toBe(true);
    expect(openDay("2026-12-03", 2, null)).toBe(false);
    expect(openDay("2026-12-03", 2, "2026-12-03")).toBe(true);
  });
});
