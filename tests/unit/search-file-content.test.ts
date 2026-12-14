import { describe, it, expect, vi } from "vitest";
import { z, type ZodRawShape } from "zod";
import { registerSearchFileContent } from "../../src/tools/fileops/search-file-content.js";
import type { TM1Client } from "../../src/tm1-client.js";
import { zip } from "../helpers/xlsx.js";

const book = (cells: string) =>
  zip({
    "xl/workbook.xml": `<workbook><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1">${cells}</row></sheetData></worksheet>`,
  });

const A = book(
  `<c r="A1" t="inlineStr"><is><t>Ostrel</t></is></c><c r="B1"><f>_xll.DBRW("Cb",A1)</f><v>3</v></c>`,
);
const B = book(`<c r="A1" t="inlineStr"><is><t>Ostrel</t></is></c>`);

function run(args: Record<string, unknown>, extra = 0, a = A) {
  const reads = { a: vi.fn(async () => a), b: vi.fn(async () => B) };
  const files = {
    getContentBytes: vi.fn(async (path: string) => {
      const doc = (await files.listDocuments.getMockImplementation()!()).find(
        (d: { path: string }) => `/${d.path}` === path || d.path === path,
      );
      if (!doc) throw new Error("missing");
      return doc.read();
    }),
    listDocuments: vi.fn(async () => [
      // A backup of tm1_replace_in_workbook is never read: it sorts first.
      {
        path: "F/a.backup-20261209T183000.xlsx",
        read: vi.fn(async () => {
          throw new Error("backup was read");
        }),
      },
      { path: "F/a.xlsx", read: reads.a },
      { path: "F/notes.txt", read: vi.fn() },
      { path: "F/old.xls", read: vi.fn() },
      { path: "F/bin.XLSB", read: vi.fn() },
      { path: "F/b.xlsm", read: reads.b },
      ...Array.from({ length: extra }, (_, i) => ({
        path: `F/more${i}.xlsx`,
        read: reads.b,
      })),
    ]),
  };
  let h:
    ((a: unknown) => Promise<{ content: Array<{ text: string }> }>) | undefined;
  let p: z.ZodObject<ZodRawShape> | undefined;
  registerSearchFileContent(
    {
      tool: (_n: string, _d: string, s: ZodRawShape, fn: typeof h) => {
        p = z.object(s);
        h = fn;
      },
    } as unknown as Parameters<typeof registerSearchFileContent>[0],
    { files } as unknown as TM1Client,
  );
  return {
    reads,
    files,
    out: h!(p!.parse({ pattern: "ostrel", ...args })).then((r) =>
      JSON.parse(r.content[0].text),
    ),
  };
}

describe("tm1_search_file_content", () => {
  it("finds values and formulas via their refs, without the _xll. prefix", async () => {
    const { out } = run({});
    const res = await out;
    expect(res).toMatchObject({ filesScanned: 2, truncated: false });
    expect(res.skipped.map((s: { file: string }) => s.file)).toEqual([
      "F/old.xls",
      "F/bin.XLSB",
    ]);
    expect(
      res.hits.map(
        (h: { file: string; cell: string }) => `${h.file}!${h.cell}`,
      ),
    ).toEqual(["F/a.xlsx!A1", "F/a.xlsx!B1", "F/b.xlsm!A1"]);
    expect(res.hits[1]).toMatchObject({
      formula: 'DBRW("Cb",A1)',
      refs: { A1: "Ostrel" },
    });
  });

  it("reads one workbook directly when path names it, also a backup", async () => {
    const { out, reads, files } = run({ path: "/F/b.xlsm" });
    const res = await out;
    expect(res).toMatchObject({ filesScanned: 1, skipped: [] });
    expect(res.hits.map((h: { file: string }) => h.file)).toEqual(["F/b.xlsm"]);
    expect(reads.a).not.toHaveBeenCalled();
    expect(files.listDocuments).not.toHaveBeenCalled();
    const backup = await run({ path: "F/a.backup-20261209T183000.xlsx" }).out;
    expect(backup.skipped).toEqual([
      { file: "F/a.backup-20261209T183000.xlsx", reason: "backup was read" },
    ]);
    const none = await run({ path: "F/none.xlsx" }).out;
    expect(none).toMatchObject({ filesScanned: 0, hits: [] });
    expect(none.skipped).toEqual([{ file: "F/none.xlsx", reason: "missing" }]);
  });

  it("counts the hits per workbook with groupBy, past maxMatches", async () => {
    const res = await run({ groupBy: "file", maxMatches: 1 }).out;
    expect(res).toMatchObject({ filesScanned: 2, truncated: false, hits: [] });
    expect(res.groups).toEqual([
      { file: "F/a.xlsx", matchCount: 2 },
      { file: "F/b.xlsm", matchCount: 1 },
    ]);
  });

  it("stops reading workbooks once maxMatches is reached", async () => {
    // 8 workbooks, 4 workers: the first four start before any hit is known,
    // the other four are skipped once the first one has matched.
    const { out, reads } = run({ maxMatches: 1 }, 6);
    const res = await out;
    expect(res.truncated).toBe(true);
    expect(res.hits).toHaveLength(1);
    expect(reads.a.mock.calls.length + reads.b.mock.calls.length).toBe(4);
  });

  it("caps the hits of one large workbook at maxMatches", async () => {
    const big = book(
      Array.from(
        { length: 200_000 },
        (_, i) => `<c r="A${i + 1}" t="inlineStr"><is><t>Ostrel</t></is></c>`,
      ).join(""),
    );
    const res = await run({ maxMatches: 1 }, 0, big).out;
    expect(res.truncated).toBe(true);
    expect(res.hits).toHaveLength(1);
  });

  it("formulaText matches the formula text only, not the values it refers to", async () => {
    expect((await run({ scope: "formulaText" }).out).hits).toEqual([]);
    const res = await run({ scope: "formulaText", pattern: "dbrw" }).out;
    expect(res.hits.map((h: { cell: string }) => h.cell)).toEqual(["B1"]);
  });

  it("lists a defined name that matches by name or definition", async () => {
    const named = zip({
      "xl/workbook.xml": `<workbook><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="_Srv_Name">S!$A$1</definedName><definedName name="Loc" localSheetId="0">"ostrel"</definedName></definedNames></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData/></worksheet>`,
    });
    const res = await run(
      { pattern: "_srv_name|ostrel", regex: true },
      0,
      named,
    ).out;
    expect(res.hits.slice(0, 2)).toMatchObject([
      {
        sheet: "(workbook)",
        cell: "_Srv_Name",
        field: "definedName",
        formula: "S!$A$1",
      },
      { sheet: "S", cell: "Loc", field: "definedName", formula: '"ostrel"' },
    ]);
    expect((await run({ scope: "values" }, 0, named).out).hits).toHaveLength(1);
  });
});
