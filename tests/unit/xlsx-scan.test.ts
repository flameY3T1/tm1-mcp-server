import { describe, it, expect } from "vitest";
import { crc32, deflateRawSync } from "node:zlib";
import { readXlsx, resolveRefs, XlsxError } from "../../src/lib/xlsx-scan.js";

/** Minimal ZIP writer: every entry deflated except the first (stored), to cover both methods. */
function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  Object.entries(files).forEach(([name, content], i) => {
    const raw = Buffer.from(content, "utf8");
    const method = i === 0 ? 0 : 8;
    const data = method === 0 ? raw : deflateRawSync(raw);
    const n = Buffer.from(name, "utf8");
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc32(raw), 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc32(raw), 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(n.length, 28);
    ch.writeUInt32LE(offset, 42);
    locals.push(lh, n, data);
    central.push(ch, n);
    offset += 30 + n.length + data.length;
  });
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const WORKBOOK = zip({
  "xl/workbook.xml": `<workbook><sheets>
    <sheet name="Report" sheetId="1" r:id="rId1"/>
    <sheet name="Setup &amp; Params" sheetId="2" r:id="rId2"/>
  </sheets><definedNames>
    <definedName name="pCube">'Setup &amp; Params'!$A$1</definedName>
  </definedNames></workbook>`,
  "xl/_rels/workbook.xml.rels": `<Relationships>
    <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
    <Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/>
  </Relationships>`,
  "xl/sharedStrings.xml": `<sst><si><t>Qorvex</t></si><si><r><t>Act</t></r><r><t>ual</t></r><rPh><t>x</t></rPh></si><si><t>Zentra</t></si></sst>`,
  "xl/worksheets/sheet1.xml": `<worksheet><sheetData>
    <row r="1"><c r="B1" t="s"><v>1</v></c><c r="C1"><v>7</v></c></row>
    <row r="2"><c r="A2" t="s"><v>2</v></c>
      <c r="C2"><f t="shared" ref="C2:C4" si="0">DBRW(pCube,$B$1,$A2,"A1:B2")</f><v>42</v></c></row>
    <row r="3"><c r="C3"><f t="shared" si="0"/><v>43</v></c></row>
    <row r="4"><c r="D4" t="inlineStr"><is><t>a &lt; b</t></is></c><c r="E4"/></row>
    <row r="5"><c r="A5"><f>'Setup &amp; Params'!A1&amp;SUM(C1:C3)</f><v>x</v></c></row>
  </sheetData></worksheet>`,
  "xl/worksheets/sheet2.xml": `<worksheet><sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c></row>
  </sheetData></worksheet>`,
});

describe("readXlsx", () => {
  const wb = readXlsx(WORKBOOK);
  const cell = (sheet: string, ref: string) =>
    wb.cells.find((c) => c.sheet === sheet && c.ref === ref);

  it("reads shared, rich, inline and numeric values across both ZIP methods", () => {
    expect(cell("Report", "B1")?.value).toBe("Actual");
    expect(cell("Report", "C1")?.value).toBe("7");
    expect(cell("Report", "D4")?.value).toBe("a < b");
    expect(cell("Setup & Params", "A1")?.value).toBe("Qorvex");
    expect(cell("Report", "E4")).toBeUndefined();
  });

  it("reports a shared formula once, on its first cell, with the range", () => {
    expect(cell("Report", "C2")).toMatchObject({
      formula: 'DBRW(pCube,$B$1,$A2,"A1:B2")',
      range: "C2:C4",
    });
    expect(cell("Report", "C3")).toMatchObject({ formula: null, value: "43" });
  });

  it("resolves cell refs, cross-sheet refs and defined names, not ranges or strings", () => {
    const lookup = (s: string, r: string) => cell(s, r)?.value;
    const c2 = cell("Report", "C2")!;
    expect(resolveRefs(c2.formula!, "Report", wb, lookup)).toEqual({
      pCube: "Qorvex",
      $B$1: "Actual",
      $A2: "Zentra",
    });
    const a5 = cell("Report", "A5")!;
    expect(resolveRefs(a5.formula!, "Report", wb, lookup)).toEqual({
      "'Setup & Params'!A1": "Qorvex",
    });
  });

  it("refuses a file that is not a ZIP", () => {
    expect(() => readXlsx(Buffer.from("\xd0\xcf\x11\xe0 legacy xls"))).toThrow(
      XlsxError,
    );
  });
});
