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
// Not touched: defined names, data validation, conditional formats, charts,
// comments. Those hold text too, but they are not cells.
import { crc32, deflateRawSync } from "node:zlib";
import {
  CELL_RE,
  SI_RE,
  XlsxError,
  addXll,
  buttonLabel,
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

export interface CellChange {
  sheet: string;
  /** A1 reference, or the button's caption for kind "button". */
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
  kind: "formula" | "text" | "number",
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
  for (const { name: sheet, part } of sheetParts(
    workbook,
    read("xl/_rels/workbook.xml.rels"),
  )) {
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
      if (type === "s") {
        const hit = sharedChange(Number(v?.text));
        if (hit) changes.push({ sheet, cell, kind: "value", ...hit });
        return whole;
      }
      if (type === "inlineStr") {
        const before = runText(body);
        const after = replace(before, "text");
        if (after === before) return whole;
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
        change("value", before, after);
        return whole.replace(v.match, () => `<v>${escapeXml(after)}</v>`);
      }
      // Booleans, errors and ISO dates are not text a user typed.
      if (type !== undefined && type !== "n") return whole;
      const after = replace(before, "number");
      if (after === before) return whole;
      change("value", before, after);
      if (NUMBER_RE.test(after))
        return whole.replace(v.match, () => `<v>${after}</v>`);
      // A number replaced by text becomes an inline string.
      const newHead = head.replace(/\st="n"/, "") + ' t="inlineStr"';
      return `<c${newHead}>${body.replace(v.match, () => `<is>${textElement(after)}</is>`)}</c>`;
    });
    if (touched) updated.set(part, next);

    const bp = sheetButtons(part, xml, bytes);
    if (!bp) continue;
    let buttonsTouched = false;
    const buttons = bp.buttons.map((b) => ({
      ...b,
      Value: mapButtonText(b.Value, (field, before) => {
        const after = replace(before, "text");
        if (after !== before) {
          buttonsTouched = true;
          changes.push({
            sheet,
            cell: buttonLabel(b),
            kind: "button",
            field,
            before,
            after,
          });
        }
        return after;
      }),
    }));
    if (!buttonsTouched) continue;
    // Rewriting must not change what was not replaced: refuse a list this
    // encoder would not reproduce byte for byte.
    if (!encodeButtons(bp, bp.buttons).equals(bp.raw))
      throw new XlsxError(
        `the action buttons on sheet '${sheet}' are stored in a form this tool cannot rewrite safely`,
      );
    updated.set(bp.part, encodeButtons(bp, buttons));
  }

  if (sstXml !== undefined && sstHit.size > 0) {
    let i = 0;
    updated.set(
      "xl/sharedStrings.xml",
      sstXml.replace(SI_RE, (whole) => {
        const hit = sstHit.get(i++);
        return hit ? `<si>${textElement(hit.after)}</si>` : whole;
      }),
    );
  }
  if (updated.size === 0) return { bytes: buf, changes };
  // Button settings hold no cached results; only a cell edit needs a recalc.
  if (changes.some((c) => c.kind !== "button"))
    updated.set("xl/workbook.xml", withFullCalcOnLoad(workbook));
  return { bytes: rewriteZip(buf, entries, eocd, updated), changes };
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
