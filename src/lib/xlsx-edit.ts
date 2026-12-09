// Replace text in the cells of an .xlsx/.xlsm workbook, in place.
//
// Only the parts that change are rewritten: the sheets whose cells change,
// the shared-string table when a shared string changes, and workbook.xml to
// make Excel recalculate on open (the cached results of an edited formula are
// stale). Every other ZIP entry — styles, VBA project, custom XML, pivot
// caches — is copied byte for byte, headers included. The VBA signature
// covers only the VBA project, so an .xlsm keeps it.
//
// Not touched: defined names, data validation, conditional formats, charts,
// comments. Those hold text too, but they are not cells.
import { crc32, deflateRawSync } from "node:zlib";
import {
  XlsxError,
  attr,
  decodeXml,
  entryBytes,
  listZip,
  runText,
  sheetParts,
  type ZipEntry,
} from "./xlsx-scan.js";

export interface CellChange {
  sheet: string;
  cell: string;
  kind: "formula" | "value";
  before: string;
  after: string;
  /** Set when the edit lost something besides the replaced text. */
  note?: string;
}

/** Returns the new text, or the same string when nothing matches. */
export type Replacer = (text: string, kind: "formula" | "value") => string;

const escapeXml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const textElement = (s: string) =>
  `<t xml:space="preserve">${escapeXml(s)}</t>`;

const NUMBER_RE = /^-?\d+(?:\.\d+)?(?:E[+-]?\d+)?$/i;
const RICH_NOTE = "rich-text formatting of this text was removed";

export function replaceInXlsx(
  buf: Buffer,
  replace: Replacer,
): { bytes: Buffer; changes: CellChange[] } {
  const { entries, eocd } = listZip(buf);
  const byName = new Map(entries.map((e) => [e.name, e]));
  const read = (name: string) => {
    const e = byName.get(name);
    return e && entryBytes(buf, e)?.toString("utf8");
  };
  const workbook = read("xl/workbook.xml");
  if (workbook === undefined)
    throw new XlsxError("no xl/workbook.xml in archive");
  const updated = new Map<string, string>();

  // Every String.replace below takes a function: formulas are full of "$",
  // which a replacement string would read as a pattern ("$&", "$'").
  // Shared strings: one entry can back many cells, so it is edited once and
  // every cell pointing at it is reported.
  const sstXml = read("xl/sharedStrings.xml");
  const sstNew = new Map<
    number,
    { before: string; after: string; rich: boolean }
  >();
  if (sstXml !== undefined) {
    let i = 0;
    const next = sstXml.replace(
      /<si>([\s\S]*?)<\/si>|<si\/>/g,
      (whole, inner?: string) => {
        const idx = i++;
        const before = inner === undefined ? "" : runText(inner);
        const after = replace(before, "value");
        if (after === before) return whole;
        sstNew.set(idx, { before, after, rich: /<r>/.test(inner ?? "") });
        return `<si>${textElement(after)}</si>`;
      },
    );
    if (sstNew.size > 0) updated.set("xl/sharedStrings.xml", next);
  }

  const changes: CellChange[] = [];
  for (const { name: sheet, part } of sheetParts(
    workbook,
    read("xl/_rels/workbook.xml.rels"),
  )) {
    const xml = read(part);
    if (xml === undefined) continue;
    let touched = false;
    const next = xml.replace(
      /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g,
      (whole, head: string, body?: string) => {
        if (body === undefined) return whole;
        const cell = attr(head, "r") ?? "?";
        const type = attr(head, "t");
        const f = /(<f\b[^>]*?>)([\s\S]*?)(<\/f>)/.exec(body);
        if (f) {
          const before = decodeXml(f[2]!);
          const after = replace(before, "formula");
          if (after === before) return whole;
          touched = true;
          changes.push({ sheet, cell, kind: "formula", before, after });
          return whole.replace(f[0], () => `${f[1]}${escapeXml(after)}${f[3]}`);
        }
        if (/<f\b/.test(body)) return whole; // follower of a shared formula
        if (type === "s") {
          const idx = Number(/<v>(\d+)<\/v>/.exec(body)?.[1]);
          const hit = sstNew.get(idx);
          if (hit) {
            changes.push({
              sheet,
              cell,
              kind: "value",
              before: hit.before,
              after: hit.after,
              ...(hit.rich ? { note: RICH_NOTE } : {}),
            });
          }
          return whole;
        }
        if (type === "inlineStr") {
          const before = runText(body);
          const after = replace(before, "value");
          if (after === before) return whole;
          touched = true;
          changes.push({
            sheet,
            cell,
            kind: "value",
            before,
            after,
            ...(/<r>/.test(body) ? { note: RICH_NOTE } : {}),
          });
          return whole.replace(
            /<is>[\s\S]*<\/is>/,
            () => `<is>${textElement(after)}</is>`,
          );
        }
        const v = /<v>([\s\S]*?)<\/v>/.exec(body);
        // Numbers only: booleans, errors and cached formula strings are not text a user typed.
        if (!v || (type !== undefined && type !== "n")) return whole;
        const before = decodeXml(v[1]!);
        const after = replace(before, "value");
        if (after === before) return whole;
        touched = true;
        changes.push({ sheet, cell, kind: "value", before, after });
        if (NUMBER_RE.test(after))
          return whole.replace(v[0], () => `<v>${after}</v>`);
        // A number replaced by text becomes an inline string.
        const newHead = head.replace(/\st="n"/, "") + ' t="inlineStr"';
        return `<c${newHead}>${body.replace(v[0], () => `<is>${textElement(after)}</is>`)}</c>`;
      },
    );
    if (touched) updated.set(part, next);
  }

  if (updated.size > 0) {
    updated.set("xl/workbook.xml", withFullCalcOnLoad(workbook));
  }
  if (updated.size === 0) return { bytes: buf, changes };
  return { bytes: rewriteZip(buf, entries, eocd, updated), changes };
}

/** Ask Excel to recalculate on open: edited formulas carry stale cached results. */
function withFullCalcOnLoad(workbook: string): string {
  const calc = /<calcPr\b[^>]*?(\/?)>/.exec(workbook);
  if (calc) {
    if (/\sfullCalcOnLoad=/.test(calc[0])) {
      return workbook.replace(
        calc[0],
        calc[0].replace(/\sfullCalcOnLoad="[^"]*"/, ' fullCalcOnLoad="1"'),
      );
    }
    return workbook.replace(
      calc[0],
      calc[0].replace(/^<calcPr\b/, '<calcPr fullCalcOnLoad="1"'),
    );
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
  updated: Map<string, string>,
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
      const raw = Buffer.from(text, "utf8");
      const data = deflateRawSync(raw);
      const name = buf.subarray(
        e.cdOffset + 46,
        e.cdOffset + 46 + cd.readUInt16LE(28),
      );
      const flags = e.flags & 0x0800; // keep only the UTF-8 name flag
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0);
      lh.writeUInt16LE(cd.readUInt16LE(6), 4); // version needed
      lh.writeUInt16LE(flags, 6);
      lh.writeUInt16LE(8, 8);
      lh.writeUInt32LE(cd.readUInt32LE(12), 10); // mod time + date
      lh.writeUInt32LE(crc32(raw), 14);
      lh.writeUInt32LE(data.length, 18);
      lh.writeUInt32LE(raw.length, 22);
      lh.writeUInt16LE(name.length, 26);
      parts.push(lh, name, data);
      cd.writeUInt16LE(flags, 8);
      cd.writeUInt16LE(8, 10);
      cd.writeUInt32LE(crc32(raw), 16);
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
