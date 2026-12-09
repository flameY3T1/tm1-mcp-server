import { describe, it, expect, vi } from "vitest";
import { z, type ZodRawShape } from "zod";
import { replaceInXlsx } from "../../src/lib/xlsx-edit.js";
import { entryBytes, listZip, readXlsx } from "../../src/lib/xlsx-scan.js";
import { registerReplaceInWorkbook } from "../../src/tools/fileops/replace-in-workbook.js";
import type { TM1Client } from "../../src/tm1-client.js";
import { zip } from "../helpers/xlsx.js";

const VBA = "binary-ish \u0001\u0002 macro project";
const BOOK = zip({
  "xl/vbaProject.bin": VBA,
  "xl/workbook.xml": `<workbook><sheets><sheet name="Main" sheetId="1" r:id="rId1"/></sheets><calcPr calcId="191029"/></workbook>`,
  "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
  "xl/sharedStrings.xml": `<sst><si><t>Brindle</t></si><si><r><t>Brin</t></r><r><t>dle</t></r></si><si><t>keep</t></si></sst>`,
  "xl/styles.xml": `<styleSheet/>`,
  "xl/worksheets/sheet1.xml": `<worksheet><cols><col min="1"/></cols><sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c><c r="D1" t="s"><v>2</v></c></row>
    <row r="2"><c r="A2"><f>_xll.DBRW("Velt:zzPrefs",_xll.TM1USER("Velt"),"Pick")&amp;$B$1</f><v>x</v></c>
      <c r="B2"><f t="shared" ref="B2:B3" si="0">_xll.TM1USER("Velt")</f><v>u</v></c></row>
    <row r="3"><c r="B3"><f t="shared" si="0"/><v>u</v></c><c r="C3"><v>1000</v></c><c r="D3"><v>10000</v></c>
      <c r="E3" t="inlineStr"><is><t>Brindle old</t></is></c></row>
  </sheetData></worksheet>`,
});

const UNTOUCHED = [
  "xl/vbaProject.bin",
  "xl/styles.xml",
  "xl/_rels/workbook.xml.rels",
];
const raw = (buf: Buffer, name: string) => {
  const e = listZip(buf).entries.find((x) => x.name === name)!;
  return buf.subarray(e.local, e.dataStart + e.compSize);
};

describe("replaceInXlsx", () => {
  it("edits formulas, shared, inline and numeric values and nothing else", () => {
    const { bytes, changes } = replaceInXlsx(BOOK, (t) =>
      t.replace(/Brindle/g, () => "Quillon").replace(/\$B\$1/g, () => "$C$1"),
    );
    // "$C$1" must stay literal — a replacement string would read "$C" oddly
    // and "$&"-style tokens would expand.
    expect(changes.map((c) => `${c.cell}:${c.kind}:${c.after}`)).toEqual([
      "A1:value:Quillon",
      "B1:value:Quillon",
      "C1:value:Quillon",
      'A2:formula:_xll.DBRW("Velt:zzPrefs",_xll.TM1USER("Velt"),"Pick")&$C$1',
      "E3:value:Quillon old",
    ]);
    expect(changes.find((c) => c.cell === "C1")?.note).toMatch(/rich-text/);
    const wb = readXlsx(bytes);
    const v = (r: string) => wb.cells.find((c) => c.ref === r);
    expect(v("A1")?.value).toBe("Quillon");
    expect(v("D1")?.value).toBe("keep");
    expect(v("E3")?.value).toBe("Quillon old");
    expect(v("A2")?.formula).toContain("&$C$1");
    for (const name of UNTOUCHED)
      expect(raw(bytes, name)).toEqual(raw(BOOK, name));
    const wbXml = entryBytes(
      bytes,
      listZip(bytes).entries.find((e) => e.name === "xl/workbook.xml")!,
    )!;
    expect(wbXml.toString()).toContain(
      '<calcPr fullCalcOnLoad="1" calcId="191029"/>',
    );
  });

  it("turns a number replaced by text into an inline string, and keeps numbers numeric", () => {
    const { bytes } = replaceInXlsx(BOOK, (t, kind) =>
      kind === "value" && t === "1000" ? "Q1000" : t,
    );
    const wb = readXlsx(bytes);
    expect(wb.cells.find((c) => c.ref === "C3")?.value).toBe("Q1000");
    expect(wb.cells.find((c) => c.ref === "D3")?.value).toBe("10000");
    const { bytes: n } = replaceInXlsx(BOOK, (t) =>
      t === "1000" ? "2000" : t,
    );
    expect(
      entryBytes(
        n,
        listZip(n).entries.find((e) => e.name === "xl/worksheets/sheet1.xml")!,
      )!.toString(),
    ).toContain('<c r="C3"><v>2000</v></c>');
  });

  it("returns the input untouched when nothing matches", () => {
    const { bytes, changes } = replaceInXlsx(BOOK, (t) => t);
    expect(changes).toEqual([]);
    expect(bytes).toBe(BOOK);
  });
});

type Handler = (
  a: Record<string, unknown>,
) => Promise<{ content: Array<{ text: string }> }>;

function tool(existing: string[] = []) {
  const store = new Map<string, Buffer>([["Rep/Book.xlsm", BOOK]]);
  for (const n of existing) store.set(n, BOOK);
  const files = {
    getContentBytes: vi.fn(async (n: string) => {
      const b = store.get(n);
      if (!b) throw new Error(`missing ${n}`);
      return b;
    }),
    exists: vi.fn(async (n: string) => store.has(n)),
    upload: vi.fn(async (n: string, b: Uint8Array) => {
      store.set(n, Buffer.from(b));
      return { created: true, root: "Applications" };
    }),
  };
  let h: Handler | undefined;
  let p: z.ZodObject<ZodRawShape> | undefined;
  registerReplaceInWorkbook(
    {
      tool: (_n: string, _d: string, s: ZodRawShape, fn: Handler) => {
        p = z.object(s);
        h = fn;
      },
    } as unknown as Parameters<typeof registerReplaceInWorkbook>[0],
    { files } as unknown as TM1Client,
  );
  const call = async (a: Record<string, unknown>) =>
    JSON.parse(
      (
        await h!(
          p!.parse({
            fileName: "Rep/Book.xlsm",
            container: "applications",
            ...a,
          }),
        )
      ).content[0].text,
    );
  return { call, files, store };
}

describe("tm1_replace_in_workbook", () => {
  const swap = {
    replacements: [
      { find: 'TM1USER("Velt")', replace: "TM1USER(TM1PRIMARYDBNAME())" },
    ],
    scope: "formulas",
  };

  it("dry-runs by default and adds the _xll. prefix on both sides", async () => {
    const { call, files } = tool();
    const out = await call(swap);
    expect(out).toMatchObject({ dryRun: true, written: false, changeCount: 2 });
    expect(out.changes[0].after).toBe(
      '_xll.DBRW("Velt:zzPrefs",_xll.TM1USER(_xll.TM1PRIMARYDBNAME()),"Pick")&$B$1',
    );
    expect(files.upload).not.toHaveBeenCalled();
  });

  it("refuses to write without the target name as confirm", async () => {
    const { call, files } = tool();
    await expect(call({ ...swap, dryRun: false })).rejects.toThrow();
    expect(files.getContentBytes).not.toHaveBeenCalled();
  });

  it("saveAs writes a new file and refuses an existing one", async () => {
    const { call, store } = tool(["Rep/Taken.xlsm"]);
    const out = await call({
      ...swap,
      dryRun: false,
      saveAs: "Rep/New.xlsm",
      confirm: "Rep/New.xlsm",
    });
    expect(out).toMatchObject({ written: true, verified: true, backup: null });
    expect(store.get("Rep/Book.xlsm")).toBe(BOOK);
    expect(
      readXlsx(store.get("Rep/New.xlsm")!).cells.find((c) => c.ref === "B2")
        ?.formula,
    ).toBe("_xll.TM1USER(_xll.TM1PRIMARYDBNAME())");
    await expect(
      call({
        ...swap,
        dryRun: false,
        saveAs: "Rep/Taken.xlsm",
        confirm: "Rep/Taken.xlsm",
      }),
    ).rejects.toThrow(/already exists/);
  });

  it("replaces the original after uploading a backup of it", async () => {
    const { call, store } = tool();
    const out = await call({
      ...swap,
      dryRun: false,
      confirm: "Rep/Book.xlsm",
    });
    expect(out.backup).toMatch(/^Rep\/Book\.backup-\d{8}T\d{6}\.xlsm$/);
    expect(store.get(out.backup)).toEqual(BOOK);
    expect(store.get("Rep/Book.xlsm")).not.toEqual(BOOK);
  });

  it("wholeCell keeps 1000 from hitting 10000", async () => {
    const { call } = tool();
    const out = await call({
      replacements: [{ find: "1000", replace: "1100" }],
      scope: "values",
      wholeCell: true,
    });
    expect(out.changes.map((c: { cell: string }) => c.cell)).toEqual(["C3"]);
  });

  it("applies several pairs in order, in one write, one change per cell", async () => {
    const { call, files } = tool();
    const out = await call({
      replacements: [
        ...swap.replacements,
        { find: '"Velt:', replace: 'TM1PRIMARYDBNAME()&":' },
      ],
      scope: "formulas",
      dryRun: false,
      saveAs: "Rep/Both.xlsm",
      confirm: "Rep/Both.xlsm",
    });
    expect(out.changeCount).toBe(2);
    expect(out.changes[0]).toMatchObject({
      cell: "A2",
      before: '_xll.DBRW("Velt:zzPrefs",_xll.TM1USER("Velt"),"Pick")&$B$1',
      after:
        '_xll.DBRW(_xll.TM1PRIMARYDBNAME()&":zzPrefs",_xll.TM1USER(_xll.TM1PRIMARYDBNAME()),"Pick")&$B$1',
    });
    expect(files.upload).toHaveBeenCalledTimes(1);
  });
});
