import { describe, expect, it } from "vitest";
import { pageHref, pageLinks, pageOf } from "@/lib/paging";

describe("paging", () => {
  it("keeps the page asked for inside the pages that exist", () => {
    expect(pageOf(3129, undefined, 100)).toEqual({ page: 1, pages: 32, from: 1, to: 100, total: 3129 });
    expect(pageOf(3129, "32", 100)).toMatchObject({ page: 32, from: 3101, to: 3129 });
    expect(pageOf(3129, "99", 100).page).toBe(32);
    expect(pageOf(3129, "0", 100).page).toBe(1);
    expect(pageOf(3129, "abc", 100).page).toBe(1);
    expect(pageOf(0, "3", 100)).toEqual({ page: 1, pages: 1, from: 0, to: 0, total: 0 });
  });
  it("links the first, last and nearby pages with gaps between", () => {
    expect(pageLinks(1, 1)).toEqual([1]);
    expect(pageLinks(1, 32)).toEqual([1, 2, 3, null, 32]);
    expect(pageLinks(10, 32)).toEqual([1, null, 8, 9, 10, 11, 12, null, 32]);
    expect(pageLinks(4, 6)).toEqual([1, 2, 3, 4, 5, 6]);
  });
  it("keeps the filters in each link", () => {
    expect(pageHref("/calls", { desk: "data.inflation", show: "" }, 3)).toBe("/calls?desk=data.inflation&page=3");
    expect(pageHref("/calls", { desk: "", show: "" }, 1)).toBe("/calls");
  });
});
