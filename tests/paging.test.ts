import { describe, expect, it } from "vitest";
import { pageQuery, paginate, parsePage, rowsPerPage } from "@/lib/paging";

const rows = Array.from({ length: 45 }, (_, index) => index + 1);

describe("parsePage", () => {
  it("reads a page number from 1", () => {
    expect(parsePage("3")).toBe(3);
    expect(parsePage(["2", "9"])).toBe(2);
  });

  it("is the first page for anything else", () => {
    for (const value of [undefined, "", "0", "-1", "1.5", "dua", "123456"]) expect(parsePage(value)).toBe(1);
  });
});

describe("paginate", () => {
  it("shows a page of rows and counts the pages", () => {
    expect(paginate(rows, 1)).toMatchObject({ page: 1, pages: 3 });
    expect(paginate(rows, 1).rows).toHaveLength(rowsPerPage);
    expect(paginate(rows, 3).rows).toEqual([41, 42, 43, 44, 45]);
  });

  it("answers a page past the end with the last one, and an empty list with one empty page", () => {
    expect(paginate(rows, 99).page).toBe(3);
    expect(paginate([], 4)).toEqual({ rows: [], page: 1, pages: 1 });
  });
});

describe("pageQuery", () => {
  it("leaves the first page's address plain", () => {
    expect(pageQuery(1)).toEqual({});
    expect(pageQuery(2)).toEqual({ page: "2" });
  });
});
