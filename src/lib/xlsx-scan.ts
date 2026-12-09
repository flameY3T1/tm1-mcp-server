// Read the cells of an .xlsx/.xlsm workbook without a dependency.
//
// A workbook is a ZIP of XML parts. This reads just enough of both formats to
// list every cell with its formula and the value Excel cached at the last
// save: the ZIP central directory (stored and deflated entries, no ZIP64, no
// encryption), shared strings, the sheet list and defined names, and the
// <c> elements of each sheet. Nothing is evaluated — a reference in a formula
// is "resolved" by looking up the cached value of the cell it points at, which
// is already that cell's final result, so no chain has to be followed.
import { inflateRawSync } from "node:zlib";

/** Hard cap on one inflated ZIP entry, against a crafted archive. */
const MAX_ENTRY_BYTES = 256 * 1024 * 1024;

export class XlsxError extends Error {}

export interface ZipEntry {
  name: string;
  flags: number;
  method: number;
  compSize: number;
  /** Offset and length of the entry's central-directory record. */
  cdOffset: number;
  cdLength: number;
  /** Offset of the local header and of the (compressed) data behind it. */
  local: number;
  dataStart: number;
}

/** Central directory of a ZIP, plus the offset of its end record. */
export function listZip(buf: Buffer): { entries: ZipEntry[]; eocd: number } {
  // End of central directory: 22 bytes plus a comment of up to 65535.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50 || eocd < 0) {
    // An encrypted workbook is an OLE container, as is a legacy .xls.
    throw new XlsxError(
      "not a ZIP archive (encrypted workbook or legacy .xls?)",
    );
  }
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || p === 0xffffffff) {
    throw new XlsxError("ZIP64 archives are not supported");
  }
  const entries: ZipEntry[] = [];
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) {
      throw new XlsxError("corrupt ZIP central directory");
    }
    const flags = buf.readUInt16LE(p + 8);
    const nameLen = buf.readUInt16LE(p + 28);
    const cdLength =
      46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    if (flags & 1)
      throw new XlsxError("encrypted ZIP entries are not supported");
    entries.push({
      name: buf.toString("utf8", p + 46, p + 46 + nameLen),
      flags,
      method: buf.readUInt16LE(p + 10),
      compSize: buf.readUInt32LE(p + 20),
      cdOffset: p,
      cdLength,
      local,
      dataStart:
        local +
        30 +
        buf.readUInt16LE(local + 26) +
        buf.readUInt16LE(local + 28),
    });
    p += cdLength;
  }
  return { entries, eocd };
}

/** Uncompressed bytes of an entry, or undefined for a method Office never uses. */
export function entryBytes(buf: Buffer, e: ZipEntry): Buffer | undefined {
  const raw = buf.subarray(e.dataStart, e.dataStart + e.compSize);
  if (e.method === 0) return raw;
  if (e.method === 8)
    return inflateRawSync(raw, { maxOutputLength: MAX_ENTRY_BYTES });
  return undefined;
}

export function readZip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (const e of listZip(buf).entries) {
    const bytes = entryBytes(buf, e);
    if (bytes !== undefined) out.set(e.name, bytes);
  }
  return out;
}

export function decodeXml(s: string): string {
  return s.replace(
    /&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi,
    (_, e: string) => {
      const k = e.toLowerCase();
      if (k === "amp") return "&";
      if (k === "lt") return "<";
      if (k === "gt") return ">";
      if (k === "quot") return '"';
      if (k === "apos") return "'";
      return String.fromCodePoint(
        k.startsWith("#x")
          ? parseInt(k.slice(2), 16)
          : parseInt(k.slice(1), 10),
      );
    },
  );
}

export function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m ? decodeXml(m[1]!) : undefined;
}

/** Text of an <si> or <is>: every <t> run, without phonetic (<rPh>) runs. */
export function runText(xml: string): string {
  const plain = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "");
  let s = "";
  for (const m of plain.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) {
    s += decodeXml(m[1]!);
  }
  return s;
}

export interface XlsxCell {
  sheet: string;
  /** A1 reference of the cell. */
  ref: string;
  /** For the first cell of a copied (shared) formula: the range it covers. */
  range?: string;
  /** Formula text without the leading "=", or null for a constant. */
  formula: string | null;
  /** Value cached at the last save, as text; null when the cell has none. */
  value: string | null;
}

export interface XlsxWorkbook {
  cells: XlsxCell[];
  /** Defined names: global ones under their name, sheet-local ones under "Sheet!Name". */
  names: Map<string, string>;
}

/** Worksheet names and the ZIP part each lives in, in workbook order. */
export function sheetParts(
  workbook: string,
  relsXml: string | undefined,
): Array<{ name: string; part: string }> {
  const rels = new Map<string, string>();
  for (const m of (relsXml ?? "").matchAll(/<Relationship\b[^>]*>/g)) {
    const id = attr(m[0], "Id");
    const target = attr(m[0], "Target");
    if (id && target)
      rels.set(id, target.startsWith("/") ? target.slice(1) : `xl/${target}`);
  }
  const sheets: Array<{ name: string; part: string }> = [];
  for (const m of workbook.matchAll(/<sheet\b[^>]*>/g)) {
    const name = attr(m[0], "name");
    const part = rels.get(attr(m[0], "r:id") ?? "");
    if (name !== undefined && part !== undefined) sheets.push({ name, part });
  }
  return sheets;
}

export function readXlsx(buf: Buffer): XlsxWorkbook {
  const zip = readZip(buf);
  const text = (name: string) => zip.get(name)?.toString("utf8");
  const workbook = text("xl/workbook.xml");
  if (workbook === undefined)
    throw new XlsxError("no xl/workbook.xml in archive");

  const shared: string[] = [];
  for (const m of (text("xl/sharedStrings.xml") ?? "").matchAll(
    /<si>([\s\S]*?)<\/si>|<si\/>/g,
  )) {
    shared.push(m[1] === undefined ? "" : runText(m[1]));
  }

  const sheets = sheetParts(workbook, text("xl/_rels/workbook.xml.rels"));

  const names = new Map<string, string>();
  for (const m of workbook.matchAll(
    /<definedName\b([^>]*)>([\s\S]*?)<\/definedName>/g,
  )) {
    const name = attr(m[1]!, "name");
    if (name === undefined) continue;
    const local = attr(m[1]!, "localSheetId");
    const key =
      local === undefined ? name : `${sheets[Number(local)]?.name}!${name}`;
    names.set(key.toLowerCase(), decodeXml(m[2]!));
  }

  const cells: XlsxCell[] = [];
  for (const { name: sheet, part } of sheets) {
    const xml = text(part);
    if (xml === undefined) continue;
    for (const m of xml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const head = m[1]!;
      const body = m[2] ?? "";
      const ref = attr(head, "r");
      if (ref === undefined) continue;
      const type = attr(head, "t");
      const f = /<f\b([^>]*?)(?:\/>|>([\s\S]*?)<\/f>)/.exec(body);
      // A copied formula keeps its text only in the first cell of the range;
      // the others carry an empty <f t="shared" si="…"/> and are skipped as
      // formulas, the master reporting the whole range instead.
      let formula: string | null = null;
      let range: string | undefined;
      if (f && f[2] !== undefined) {
        formula = decodeXml(f[2]);
        if (attr(f[1]!, "t") === "shared") range = attr(f[1]!, "ref");
      }
      const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      let value: string | null = null;
      if (type === "inlineStr") value = runText(body);
      else if (v !== undefined) {
        const raw = decodeXml(v);
        if (type === "s") value = shared[Number(raw)] ?? null;
        else if (type === "b") value = raw === "1" ? "TRUE" : "FALSE";
        else value = raw;
      }
      if (formula === null && value === null) continue;
      cells.push({ sheet, ref, formula, value, ...(range ? { range } : {}) });
    }
  }
  return { cells, names };
}

// Cell references in a formula: optional sheet prefix, then $A$1-style.
// String literals are blanked first so "A1" inside quotes is not a reference;
// a reference followed by ":" or "(" (range start, function name like LOG10)
// and one preceded by ":" (range end) are left alone.
const REF_RE =
  /(?<![\w.:$])((?:'(?:[^']|'')+'|[A-Za-z_][\w.]*)!)?(\$?[A-Z]{1,3}\$?\d+)(?![\w(:!])/g;
const NAME_RE = /(?<![\w.!$'])([A-Za-z_\\][\w.]*)(?![\w(!])/g;

/**
 * Cached values behind the single-cell references and defined names in a
 * formula. Ranges, INDIRECT/OFFSET and references into other workbooks are
 * not resolved; a reference to a cell without a value is left out.
 */
export function resolveRefs(
  formula: string,
  sheet: string,
  wb: XlsxWorkbook,
  lookup: (sheet: string, ref: string) => string | null | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  const code = formula.replace(/"(?:[^"]|"")*"/g, (s) => " ".repeat(s.length));
  const cellRef = (
    target: string,
    onSheet: string,
  ): string | null | undefined => {
    const m = /^(?:('(?:[^']|'')+'|[^!]+)!)?(\$?[A-Z]{1,3}\$?\d+)$/.exec(
      target.trim(),
    );
    if (!m) return undefined;
    const s = m[1]
      ? m[1].startsWith("'")
        ? m[1].slice(1, -1).replace(/''/g, "'")
        : m[1]
      : onSheet;
    if (s.startsWith("[")) return undefined; // another workbook
    return lookup(s, m[2]!.replace(/\$/g, ""));
  };
  for (const m of code.matchAll(REF_RE)) {
    const v = cellRef(m[0], sheet);
    if (v != null) out[m[0]] = v;
  }
  for (const m of code.matchAll(NAME_RE)) {
    const key = m[1]!.toLowerCase();
    const def =
      wb.names.get(`${sheet}!${key}`.toLowerCase()) ?? wb.names.get(key);
    if (def === undefined || /^(true|false)$/i.test(key)) continue;
    const v = cellRef(def, sheet);
    if (v != null) out[m[1]!] = v;
  }
  return out;
}
