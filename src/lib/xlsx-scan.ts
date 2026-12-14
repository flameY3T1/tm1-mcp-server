// Read the cells of an .xlsx/.xlsm workbook without a dependency.
//
// A workbook is a ZIP of XML parts. This reads just enough of both formats to
// list every cell with its formula and the value Excel cached at the last
// save: the ZIP central directory (stored and deflated entries, no ZIP64, no
// encryption), shared strings, the sheet list and defined names, and the
// <c> elements of each sheet. Nothing is evaluated — a reference in a formula
// is "resolved" by looking up the cached value of the cell it points at, which
// is already that cell's final result, so no chain has to be followed.
//
// Excel stores add-in functions with an `_xll.` prefix it never shows. Formula
// text is handed out without it, the way Excel displays it, and xlsx-edit puts
// it back on write — so callers and users only ever see `DBRW(…)`.
import { posix } from "node:path";
import { inflateRawSync } from "node:zlib";
import { escapeRegex } from "./safe-regex.js";

/** Hard cap on one inflated ZIP entry, against a crafted archive. */
const MAX_ENTRY_BYTES = 256 * 1024 * 1024;

export class XlsxError extends Error {}

/** File names this module reads and writes. */
export const WORKBOOK_RE = /\.xls[xm]$/i;

/** A <c> element: attributes in group 1, body (absent when self-closing) in group 2. */
export const CELL_RE = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
/** A shared string: body in group 1, absent for an empty <si/>. */
export const SI_RE = /<si>([\s\S]*?)<\/si>|<si\/>/g;

/** Raw inner XML of every shared string, in index order. */
export const sharedStringParts = (xml: string | undefined): string[] =>
  [...(xml ?? "").matchAll(SI_RE)].map((m) => m[1] ?? "");

/** The pieces of one <c> element as stored, text still XML-encoded. */
export interface CellParts {
  /** Body of the element, "" when it is self-closing. */
  body: string;
  ref: string | undefined;
  type: string | undefined;
  /**
   * The <f> element: `open` is its start tag without the closing ">", `text`
   * is unset for a follower of a copied formula, which carries no text.
   */
  f?: { match: string; open: string; attrs: string; text?: string };
  v?: { match: string; text: string };
}

/** Split a <c> element (the groups of CELL_RE) for the reader and the editor alike. */
export function cellParts(head: string, body = ""): CellParts {
  const f = /(<f\b([^>]*?))(?:\/>|>([\s\S]*?)<\/f>)/.exec(body);
  const v = /<v>([\s\S]*?)<\/v>/.exec(body);
  return {
    body,
    ref: attr(head, "r"),
    type: attr(head, "t"),
    ...(f
      ? {
          f: {
            match: f[0],
            open: f[1]!,
            attrs: f[2]!,
            ...(f[3] !== undefined ? { text: f[3] } : {}),
          },
        }
      : {}),
    ...(v ? { v: { match: v[0], text: v[1]! } } : {}),
  };
}

// PAfE worksheet functions, which Excel stores as `_xll.NAME(`. Explicit DB*
// names only: Excel has native functions starting with DB (DB, DBCS).
const PAFE_FUNCTIONS =
  "TM1[A-Z0-9_]*|DBRW|DBRA|DBR|DBSS|DBSW|DBSA|DBS|SUBNM|SUBSIZ|ELPAR|ELCOMPN|ELCOMP|ELISANC|ELISCOMP|ELISPAR|ELLEV|ELWEIGHT|ELCOUNT|DIMIX|DIMNM|DIMSIZ|ATTRN|ATTRS|DFRST|DNEXT|DNLEV|DTYPE|VIEW";
const XLL_RE = /(?<![\w.])_xll\.(?=[A-Za-z_][\w.]*\()/g;

/** Apply `edit` to the formula outside its "…" string literals. */
const outsideStrings = (formula: string, edit: (code: string) => string) =>
  formula
    .split(/("(?:[^"]|"")*")/)
    .map((s, i) => (i % 2 ? s : edit(s)))
    .join("");

/** Formula text as Excel shows it: without the stored `_xll.` prefixes. */
export const stripXll = (formula: string) =>
  outsideStrings(formula, (s) => s.replace(XLL_RE, ""));

/**
 * Put `_xll.` back on every PAfE function and on every other function in
 * `alsoXll` (add-in functions the original formula carried); without it Excel
 * shows #NAME? after opening.
 */
export function addXll(formula: string, alsoXll: Iterable<string>): string {
  const extra = [...alsoXll].map(escapeRegex);
  const re = new RegExp(
    `(?<![\\w.])(${[PAFE_FUNCTIONS, ...extra].join("|")})\\(`,
    "gi",
  );
  return outsideStrings(formula, (s) =>
    s.replace(re, (_m, fn: string) => `_xll.${fn}(`),
  );
}

/** Names of the functions a stored formula calls with `_xll.`. */
export const xllNames = (formula: string) =>
  [
    ...formula
      .replace(/"(?:[^"]|"")*"/g, '""')
      .matchAll(/(?<![\w.])_xll\.([A-Za-z_][\w.]*)\(/g),
  ].map((m) => m[1]!);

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

/**
 * The archive's central directory plus a reader that inflates one part on
 * demand: a scan needs three or four parts, not the VBA project, images or
 * pivot caches.
 */
export function openParts(buf: Buffer) {
  const zip = listZip(buf);
  const byName = new Map(zip.entries.map((e) => [e.name, e]));
  const bytes = (name: string): Buffer | undefined => {
    const e = byName.get(name);
    return e && entryBytes(buf, e);
  };
  const read = (name: string) => bytes(name)?.toString("utf8");
  return { ...zip, read, bytes };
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

const ATTR_RES = new Map<string, RegExp>();

export function attr(tag: string, name: string): string | undefined {
  let re = ATTR_RES.get(name);
  if (re === undefined) {
    re = new RegExp(`\\s${name}="([^"]*)"`);
    ATTR_RES.set(name, re);
  }
  const m = re.exec(tag);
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
  /** The same names as written, for listing; `sheet` is null for a global one. */
  definedNames: Array<{
    sheet: string | null;
    name: string;
    definition: string;
  }>;
  /** Cached value of a cell (sheet name case-insensitive, ref without "$"). */
  value: (sheet: string, ref: string) => string | null | undefined;
  /** Every text setting of the sheets' PAfE action buttons. */
  buttons: Array<{
    sheet: string;
    button: string;
    field: string;
    value: string;
  }>;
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

/** The part a relationship of a part in `dir` points at. */
export const relTarget = (dir: string, target: string): string =>
  target.startsWith("/") ? target.slice(1) : posix.normalize(dir + target);

/**
 * The PAfE action buttons of one sheet. PAfE keeps their settings as a JSON
 * list in the part the sheet's <customPr name="TM1Actions"> points at, in
 * UTF-16LE (with or without a BOM); the shapes only call ExecuteAction_<Key>.
 */
export interface ButtonPart {
  part: string;
  raw: Buffer;
  bom: boolean;
  buttons: Array<{ Key: string; Value: unknown }>;
}

export function sheetButtons(
  part: string,
  sheetXml: string,
  bytes: (name: string) => Buffer | undefined,
): ButtonPart | undefined {
  const pr = /<customPr\b[^>]*\bname="TM1Actions"[^>]*>/.exec(sheetXml);
  if (!pr) return undefined;
  const dir = part.slice(0, part.lastIndexOf("/") + 1);
  const rels = bytes(`${dir}_rels/${part.slice(dir.length)}.rels`);
  const id = attr(pr[0], "r:id");
  const rel = [
    ...(rels?.toString("utf8") ?? "").matchAll(/<Relationship\b[^>]*>/g),
  ].find((m) => attr(m[0], "Id") === id);
  const target = rel && attr(rel[0], "Target");
  if (!target) return undefined;
  const at = relTarget(dir, target);
  const raw = bytes(at);
  if (!raw) return undefined;
  const bom = raw[0] === 0xff && raw[1] === 0xfe;
  try {
    const buttons: unknown = JSON.parse(
      raw.subarray(bom ? 2 : 0).toString("utf16le"),
    );
    return Array.isArray(buttons)
      ? { part: at, raw, bom, buttons: buttons as ButtonPart["buttons"] }
      : undefined;
  } catch {
    return undefined; // not the JSON list PAfE writes: left alone
  }
}

/** Top-level button settings never offered: the IDs the shapes call, and the format version. */
const BUTTON_IDS = new Set(["ID", "Name", "Version"]);

/**
 * Copy of a button's settings with `edit` applied to every text setting,
 * addressed by its path ("TiAction.ServerName"); the reader returns the text
 * unchanged and only collects it.
 */
export function mapButtonText(
  node: unknown,
  edit: (path: string, text: string) => string,
  path = "",
): unknown {
  if (typeof node === "string") return edit(path, node);
  if (Array.isArray(node))
    return node.map((v, i) => mapButtonText(v, edit, `${path}[${i}]`));
  if (node === null || typeof node !== "object") return node;
  return Object.fromEntries(
    Object.entries(node).map(([k, v]) => [
      k,
      k === "__type" || (path === "" && BUTTON_IDS.has(k))
        ? v
        : mapButtonText(v, edit, path ? `${path}.${k}` : k),
    ]),
  );
}

const columnName = (index: number): string =>
  index < 0
    ? ""
    : columnName(Math.floor(index / 26) - 1) +
      String.fromCharCode(65 + (index % 26));

/**
 * Where the action buttons of one sheet sit: per button key, the cell under
 * the top-left corner of every shape that calls ExecuteAction_<Key>. A copied
 * shape gives one key several cells, a grouped shape reports its group's cell,
 * and a key without an entry has no shape left on the sheet.
 */
export function buttonCells(
  part: string,
  bytes: (name: string) => Buffer | undefined,
): Map<string, string[]> {
  const dir = part.slice(0, part.lastIndexOf("/") + 1);
  const rels = bytes(`${dir}_rels/${part.slice(dir.length)}.rels`);
  const cells = new Map<string, string[]>();
  for (const m of (rels?.toString("utf8") ?? "").matchAll(
    /<Relationship\b[^>]*>/g,
  )) {
    const target = attr(m[0], "Target");
    if (!target || !attr(m[0], "Type")?.endsWith("/drawing")) continue;
    const at = relTarget(dir, target);
    for (const a of (bytes(at)?.toString("utf8") ?? "").matchAll(
      /<xdr:(twoCellAnchor|oneCellAnchor)\b[\s\S]*?<\/xdr:\1>/g,
    )) {
      const from =
        /<xdr:from>\s*<xdr:col>(\d+)<\/xdr:col>[\s\S]*?<xdr:row>(\d+)<\/xdr:row>/.exec(
          a[0],
        );
      if (!from) continue;
      const cell = columnName(Number(from[1])) + (Number(from[2]) + 1);
      for (const k of a[0].matchAll(/\bmacro="[^"]*ExecuteAction_([^"]+)"/g)) {
        const list = cells.get(k[1]!) ?? [];
        if (!list.includes(cell)) list.push(cell);
        cells.set(k[1]!, list);
      }
    }
  }
  return cells;
}

/** What a user calls the button: its caption, else the cell it sits in, else its key. */
export const buttonLabel = (
  b: ButtonPart["buttons"][number],
  cells: Map<string, string[]>,
): string => {
  const caption = (b.Value as { Appearance?: { Caption?: unknown } })
    ?.Appearance?.Caption;
  return typeof caption === "string" && caption !== ""
    ? caption
    : (cells.get(b.Key)?.join(", ") ?? b.Key);
};

/** The button list as PAfE writes it: .NET escapes "/" as "\/". */
export const encodeButtons = (p: ButtonPart, buttons: unknown): Buffer =>
  Buffer.concat([
    Buffer.from(p.bom ? [0xff, 0xfe] : []),
    Buffer.from(JSON.stringify(buttons).replace(/\//g, "\\/"), "utf16le"),
  ]);

export function readXlsx(buf: Buffer): XlsxWorkbook {
  const { read: text, bytes } = openParts(buf);
  const workbook = text("xl/workbook.xml");
  if (workbook === undefined)
    throw new XlsxError("no xl/workbook.xml in archive");

  const shared = sharedStringParts(text("xl/sharedStrings.xml")).map(runText);

  const sheets = sheetParts(workbook, text("xl/_rels/workbook.xml.rels"));

  const allSheets = [...workbook.matchAll(/<sheet\b[^>]*>/g)].map((m) =>
    attr(m[0], "name"),
  );
  const names = new Map<string, string>();
  const definedNames: XlsxWorkbook["definedNames"] = [];
  for (const m of workbook.matchAll(
    /<definedName\b([^>]*)>([\s\S]*?)<\/definedName>/g,
  )) {
    const name = attr(m[1]!, "name");
    if (name === undefined) continue;
    const local = attr(m[1]!, "localSheetId");
    // localSheetId counts every <sheet>, also one whose part did not resolve.
    const key =
      local === undefined ? name : `${allSheets[Number(local)]}!${name}`;
    names.set(key.toLowerCase(), decodeXml(m[2]!));
    definedNames.push({
      sheet: local === undefined ? null : (allSheets[Number(local)] ?? null),
      name,
      definition: decodeXml(m[2]!),
    });
  }

  const cells: XlsxCell[] = [];
  const buttons: XlsxWorkbook["buttons"] = [];
  for (const { name: sheet, part } of sheets) {
    const xml = text(part);
    if (xml === undefined) continue;
    const bp = sheetButtons(part, xml, bytes);
    // The drawing is read only for a sheet that has buttons.
    const at = bp ? buttonCells(part, bytes) : new Map<string, string[]>();
    for (const b of bp?.buttons ?? []) {
      const button = buttonLabel(b, at);
      mapButtonText(b.Value, (field, value) => {
        buttons.push({ sheet, button, field, value });
        return value;
      });
    }
    for (const m of xml.matchAll(CELL_RE)) {
      const { body, ref, type, f, v } = cellParts(m[1]!, m[2]);
      if (ref === undefined) continue;
      // A copied formula keeps its text only in the first cell of the range;
      // the others carry an empty <f t="shared" si="…"/> and are skipped as
      // formulas, the master reporting the whole range instead.
      let formula: string | null = null;
      let range: string | undefined;
      if (f?.text !== undefined) {
        formula = stripXll(decodeXml(f.text));
        if (attr(f.attrs, "t") === "shared") range = attr(f.attrs, "ref");
      }
      let value: string | null = null;
      if (type === "inlineStr") value = runText(body);
      else if (v !== undefined) {
        const raw = decodeXml(v.text);
        if (type === "s") value = shared[Number(raw)] ?? null;
        else if (type === "b") value = raw === "1" ? "TRUE" : "FALSE";
        else value = raw;
      }
      if (formula === null && value === null) continue;
      cells.push({ sheet, ref, formula, value, ...(range ? { range } : {}) });
    }
  }
  const bySheet = new Map<string, Map<string, string | null>>();
  for (const c of cells) {
    const key = c.sheet.toLowerCase();
    if (!bySheet.has(key)) bySheet.set(key, new Map());
    bySheet.get(key)!.set(c.ref, c.value);
  }
  const value = (sheet: string, ref: string) =>
    bySheet.get(sheet.toLowerCase())?.get(ref);
  return { cells, names, definedNames, value, buttons };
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
    return wb.value(s, m[2]!.replace(/\$/g, ""));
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
