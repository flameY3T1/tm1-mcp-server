import { describe, it, expect } from "vitest";
import { renameStructuredRefs } from "../../src/lib/xlsx-table-refs.js";

const R = [{ table: "Sales", before: "Region", after: "Area" }];
const ren = (f: string, home?: string) => renameStructuredRefs(f, R, home);

describe("renameStructuredRefs", () => {
  it.each([
    ["SUM(Sales[Region])", "SUM(Sales[Area])"],
    ["sales[region]", "sales[Area]"],
    ["Sales[@Region]", "Sales[@Area]"],
    ["Sales[[#This Row],[Region]]", "Sales[[#This Row],[Area]]"],
    [
      "Sales[[#Headers],[Region]:[Amount]]",
      "Sales[[#Headers],[Area]:[Amount]]",
    ],
    ["Sales[@[Region]]", "Sales[@[Area]]"],
    ["Sheet1!Sales[Region]&Sales[Amount]", "Sheet1!Sales[Area]&Sales[Amount]"],
  ])("rewrites %s", (f, want) => expect(ren(f)).toBe(want));

  it.each([
    ['INDIRECT("Sales[Region]")'],
    ["Other[Region]"],
    ["[Region]"],
    ["[1]Sheet1!A1"],
    ['DBRW("srv:Region",A1)'],
  ])("leaves %s alone outside the table", (f) => expect(ren(f)).toBe(f));

  it("reads an unqualified reference as the home table's", () => {
    expect(ren("[@Region]*2", "Sales")).toBe("[@Area]*2");
    expect(ren("[@Region]*2", "Other")).toBe("[@Region]*2");
  });

  it("handles names Excel escapes with an apostrophe", () => {
    const r = [{ table: "T", before: "Q[1]", after: "Rate #2" }];
    expect(renameStructuredRefs("SUM(T[Q'[1']])", r)).toBe("SUM(T[Rate '#2])");
    expect(renameStructuredRefs("T[[#Data],[Q'[1']]]&\"]\"", r)).toBe(
      'T[[#Data],[Rate \'#2]]&"]"',
    );
  });
});
