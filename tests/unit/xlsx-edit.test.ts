import { describe, it, expect, vi } from "vitest";
import { z, type ZodRawShape } from "zod";
import { replaceInXlsx } from "../../src/lib/xlsx-edit.js";
import { entryBytes, listZip, readXlsx } from "../../src/lib/xlsx-scan.js";
import { registerReplaceInWorkbook } from "../../src/tools/fileops/replace-in-workbook.js";
import type { TM1Client } from "../../src/tm1-client.js";
import { FileService } from "../../src/tm1-client/services/file-service.js";
import { zip } from "../helpers/xlsx.js";

const VBA = "binary-ish \u0001\u0002 macro project";
const BOOK = zip({
  "xl/vbaProject.bin": VBA,
  "xl/workbook.xml": `<workbook><sheets><sheet name="Main" sheetId="1" r:id="rId1"/></sheets><calcPr calcId="191029"/></workbook>`,
  "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
  "xl/sharedStrings.xml": `<sst><si><t>Brindle</t></si><si><r><t>Brin</t></r><r><t>dle</t></r></si><si><t>keep</t></si><si><t>Brindle orphan</t></si></sst>`,
  "xl/styles.xml": `<styleSheet/>`,
  "xl/worksheets/sheet1.xml": `<worksheet><cols><col min="1"/></cols><sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c><c r="D1" t="s"><v>2</v></c></row>
    <row r="2"><c r="A2"><f>_xll.DBRW("Velt:zzPrefs",_xll.TM1USER("Velt"),"Pick")&amp;$B$1</f><v>x</v></c>
      <c r="B2"><f t="shared" ref="B2:B3" si="0">_xll.TM1USER("Velt")</f><v>u</v></c></row>
    <row r="3"><c r="B3"><f t="shared" si="0"/><v>u</v></c><c r="C3"><v>1000</v></c><c r="D3"><v>10000</v></c>
      <c r="E3" t="inlineStr"><is><t>Brindle old</t></is></c><c r="F3" t="str"><v>Brindle str</v></c>
      <c r="G3"><f>_xll.ACMEFX($B$1)+0.1</f><v>0.10000000000000001</v></c><c r="H3"><v>0.10000000000000001</v></c></row>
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
const part = (buf: Buffer, name: string) =>
  entryBytes(
    buf,
    listZip(buf).entries.find((e) => e.name === name)!,
  )!.toString();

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
      'A2:formula:DBRW("Velt:zzPrefs",TM1USER("Velt"),"Pick")&$C$1',
      "E3:value:Quillon old",
      "F3:value:Quillon str",
      "G3:formula:ACMEFX($C$1)+0.1",
    ]);
    expect(changes.find((c) => c.cell === "C1")?.note).toMatch(/rich-text/);
    const wb = readXlsx(bytes);
    const v = (r: string) => wb.cells.find((c) => c.ref === r);
    expect(v("A1")?.value).toBe("Quillon");
    expect(v("D1")?.value).toBe("keep");
    expect(v("E3")?.value).toBe("Quillon old");
    expect(v("A2")?.formula).toContain("&$C$1");
    // The stored text keeps every add-in prefix, PAfE or not.
    const sheet = part(bytes, "xl/worksheets/sheet1.xml");
    expect(sheet).toContain(
      '<f>_xll.DBRW("Velt:zzPrefs",_xll.TM1USER("Velt"),"Pick")&amp;$C$1</f>',
    );
    expect(sheet).toContain("<f>_xll.ACMEFX($C$1)+0.1</f>");
    // A shared string no cell uses is not touched.
    expect(part(bytes, "xl/sharedStrings.xml")).toContain(
      "<t>Brindle orphan</t>",
    );
    for (const name of UNTOUCHED)
      expect(raw(bytes, name)).toEqual(raw(BOOK, name));
    expect(part(bytes, "xl/workbook.xml")).toContain(
      '<calcPr fullCalcOnLoad="1" calcId="191029"/>',
    );
  });

  it("turns a number replaced by text into an inline string, and keeps numbers numeric", () => {
    const { bytes } = replaceInXlsx(BOOK, (t, kind) =>
      kind === "number" && t === "1000" ? "Q1000" : t,
    );
    const wb = readXlsx(bytes);
    expect(wb.cells.find((c) => c.ref === "C3")?.value).toBe("Q1000");
    expect(wb.cells.find((c) => c.ref === "D3")?.value).toBe("10000");
    const { bytes: n } = replaceInXlsx(BOOK, (t) =>
      t === "1000" ? "2000" : t,
    );
    expect(part(n, "xl/worksheets/sheet1.xml")).toContain(
      '<c r="C3"><v>2000</v></c>',
    );
  });

  it("leaves a PAfE-like call inside a string literal alone", () => {
    const book = zip({
      "xl/workbook.xml": `<workbook><sheets><sheet name="Main" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1"><f>IF(A1,"DBRW(","old")&amp;_xll.DBRW("a""_xll.X(","b")</f></c></row></sheetData></worksheet>`,
    });
    const { bytes, changes } = replaceInXlsx(book, (t) =>
      t.replace(/old/g, () => "new"),
    );
    expect(changes[0]?.before).toBe(
      'IF(A1,"DBRW(","old")&DBRW("a""_xll.X(","b")',
    );
    // The reader strips prefixes, so check the stored XML itself.
    expect(part(bytes, "xl/worksheets/sheet1.xml")).toContain(
      '<f>IF(A1,"DBRW(","new")&amp;_xll.DBRW("a""_xll.X(","b")</f>',
    );
  });

  it("returns the input untouched when nothing matches", () => {
    const { bytes, changes } = replaceInXlsx(BOOK, (t) => t);
    expect(changes).toEqual([]);
    expect(bytes).toBe(BOOK);
  });
});

describe("Excel table headers", () => {
  const tableBook = (
    [c1, c2, c3] = ["Region", "Amount", "Qty"],
    formula = "COUNTA(Sales[Region])",
    pick = "Sales[Qty]",
  ) =>
    zip({
      "xl/workbook.xml": `<workbook><sheets><sheet name="Main" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="Pick">${pick}</definedName></definedNames></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/sharedStrings.xml": `<sst><si><t xml:space="preserve">${c1}</t></si><si><t xml:space="preserve">${c2}</t></si><si><t>${c3}</t></si><si><t>North</t></si></sst>`,
      "xl/worksheets/_rels/sheet1.xml.rels": `<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table1.xml"/></Relationships>`,
      "xl/tables/table1.xml": `<table id="1" name="Sales" displayName="Sales" ref="A1:C2"><autoFilter ref="A1:C2"/><tableColumns count="3"><tableColumn id="1" name="${c1}"/><tableColumn id="2" name="${c2}"/><tableColumn id="3" name="${c3}"/></tableColumns></table>`,
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData>
      <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="E1"><f>${formula}</f><v>1</v></c></row>
      <row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2"><v>5</v></c><c r="C2"><v>1</v></c></row>
    </sheetData></worksheet>`,
    });
  const TABLE_BOOK = tableBook();
  const valuesOnly = (find: string, to: string) => (t: string, kind: string) =>
    kind === "formula" ? t : t.split(find).join(to);
  const everywhere = (find: string, to: string) => (t: string) =>
    t.split(find).join(to);

  it("renames the table column with its header cell", () => {
    const { bytes } = replaceInXlsx(TABLE_BOOK, valuesOnly("Amount", "Betrag"));
    expect(part(bytes, "xl/tables/table1.xml")).toContain(
      '<tableColumn id="2" name="Betrag"/>',
    );
  });

  it("leaves the table part alone when only a data cell changes", () => {
    const { bytes } = replaceInXlsx(TABLE_BOOK, valuesOnly("North", "Nord"));
    expect(raw(bytes, "xl/tables/table1.xml")).toEqual(
      raw(TABLE_BOOK, "xl/tables/table1.xml"),
    );
  });

  it("rewrites formulas and defined names that refer to a renamed column", () => {
    const { bytes, changes } = replaceInXlsx(
      TABLE_BOOK,
      valuesOnly("Region", "Area"),
    );
    expect(part(bytes, "xl/worksheets/sheet1.xml")).toContain(
      "COUNTA(Sales[Area])",
    );
    expect(changes).toContainEqual({
      sheet: "Main",
      cell: "E1",
      kind: "formula",
      before: "COUNTA(Sales[Region])",
      after: "COUNTA(Sales[Area])",
      note: "follows the renamed table column",
    });
    const named = replaceInXlsx(TABLE_BOOK, valuesOnly("Qty", "Menge"));
    expect(part(named.bytes, "xl/workbook.xml")).toContain(
      '<definedName name="Pick">Sales[Menge]</definedName>',
    );
    expect(named.changes.map((c) => `${c.sheet}:${c.cell}`)).toEqual([
      "Main:C1",
      "(workbook):Pick",
    ]);
  });

  it("renames when the formulas are replaced too", () => {
    const { bytes } = replaceInXlsx(TABLE_BOOK, everywhere("Region", "Area"));
    expect(part(bytes, "xl/tables/table1.xml")).toContain('name="Area"');
    expect(part(bytes, "xl/worksheets/sheet1.xml")).toContain(
      "COUNTA(Sales[Area])",
    );
  });

  it("escapes a new name with special characters when the formulas are replaced too", () => {
    const { bytes, changes } = replaceInXlsx(
      TABLE_BOOK,
      everywhere("Region", "Net #1 [EUR]"),
    );
    expect(part(bytes, "xl/worksheets/sheet1.xml")).toContain(
      "COUNTA(Sales[Net '#1 '[EUR']])",
    );
    expect(changes.filter((c) => c.cell === "E1")).toEqual([
      {
        sheet: "Main",
        cell: "E1",
        kind: "formula",
        before: "COUNTA(Sales[Region])",
        after: "COUNTA(Sales[Net '#1 '[EUR']])",
      },
    ]);
  });

  it("refuses a replacement that breaks into a renamed reference", () => {
    const eatsAll = (t: string) =>
      t
        .split("Region")
        .join("Area")
        .replace(/[\uE000-\uF8FF]/g, () => "");
    expect(() => replaceInXlsx(TABLE_BOOK, eatsAll)).toThrow(
      /renamed table column in Main!E1/,
    );
  });

  it("keeps the #Data specifier when a column of that name is renamed", () => {
    const book = tableBook(
      ["#Data", "Amount", "Qty"],
      "COUNTA(Sales[[#Data],['#Data]])",
      "Sales[[#Data],['#Data]]",
    );
    const { bytes } = replaceInXlsx(book, valuesOnly("#Data", "Area"));
    expect(part(bytes, "xl/worksheets/sheet1.xml")).toContain(
      "<f>COUNTA(Sales[[#Data],[Area]])</f>",
    );
    expect(part(bytes, "xl/workbook.xml")).toContain(
      ">Sales[[#Data],[Area]]</definedName>",
    );
  });

  it("tells a column from one that differs by a leading space", () => {
    const book = tableBook(
      ["Region", " Region", "Qty"],
      "SUM(Sales[ Region])+SUM(Sales[Region])",
    );
    const whole = (find: string, to: string) => (t: string, kind: string) =>
      kind !== "formula" && t === find ? to : t;
    expect(
      part(
        replaceInXlsx(book, whole("Region", "Area")).bytes,
        "xl/worksheets/sheet1.xml",
      ),
    ).toContain("<f>SUM(Sales[ Region])+SUM(Sales[Area])</f>");
    expect(
      part(
        replaceInXlsx(book, whole(" Region", "Zone")).bytes,
        "xl/worksheets/sheet1.xml",
      ),
    ).toContain("<f>SUM(Sales[Zone])+SUM(Sales[Region])</f>");
  });

  it("replaces a digit in a header and in the formula that refers to it", () => {
    const book = tableBook(["FY0", "Amount", "Qty"], "SUM(Sales[FY0])+10");
    const { bytes } = replaceInXlsx(book, everywhere("0", "1"));
    expect(part(bytes, "xl/tables/table1.xml")).toContain('name="FY1"');
    expect(part(bytes, "xl/worksheets/sheet1.xml")).toContain(
      "<f>SUM(Sales[FY1])+11</f>",
    );
  });

  it("refuses an empty or duplicate column name", () => {
    expect(() => replaceInXlsx(TABLE_BOOK, valuesOnly("Amount", ""))).toThrow(
      /empty the header/,
    );
    expect(() =>
      replaceInXlsx(TABLE_BOOK, valuesOnly("Amount", "QTY")),
    ).toThrow(/same header/);
  });
});

type Handler = (
  a: Record<string, unknown>,
) => Promise<{ content: Array<{ text: string }> }>;

function tool(existing: string[] = [], book = BOOK) {
  const store = new Map<string, Buffer>([["Rep/Book.xlsm", book]]);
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
    uploadVerified: (...a: Parameters<FileService["uploadVerified"]>) =>
      FileService.prototype.uploadVerified.apply(files as never, a),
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

  it("dry-runs by default and shows formulas as Excel does", async () => {
    const { call, files } = tool();
    const out = await call(swap);
    expect(out).toMatchObject({ dryRun: true, written: false, changeCount: 2 });
    expect(out.changes[0].after).toBe(
      'DBRW("Velt:zzPrefs",TM1USER(TM1PRIMARYDBNAME()),"Pick")&$B$1',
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
      part(store.get("Rep/New.xlsm")!, "xl/worksheets/sheet1.xml"),
    ).toContain(
      '<f t="shared" ref="B2:B3" si="0">_xll.TM1USER(_xll.TM1PRIMARYDBNAME())</f>',
    );
    await expect(
      call({
        ...swap,
        dryRun: false,
        saveAs: "Rep/Taken.xlsm",
        confirm: "Rep/Taken.xlsm",
      }),
    ).rejects.toThrow(/already exists/);
  });

  it("refuses a saveAs that changes the extension", async () => {
    const { call, files } = tool();
    await expect(call({ ...swap, saveAs: "Rep/New.xlsx" })).rejects.toThrow(
      /must keep the extension/,
    );
    expect(files.getContentBytes).not.toHaveBeenCalled();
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
    // A second run in the same second must not overwrite that backup.
    store.set("Rep/Book.xlsm", BOOK);
    await expect(
      call({ ...swap, dryRun: false, confirm: "Rep/Book.xlsm" }),
    ).rejects.toThrow(/already exists/);
    expect(store.get(out.backup)).toEqual(BOOK);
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

  it("matches a literal value as typed, _xll. included", async () => {
    const book = zip({
      "xl/workbook.xml": `<workbook><sheets><sheet name="Main" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>DBRW(</t></is></c><c r="B1" t="inlineStr"><is><t>_xll.DBRW(</t></is></c></row></sheetData></worksheet>`,
    });
    const { call, store } = tool([], book);
    const out = await call({
      replacements: [{ find: "_xll.DBRW(", replace: "x" }],
      scope: "values",
      wholeCell: true,
      dryRun: false,
      saveAs: "Rep/Lit.xlsm",
      confirm: "Rep/Lit.xlsm",
    });
    expect(out.changes.map((c: { cell: string }) => c.cell)).toEqual(["B1"]);
    const cells = readXlsx(store.get("Rep/Lit.xlsm")!).cells;
    expect(cells.map((c) => c.value)).toEqual(["DBRW(", "x"]);
  });

  it("replaces a number only as a whole, never digits inside it", async () => {
    const { call } = tool();
    const out = await call({
      replacements: [{ find: "1", replace: "2" }],
      scope: "values",
    });
    expect(out.changes).toEqual([]);
  });

  it("puts _xll. on a PAfE function a regex replacement introduces", async () => {
    const { call, store } = tool();
    await call({
      replacements: [{ find: "ACMEFX\\((\\$B\\$1)\\)", replace: "DBRW($1)" }],
      regex: true,
      scope: "formulas",
      dryRun: false,
      saveAs: "Rep/Rx.xlsm",
      confirm: "Rep/Rx.xlsm",
    });
    expect(
      part(store.get("Rep/Rx.xlsm")!, "xl/worksheets/sheet1.xml"),
    ).toContain("<f>_xll.DBRW($B$1)+0.1</f>");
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
      before: 'DBRW("Velt:zzPrefs",TM1USER("Velt"),"Pick")&$B$1',
      after:
        'DBRW(TM1PRIMARYDBNAME()&":zzPrefs",TM1USER(TM1PRIMARYDBNAME()),"Pick")&$B$1',
    });
    expect(files.upload).toHaveBeenCalledTimes(1);
  });
});

describe("PAfE action buttons", () => {
  // PAfE writes the list as UTF-16LE, .NET style: "/" escaped as "\/".
  const JSON_TEXT =
    '[{"Key":"k1","Value":{"Appearance":{"__type":"Appearance:#M","Caption":"Öffnen"},' +
    '"Connection":{"Datasource":"https:\\/\\/pax.example.test","Server":""},"ID":"k1","Name":"TM1Button_k1",' +
    '"NavigationAction":{"TargetWorkbookName":"Velt\\\\Plan.xlsm","MappingLiterals":[]},' +
    '"TiAction":{"ParameterLiterals":[{"Name":"pYear","Value":"Velt"}],"ProcessName":null,"ServerName":"Velt","ProcessRecalc":1},"Version":"4"}}]';
  const shape = (key: string, col: number, row: number) =>
    `<xdr:twoCellAnchor><xdr:from><xdr:col>${col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:sp macro="[0]!Main.ExecuteAction_${key}"/></xdr:twoCellAnchor>`;
  // k1 has one shape, k2 was copied once, k3 lost its shape.
  const SHAPES = shape("k1", 2, 11) + shape("k2", 27, 0) + shape("k2", 1, 4);
  const buttonBook = (json: string, bom = false) =>
    zip({
      "xl/workbook.xml": `<workbook><sheets><sheet name="Main" sheetId="1" r:id="rId1"/></sheets><calcPr calcId="1"/></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><customProperties><customPr name="TM1Actions" r:id="rIdP"/></customProperties></worksheet>`,
      "xl/worksheets/_rels/sheet1.xml.rels": `<Relationships><Relationship Id="rIdP" Target="../customProperty1.bin"/><Relationship Id="rIdD" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/></Relationships>`,
      "xl/drawings/drawing1.xml": `<xdr:wsDr>${SHAPES}</xdr:wsDr>`,
      "xl/customProperty1.bin": Buffer.concat([
        Buffer.from(bom ? [0xff, 0xfe] : []),
        Buffer.from(json, "utf16le"),
      ]),
    });
  const buttonPart = (buf: Buffer) => {
    const e = listZip(buf).entries.find(
      (x) => x.name === "xl/customProperty1.bin",
    )!;
    return entryBytes(buf, e)!;
  };

  it("lists every text setting, without type markers and IDs", () => {
    expect(readXlsx(buttonBook(JSON_TEXT)).buttons).toEqual([
      {
        sheet: "Main",
        button: "Öffnen",
        field: "Appearance.Caption",
        value: "Öffnen",
      },
      {
        sheet: "Main",
        button: "Öffnen",
        field: "Connection.Datasource",
        value: "https://pax.example.test",
      },
      {
        sheet: "Main",
        button: "Öffnen",
        field: "Connection.Server",
        value: "",
      },
      {
        sheet: "Main",
        button: "Öffnen",
        field: "NavigationAction.TargetWorkbookName",
        value: "Velt\\Plan.xlsm",
      },
      {
        sheet: "Main",
        button: "Öffnen",
        field: "TiAction.ParameterLiterals[0].Name",
        value: "pYear",
      },
      {
        sheet: "Main",
        button: "Öffnen",
        field: "TiAction.ParameterLiterals[0].Value",
        value: "Velt",
      },
      {
        sheet: "Main",
        button: "Öffnen",
        field: "TiAction.ServerName",
        value: "Velt",
      },
    ]);
  });

  it("rewrites only the changed settings, byte for byte in PAfE's encoding", () => {
    for (const bom of [false, true]) {
      const book = buttonBook(JSON_TEXT, bom);
      const { bytes, changes } = replaceInXlsx(book, (t, kind) =>
        kind === "button" && t === "Velt" ? "Quillon" : t,
      );
      expect(changes).toEqual([
        {
          sheet: "Main",
          cell: "Öffnen",
          kind: "button",
          field: "TiAction.ParameterLiterals[0].Value",
          before: "Velt",
          after: "Quillon",
        },
        {
          sheet: "Main",
          cell: "Öffnen",
          kind: "button",
          field: "TiAction.ServerName",
          before: "Velt",
          after: "Quillon",
        },
      ]);
      const expected = JSON_TEXT.replace(
        '"Value":"Velt"',
        '"Value":"Quillon"',
      ).replace('"ServerName":"Velt"', '"ServerName":"Quillon"');
      expect(buttonPart(bytes)).toEqual(
        Buffer.concat([
          Buffer.from(bom ? [0xff, 0xfe] : []),
          Buffer.from(expected, "utf16le"),
        ]),
      );
      // No cell changed: no recalculation forced, sheet copied verbatim.
      expect(raw(bytes, "xl/workbook.xml")).toEqual(
        raw(book, "xl/workbook.xml"),
      );
      expect(raw(bytes, "xl/worksheets/sheet1.xml")).toEqual(
        raw(book, "xl/worksheets/sheet1.xml"),
      );
    }
  });

  it("names a button without caption by its cells, and marks one without a shape", () => {
    const bare = (key: string) =>
      `{"Key":"${key}","Value":{"Appearance":{"Caption":""},"TiAction":{"ServerName":"Velt"}}}`;
    const book = buttonBook(`[${bare("k2")},${bare("k3")}]`);
    expect(readXlsx(book).buttons.map((b) => b.button)).toEqual([
      "AB1, B5",
      "AB1, B5",
      "k3",
      "k3",
    ]);
    const { changes } = replaceInXlsx(book, (t) =>
      t === "Velt" ? "Quillon" : t,
    );
    expect(changes.map((c) => [c.cell, c.note])).toEqual([
      ["AB1, B5", undefined],
      ["k3", "no shape on the sheet calls this button"],
    ]);
  });

  it("refuses a button list it would not reproduce unchanged", () => {
    const spaced = JSON_TEXT.replace('"Key":"k1"', '"Key": "k1"');
    expect(() =>
      replaceInXlsx(buttonBook(spaced), (t) => t.replace("Velt", "Quillon")),
    ).toThrow(/cannot rewrite safely/);
  });

  it("switches a server setting to 'use reference' when it becomes =Name", () => {
    const withFlags = JSON_TEXT.replace(
      '"Server":""',
      '"Server":"Velt","UseServerRef":false',
    ).replace(
      '"ServerName":"Velt"',
      '"ServerName":"Velt","UserReferenceForServerName":false',
    );
    const { bytes, changes } = replaceInXlsx(buttonBook(withFlags), (t) =>
      t === "Velt" ? "=_Srv" : t,
    );
    expect(
      changes.map((c) => `${c.field}:${c.after}`).filter((c) => /Ref/.test(c)),
    ).toEqual(["TiAction.UserReferenceForServerName:true"]);
    const json = buttonPart(bytes).toString("utf16le");
    // The connection keeps its reference elsewhere; its switch is left alone.
    expect(json).toContain('"Server":"=_Srv","UseServerRef":false');
    expect(json).toContain(
      '"ServerName":"=_Srv","UserReferenceForServerName":true',
    );
    // A parameter value is no reference setting, and a missing switch is not invented.
    const plain = replaceInXlsx(buttonBook(JSON_TEXT), (t) =>
      t === "Velt" ? "=_Srv" : t,
    );
    expect(buttonPart(plain.bytes).toString("utf16le")).not.toMatch(/Ref/);
  });
});

describe("scope 'buttons'", () => {
  it("replaces a button setting and leaves the cell with the same text alone", async () => {
    const book = zip({
      "xl/workbook.xml": `<workbook><sheets><sheet name="Main" sheetId="1" r:id="rId1"/></sheets><calcPr calcId="1"/></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Velt</t></is></c></row></sheetData><customProperties><customPr name="TM1Actions" r:id="rIdP"/></customProperties></worksheet>`,
      "xl/worksheets/_rels/sheet1.xml.rels": `<Relationships><Relationship Id="rIdP" Target="../customProperty1.bin"/></Relationships>`,
      "xl/customProperty1.bin": Buffer.from(
        '[{"Key":"k1","Value":{"Appearance":{"Caption":"Go"},"TiAction":{"ServerName":"Velt"}}}]',
        "utf16le",
      ),
    });
    const args = { replacements: [{ find: "Velt", replace: "=_Srv" }] };
    const only = await tool([], book).call({ ...args, scope: "buttons" });
    expect(only.changesByKind).toEqual({ formula: 0, value: 0, button: 1 });
    const values = await tool([], book).call({ ...args, scope: "values" });
    expect(values.changesByKind).toEqual({ formula: 0, value: 1, button: 1 });
    const formulas = await tool([], book).call({ ...args, scope: "formulas" });
    expect(formulas.changeCount).toBe(0);
  });
});

describe("a constant replaced by =text", () => {
  it("becomes a formula, with _xll. on PAfE functions", () => {
    const { bytes, changes } = replaceInXlsx(BOOK, (t) =>
      t === "Brindle" ? "=_Srv" : t === "1000" ? '=DBRW("c",A1)' : t,
    );
    expect(changes.map((c) => `${c.cell}:${c.after}:${c.note}`)).toEqual([
      "A1:=_Srv:now a formula",
      "B1:=_Srv:now a formula",
      "C1:=_Srv:now a formula",
      'C3:=DBRW("c",A1):now a formula',
    ]);
    const sheet = part(bytes, "xl/worksheets/sheet1.xml");
    expect(sheet).toContain('<c r="A1"><f>_Srv</f></c>');
    expect(sheet).toContain('<c r="C3"><f>_xll.DBRW("c",A1)</f></c>');
    expect(part(bytes, "xl/sharedStrings.xml")).toBe(
      part(BOOK, "xl/sharedStrings.xml"),
    );
    expect(part(bytes, "xl/workbook.xml")).toContain('fullCalcOnLoad="1"');
    expect(readXlsx(bytes).cells.find((c) => c.ref === "A1")?.formula).toBe(
      "_Srv",
    );
  });
});
