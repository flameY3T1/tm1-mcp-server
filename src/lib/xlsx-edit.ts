// Replace text in the cells of an .xlsx/.xlsm workbook, in place.
//
// Only the parts that change are rewritten: the sheets whose cells change,
// the shared-string table when a shared string changes, and workbook.xml to
// make Excel recalculate on open (the cached results of an edited formula are
// stale). Every other ZIP entry — styles, VBA project, custom XML, pivot
// caches — is copied byte for byte, headers included. The VBA signature
// covers only the VBA project, so an .xlsm keeps it.
//
// PAfE action buttons are not cells, but their settings (server, process,
// target workbook) are text a user wants to replace too: the button part of a
// sheet is rewritten when one of them changes.
//
// A changed header cell of an Excel table renames the table column with it,
// and every structured reference to it follows; Excel will not open the file
// otherwise.
//
// Not touched: defined names, data validation, conditional formats, charts,
// comments. Those hold text too, but they are not cells.
import { posix } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import {
  CELL_RE,
  SI_RE,
  XlsxError,
  addXll,
  attr,
  buttonCells,
  buttonLabel,
  relTarget,
  cellParts,
  decodeXml,
  encodeButtons,
  mapButtonText,
  openParts,
  runText,
  sharedStringParts,
  sheetButtons,
  sheetParts,
  stripXll,
  xllNames,
  type ZipEntry,
} from "./xlsx-scan.js";
import {
  PLACEHOLDER,
  renameStructuredRefs,
  type ColumnRename,
} from "./xlsx-table-refs.js";

export interface CellChange {
  sheet: string;
  /** A1 reference; for kind "button" its caption, else the cell it sits in, else its key. */
  cell: string;
  kind: "formula" | "value" | "button";
  /** The button setting, e.g. "TiAction.ServerName". */
  field?: string;
  before: string;
  after: string;
  /** Set when the edit lost something besides the replaced text. */
  note?: string;
}

/**
 * Returns the new text, or the same string when nothing matches. Formula text
 * comes without `_xll.` prefixes, as Excel shows it; they are restored on write.
 * A number arrives as its stored text (0.1 may read 0.10000000000000001), so a
 * caller should replace it only as a whole.
 */
export type Replacer = (
  text: string,
  kind: "formula" | "text" | "number" | "button",
) => string;

const escapeXml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const textElement = (s: string) =>
  `<t xml:space="preserve">${escapeXml(s)}</t>`;

const NUMBER_RE = /^-?\d+(?:\.\d+)?(?:E[+-]?\d+)?$/i;
/** What rewriting a text as one plain run drops besides the replaced text. */
const lossNote = (xml: string) =>
  /<r>|<rPh\b/.test(xml)
    ? { note: "rich-text or phonetic formatting of this text was removed" }
    : {};

/** A constant whose new text starts with "=" is a formula, as when typed into Excel. */
const becomesFormula = (before: string, after: string) =>
  after.length > 1 && after.startsWith("=") && !before.startsWith("=");

/**
 * The switch that makes PAfE read a button setting as a reference, not as text.
 * Connection.Server/Datasource have switches too (UseServerRef, UseDatasourceRef)
 * but keep the reference in a separate *Address setting; no sample shows how.
 */
const REF_FLAG: Record<string, string> = {
  "TiAction.ServerName": "UserReferenceForServerName",
};

export function replaceInXlsx(
  buf: Buffer,
  replace: Replacer,
): { bytes: Buffer; changes: CellChange[] } {
  const { entries, eocd, read, bytes } = openParts(buf);
  const workbook = read("xl/workbook.xml");
  if (workbook === undefined)
    throw new XlsxError("no xl/workbook.xml in archive");
  const updated = new Map<string, string | Buffer>();
  // Every String.replace below takes a function: formulas are full of "$",
  // which a replacement string would read as a pattern ("$&", "$'").

  // Shared strings: one entry can back many cells. An entry is edited only
  // when a cell uses it, so nothing changes that is not in the report.
  const sstXml = read("xl/sharedStrings.xml");
  const sstInner = sharedStringParts(sstXml);
  const sstHit = new Map<number, Omit<CellChange, "sheet" | "cell" | "kind">>();
  const sharedChange = (idx: number) => {
    if (!sstHit.has(idx) && idx < sstInner.length) {
      const before = runText(sstInner[idx]!);
      const after = replace(before, "text");
      if (after !== before)
        sstHit.set(idx, { before, after, ...lossNote(sstInner[idx]!) });
    }
    return sstHit.get(idx);
  };

  const changes: CellChange[] = [];
  const renamed: ColumnRename[] = [];
  const sheets = sheetParts(workbook, read("xl/_rels/workbook.xml.rels")).map(
    (s) => ({ ...s, tables: sheetTables(s.part, read) }),
  );
  for (const { name: sheet, part, tables } of sheets) {
    const xml = read(part);
    if (xml === undefined) continue;
    let touched = false;
    const next = xml.replace(CELL_RE, (whole, head: string, raw?: string) => {
      if (raw === undefined) return whole;
      const { body, ref, type, f, v } = cellParts(head, raw);
      const cell = ref ?? "?";
      const change = (
        kind: CellChange["kind"],
        before: string,
        after: string,
        extra = {},
      ) => {
        touched = true;
        changes.push({ sheet, cell, kind, before, after, ...extra });
      };
      if (f) {
        if (f.text === undefined) return whole; // follower of a shared formula
        const stored = decodeXml(f.text);
        const before = stripXll(stored);
        const after = replace(before, "formula");
        if (after === before) return whole;
        change("formula", before, after);
        const text = escapeXml(addXll(after, xllNames(stored)));
        return whole.replace(f.match, () => `${f.open}>${text}</f>`);
      }
      const formulaCell = (before: string, after: string) => {
        change("value", before, after, { note: "now a formula" });
        const text = escapeXml(addXll(after.slice(1), []));
        return `<c${head.replace(/\st="[^"]*"/, "")}><f>${text}</f></c>`;
      };
      if (type === "s") {
        const hit = sharedChange(Number(v?.text));
        if (hit && becomesFormula(hit.before, hit.after))
          return formulaCell(hit.before, hit.after);
        if (hit) changes.push({ sheet, cell, kind: "value", ...hit });
        return whole;
      }
      if (type === "inlineStr") {
        const before = runText(body);
        const after = replace(before, "text");
        if (after === before) return whole;
        if (becomesFormula(before, after)) return formulaCell(before, after);
        change("value", before, after, lossNote(body));
        return whole.replace(
          /<is>[\s\S]*<\/is>/,
          () => `<is>${textElement(after)}</is>`,
        );
      }
      if (!v) return whole;
      const before = decodeXml(v.text);
      if (type === "str") {
        // A string constant some writers store without a formula.
        const after = replace(before, "text");
        if (after === before) return whole;
        if (becomesFormula(before, after)) return formulaCell(before, after);
        change("value", before, after);
        return whole.replace(v.match, () => `<v>${escapeXml(after)}</v>`);
      }
      // Booleans, errors and ISO dates are not text a user typed.
      if (type !== undefined && type !== "n") return whole;
      const after = replace(before, "number");
      if (after === before) return whole;
      if (becomesFormula(before, after)) return formulaCell(before, after);
      change("value", before, after);
      if (NUMBER_RE.test(after))
        return whole.replace(v.match, () => `<v>${after}</v>`);
      // A number replaced by text becomes an inline string.
      const newHead = head.replace(/\st="n"/, "") + ' t="inlineStr"';
      return `<c${newHead}>${body.replace(v.match, () => `<is>${textElement(after)}</is>`)}</c>`;
    });
    if (touched) updated.set(part, next);
    // A shared-string header changes no sheet XML, so this runs either way.
    renameTableColumns(
      tables,
      changes.filter((c) => c.sheet === sheet && c.kind === "value"),
      read,
      updated,
      renamed,
    );

    replaceButtons(sheet, part, xml, bytes, replace, changes, updated);
  }

  if (sstXml !== undefined && sstHit.size > 0) {
    let i = 0;
    updated.set(
      "xl/sharedStrings.xml",
      sstXml.replace(SI_RE, (whole) => {
        const hit = sstHit.get(i++);
        // A string that became a formula left the table's users; it stays as it was.
        return hit && !becomesFormula(hit.before, hit.after)
          ? `<si>${textElement(hit.after)}</si>`
          : whole;
      }),
    );
  }
  const book =
    renamed.length > 0
      ? followRenames(
          renamed,
          sheets,
          workbook,
          read,
          updated,
          changes,
          replace,
        )
      : workbook;
  if (updated.size === 0) return { bytes: buf, changes };
  // Button settings hold no cached results; only a cell edit needs a recalc.
  if (changes.some((c) => c.kind !== "button"))
    updated.set("xl/workbook.xml", withFullCalcOnLoad(book));
  return { bytes: rewriteZip(buf, entries, eocd, updated), changes };
}

/** Replace in the action-button settings of one sheet (see the file header). */
function replaceButtons(
  sheet: string,
  part: string,
  xml: string,
  bytes: (name: string) => Buffer | undefined,
  replace: Replacer,
  changes: CellChange[],
  updated: Map<string, string | Buffer>,
): void {
  const bp = sheetButtons(part, xml, bytes);
  if (!bp) return;
  let buttonsTouched = false;
  const at = buttonCells(part, bytes);
  const buttons = bp.buttons.map((b) => {
    const nowRefs: string[] = [];
    const Value = mapButtonText(b.Value, (field, before) => {
      const after = replace(before, "button");
      if (after !== before) {
        buttonsTouched = true;
        changes.push({
          sheet,
          cell: buttonLabel(b, at),
          kind: "button",
          field,
          before,
          after,
          ...(at.has(b.Key)
            ? {}
            : { note: "no shape on the sheet calls this button" }),
        });
        if (becomesFormula(before, after) && REF_FLAG[field])
          nowRefs.push(field);
      }
      return after;
    });
    // Without its switch PAfE takes "=Name" as a literal server name.
    for (const field of nowRefs) {
      const group = field.split(".")[0]!;
      const node = (Value as Record<string, Record<string, unknown>>)[group];
      const flag = REF_FLAG[field]!;
      if (node?.[flag] !== false) continue;
      node[flag] = true;
      changes.push({
        sheet,
        cell: buttonLabel(b, at),
        kind: "button",
        field: `${group}.${flag}`,
        before: "false",
        after: "true",
        note: "switched on: the setting now holds a reference",
      });
    }
    return { ...b, Value };
  });
  if (!buttonsTouched) return;
  // Rewriting must not change what was not replaced: refuse a list this
  // encoder would not reproduce byte for byte.
  if (!encodeButtons(bp, bp.buttons).equals(bp.raw))
    throw new XlsxError(
      `the action buttons on sheet '${sheet}' are stored in a form this tool cannot rewrite safely`,
    );
  updated.set(bp.part, encodeButtons(bp, buttons));
}

/** "AB12" → column 28, row 12. */
function cellPos(ref: string): { col: number; row: number } | undefined {
  const m = /^\$?([A-Z]+)\$?(\d+)$/i.exec(ref);
  if (!m) return undefined;
  let col = 0;
  for (const ch of m[1]!.toUpperCase()) col = col * 26 + ch.charCodeAt(0) - 64;
  return { col, row: Number(m[2]) };
}

const escapeAttr = (s: string) => escapeXml(s).replace(/"/g, "&quot;");

interface SheetTable {
  /** Table part, e.g. xl/tables/table1.xml. */
  part: string;
  name: string;
  start: { col: number; row: number };
  end: { col: number; row: number };
  hasHeader: boolean;
}

/** The Excel tables (list objects) of one sheet. */
function sheetTables(
  part: string,
  read: (name: string) => string | undefined,
): SheetTable[] {
  const dir = part.slice(0, part.lastIndexOf("/") + 1);
  const rels = read(`${dir}_rels/${part.slice(dir.length)}.rels`) ?? "";
  const tables: SheetTable[] = [];
  for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    if (!/\/table$/.test(attr(m[0], "Type") ?? "")) continue;
    const target = attr(m[0], "Target");
    if (!target) continue;
    const at = relTarget(dir, target);
    const tag = read(at) && /<table\b[^>]*>/.exec(read(at)!)?.[0];
    if (!tag) continue;
    const [from, to] = (attr(tag, "ref") ?? "").split(":");
    const start = cellPos(from ?? "");
    const end = cellPos(to ?? from ?? "");
    if (!start || !end) continue;
    tables.push({
      part: at,
      name: attr(tag, "displayName") ?? attr(tag, "name") ?? at,
      start,
      end,
      hasHeader: attr(tag, "headerRowCount") !== "0",
    });
  }
  return tables;
}

/**
 * Excel refuses to open a workbook whose table header cell differs from the
 * column name in the table part, so a changed header cell renames the column.
 */
function renameTableColumns(
  tables: SheetTable[],
  sheetChanges: CellChange[],
  read: (name: string) => string | undefined,
  updated: Map<string, string | Buffer>,
  renamed: ColumnRename[],
): void {
  for (const t of tables) {
    if (!t.hasHeader) continue;
    const names = new Map<number, string>();
    for (const c of sheetChanges) {
      const p = cellPos(c.cell);
      if (
        p &&
        p.row === t.start.row &&
        p.col >= t.start.col &&
        p.col <= t.end.col
      )
        names.set(p.col - t.start.col, c.after);
    }
    if (names.size === 0) continue;
    const xml = read(t.part)!;
    let i = 0;
    const columns: string[] = [];
    const next = xml.replace(/<tableColumn\b[^>]*>/g, (col) => {
      const idx = i++;
      const before = attr(col, "name") ?? "";
      const after = names.get(idx);
      if (after === undefined || after === before) {
        columns.push(before);
        return col;
      }
      if (after.trim() === "")
        throw new XlsxError(
          `this would empty the header of column '${before}' in table '${t.name}'; Excel needs a name there`,
        );
      if (becomesFormula(before, after))
        throw new XlsxError(
          `this would turn the header of column '${before}' in table '${t.name}' into a formula; Excel needs text there`,
        );
      columns.push(after);
      renamed.push({ table: t.name, before, after });
      return col.replace(
        /\sname="[^"]*"/,
        () => ` name="${escapeAttr(after)}"`,
      );
    });
    const keys = columns.map((n) => n.toLowerCase());
    if (new Set(keys).size !== keys.length)
      throw new XlsxError(
        `this would give two columns of table '${t.name}' the same header; Excel needs unique column names`,
      );
    if (next !== xml) updated.set(t.part, next);
  }
}

const FOLLOWS = "follows the renamed table column";

/**
 * Rewrite every structured reference to a renamed column, as Excel does when
 * a header changes: cell formulas, defined names, and the calculated-column
 * and totals formulas in the table parts. Returns the new workbook.xml text.
 */
function followRenames(
  renamed: ColumnRename[],
  sheets: Array<{ name: string; part: string; tables: SheetTable[] }>,
  workbook: string,
  read: (name: string) => string | undefined,
  updated: Map<string, string | Buffer>,
  changes: CellChange[],
  replace: Replacer,
): string {
  const text = (p: string) => {
    const u = updated.get(p);
    return typeof u === "string" ? u : read(p);
  };
  const report = (
    sheet: string,
    cell: string,
    before: string,
    after: string,
  ) => {
    const earlier = changes.find(
      (c) => c.sheet === sheet && c.cell === cell && c.kind === "formula",
    );
    if (earlier) earlier.after = after;
    else
      changes.push({
        sheet,
        cell,
        kind: "formula",
        before,
        after,
        note: FOLLOWS,
      });
  };
  for (const { name: sheet, part, tables } of sheets) {
    const xml = text(part);
    if (xml === undefined) continue;
    // The formulas as they were before this edit, by cell.
    const original = new Map<string, string>();
    for (const m of (read(part) ?? "").matchAll(CELL_RE)) {
      if (m[2] === undefined) continue;
      const { ref, f } = cellParts(m[1]!, m[2]);
      if (ref && f?.text !== undefined) original.set(ref, decodeXml(f.text));
    }
    const next = xml.replace(CELL_RE, (whole, head: string, raw?: string) => {
      if (raw === undefined) return whole;
      const { ref, f } = cellParts(head, raw);
      if (!f || f.text === undefined) return whole;
      const p = cellPos(ref ?? "");
      const home = p
        ? tables.find(
            (t) =>
              p.row >= t.start.row &&
              p.row <= t.end.row &&
              p.col >= t.start.col &&
              p.col <= t.end.col,
          )?.name
        : undefined;
      const stored = decodeXml(f.text);
      const orig = original.get(ref ?? "") ?? stored;
      // Start again from the original formula: the replacements run on
      // everything but the references to renamed columns, which are
      // rewritten once, escaped as Excel needs them (Sales[Net '#1]).
      const held: string[] = [];
      const masked = renameStructuredRefs(stripXll(orig), renamed, home, held);
      if (held.length === 0) return whole;
      let after = replace(masked, "formula");
      held.forEach((g, i) => {
        if (after.split(PLACEHOLDER(i)).length !== 2)
          throw new XlsxError(
            `a replacement changed a reference to a renamed table column in ${sheet}!${ref ?? "?"}; replace the header with scope 'values'`,
          );
        after = after.replace(PLACEHOLDER(i), () => g);
      });
      const out = addXll(after, xllNames(orig));
      if (out === stored) return whole;
      report(sheet, ref ?? "?", stripXll(orig), after);
      return whole.replace(f.match, () => `${f.open}>${escapeXml(out)}</f>`);
    });
    if (next !== xml) updated.set(part, next);
    for (const t of tables) {
      const txml = text(t.part)!;
      const tnext = txml.replace(
        /(<(calculatedColumnFormula|totalsRowFormula)\b[^>]*>)([\s\S]*?)(<\/\2>)/g,
        (whole, open: string, _tag: string, body: string, close: string) => {
          const stored = decodeXml(body);
          const out = renameStructuredRefs(stored, renamed, t.name);
          if (out === stored) return whole;
          report(sheet, `table ${t.name}`, stored, out);
          return `${open}${escapeXml(out)}${close}`;
        },
      );
      if (tnext !== txml) updated.set(t.part, tnext);
    }
  }
  return workbook.replace(
    /(<definedName\b([^>]*)>)([\s\S]*?)(<\/definedName>)/g,
    (whole, open: string, attrs: string, body: string, close: string) => {
      const stored = decodeXml(body);
      const out = renameStructuredRefs(stored, renamed);
      if (out === stored) return whole;
      report("(workbook)", attr(`<x${attrs}>`, "name") ?? "?", stored, out);
      return `${open}${escapeXml(out)}${close}`;
    },
  );
}

/** Ask Excel to recalculate on open: edited formulas carry stale cached results. */
function withFullCalcOnLoad(workbook: string): string {
  const calc = /<calcPr\b[^>]*>/.exec(workbook);
  if (calc) {
    const tag = calc[0]
      .replace(/\sfullCalcOnLoad=("[^"]*"|'[^']*')/, "")
      .replace(/^<calcPr\b/, '<calcPr fullCalcOnLoad="1"');
    return workbook.replace(calc[0], () => tag);
  }
  // calcPr follows sheets, functionGroups, externalReferences and definedNames
  // in the schema's fixed element order.
  let at = -1;
  for (const re of [
    /<\/sheets>/,
    /<\/functionGroups>|<functionGroups\/>/,
    /<\/externalReferences>/,
    /<\/definedNames>|<definedNames\/>/,
  ]) {
    const m = re.exec(workbook);
    if (m) at = Math.max(at, m.index + m[0].length);
  }
  if (at < 0) throw new XlsxError("workbook.xml has no <sheets> element");
  return `${workbook.slice(0, at)}<calcPr fullCalcOnLoad="1"/>${workbook.slice(at)}`;
}

/** Rebuild the archive, copying every entry not in `updated` verbatim. */
function rewriteZip(
  buf: Buffer,
  entries: ZipEntry[],
  eocd: number,
  updated: Map<string, string | Buffer>,
): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const cd = Buffer.from(buf.subarray(e.cdOffset, e.cdOffset + e.cdLength));
    const text = updated.get(e.name);
    if (text === undefined) {
      // Local header, data and an optional data descriptor (flag bit 3).
      let end = e.dataStart + e.compSize;
      if (e.flags & 8) end += buf.readUInt32LE(end) === 0x08074b50 ? 16 : 12;
      parts.push(buf.subarray(e.local, end));
      cd.writeUInt32LE(offset, 42);
      offset += end - e.local;
    } else {
      const raw = typeof text === "string" ? Buffer.from(text, "utf8") : text;
      const data = deflateRawSync(raw);
      const crc = crc32(raw);
      const name = buf.subarray(
        e.cdOffset + 46,
        e.cdOffset + 46 + cd.readUInt16LE(28),
      );
      const flags = e.flags & 0x0800; // keep only the UTF-8 name flag
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0);
      // Deflate needs version 2.0; a formerly stored entry may say 1.0.
      const version = Math.max(cd.readUInt16LE(6), 20);
      lh.writeUInt16LE(version, 4);
      lh.writeUInt16LE(flags, 6);
      lh.writeUInt16LE(8, 8);
      lh.writeUInt32LE(cd.readUInt32LE(12), 10); // mod time + date
      lh.writeUInt32LE(crc, 14);
      lh.writeUInt32LE(data.length, 18);
      lh.writeUInt32LE(raw.length, 22);
      lh.writeUInt16LE(name.length, 26);
      parts.push(lh, name, data);
      cd.writeUInt16LE(version, 6);
      cd.writeUInt16LE(flags, 8);
      cd.writeUInt16LE(8, 10);
      cd.writeUInt32LE(crc, 16);
      cd.writeUInt32LE(data.length, 20);
      cd.writeUInt32LE(raw.length, 24);
      cd.writeUInt32LE(offset, 42);
      offset += 30 + name.length + data.length;
    }
    central.push(cd);
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.from(buf.subarray(eocd));
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cdBuf, end]);
}
