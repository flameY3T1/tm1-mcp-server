import { z } from "zod";
import { compileUserRegex, escapeRegex } from "../../lib/safe-regex.js";
import { mapSettledWithConcurrency } from "../../lib/concurrency.js";
import {
  readXlsx,
  resolveRefs,
  WORKBOOK_RE,
  type XlsxWorkbook,
} from "../../lib/xlsx-scan.js";
import {
  FORMAT_SCHEMA,
  columnsOf,
  payloadResponse,
  renderTable,
} from "../format.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { CONTAINER_SCHEMA } from "./container.js";

/** A backup tm1_replace_in_workbook wrote: `Plan.backup-20261209T183000.xlsm`. */
const BACKUP_RE = /\.backup-\d{8}T\d{6}\.[^./]+$/;

const HitSchema = z.object({
  file: z.string(),
  sheet: z.string(),
  cell: z
    .string()
    .describe(
      "A1 reference; for a button its caption, else the cell it sits in, else its key",
    ),
  field: z
    .string()
    .nullable()
    .describe(
      "PAfE action-button setting, e.g. TiAction.ServerName; 'definedName' for a defined name",
    ),
  range: z.string().nullable().describe("Range a copied formula covers"),
  formula: z.string().nullable(),
  value: z.string().nullable().describe("Cached at last save"),
  refs: z.record(z.string(), z.string()),
});
type Hit = z.infer<typeof HitSchema>;

const SkippedSchema = z.object({
  file: z.string(),
  reason: z.string(),
});

/**
 * The hits of one workbook: cells, then defined names, then button settings.
 * `listed` is false when the hits are only counted; their `refs` then stay
 * empty unless the match needs them.
 */
function* hitsOf(
  wb: XlsxWorkbook,
  file: string,
  re: RegExp,
  scope: "formulas" | "formulaText" | "values" | "both",
  listed: boolean,
): Generator<Hit> {
  const wantFormulas = scope !== "values";
  const wantValues = scope === "values" || scope === "both";
  for (const c of wb.cells) {
    let refs: Record<string, string> = {};
    let match = wantValues && c.value !== null && re.test(c.value);
    if (wantFormulas && c.formula !== null) {
      match ||= re.test(c.formula);
      const viaRefs = scope !== "formulaText";
      // Resolved only to match on them, or to show them with a listed hit.
      if (match ? listed : viaRefs) refs = resolveRefs(c.formula, c.sheet, wb);
      match ||= viaRefs && Object.values(refs).some((v) => re.test(v));
    }
    if (!match) continue;
    yield {
      file,
      sheet: c.sheet,
      cell: c.ref,
      field: null,
      range: c.range ?? null,
      formula: c.formula,
      value: c.value,
      refs,
    };
  }
  // A defined name is a formula without a cell: `cell` holds its name.
  for (const n of wantFormulas ? wb.definedNames : []) {
    // Print areas and filter ranges (_xlnm.*) are Excel's own, not a user's.
    if (n.name.startsWith("_xlnm.")) continue;
    if (!re.test(n.name) && !re.test(n.definition)) continue;
    yield {
      file,
      sheet: n.sheet ?? "(workbook)",
      cell: n.name,
      field: "definedName",
      range: null,
      formula: n.definition,
      value: null,
      refs: {},
    };
  }
  for (const b of wantValues ? wb.buttons : []) {
    if (!re.test(b.value)) continue;
    yield {
      file,
      sheet: b.sheet,
      cell: b.button,
      field: b.field,
      range: null,
      formula: null,
      value: b.value,
      refs: {},
    };
  }
}

export const registerSearchFileContent = defineTool({
  name: "tm1_search_file_content",
  description: [
    "Search the cell formulas and values of the Excel workbooks (.xlsx/.xlsm) on the TM1 server and return only the matching cells.",
    "Walks the folder recursively and reads each workbook in server memory; nothing passes through the conversation.",
    "For a broad pattern start with groupBy='file' (hits per workbook), then search one workbook by giving its path.",
    "Formulas read as Excel shows them, without `_xll.`. For a formula hit, `refs` holds the cached values of the cells and names it refers to, so DBRW($B$1,…) also matches when $B$1 holds the text.",
    "Values are those cached at the last save. Scope 'values' also covers the settings of PAfE action buttons (server, process, target workbook): such a hit names the button in `cell` (its caption, else the cell it sits in) and the setting in `field`.",
    "A defined name that matches by its name or its definition is a hit with `field: 'definedName'`, the name in `cell` and the definition in `formula`.",
    ".xls/.xlsb and encrypted workbooks are listed under `skipped`. Backup copies written by tm1_replace_in_workbook (`.backup-<timestamp>`) are not searched.",
  ],
  annotations: READ_ONLY,
  output: {
    pattern: z.string(),
    scope: z.enum(["formulas", "formulaText", "values", "both"]),
    filesScanned: z.number().int(),
    skipped: z.array(SkippedSchema),
    truncated: z
      .boolean()
      .describe("maxMatches reached; later workbooks were not read"),
    hits: z.array(HitSchema).describe("Empty with groupBy"),
    groups: z
      .array(z.object({ file: z.string(), matchCount: z.number().int() }))
      .optional()
      .describe("Present only with groupBy"),
  },
  input: {
    pattern: z
      .string()
      .min(1)
      .max(2000)
      .describe(
        "Text to find, case-insensitive. Treated as a JavaScript regex when regex=true.",
      ),
    regex: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Interpret `pattern` as a regex. Default false (plain substring).",
      ),
    scope: z
      .enum(["formulas", "formulaText", "values", "both"])
      .optional()
      .default("both")
      .describe(
        "'formulas': formula text and the values it refers to. 'formulaText': formula text only. 'values': cached cell values and action-button settings. Default 'both'.",
      ),
    path: z
      .string()
      .optional()
      .describe(
        "Folder to search, recursively, or one workbook (.xlsx/.xlsm). Empty = root.",
      ),
    maxMatches: z
      .number()
      .int()
      .positive()
      .max(5000)
      .optional()
      .default(50)
      .describe("Stop after this many matching cells (default 50)."),
    groupBy: z
      .enum(["file"])
      .optional()
      .describe(
        "'file': one row per workbook with its number of hits instead of the hits. Reads every workbook; maxMatches does not apply.",
      ),
    ...CONTAINER_SCHEMA,
    ...FORMAT_SCHEMA,
  },
  handler: async (
    { pattern, regex, scope, path, maxMatches, groupBy, container, format },
    tm1Client,
  ) => {
    const limit = groupBy ? Infinity : maxMatches;
    const re = regex
      ? compileUserRegex(pattern, "i")
      : new RegExp(escapeRegex(pattern), "i");
    // One workbook is read directly, without listing its folder; a missing
    // one ends up in `skipped`. A backup named this way is searched, since it
    // was asked for.
    const single = path !== undefined && WORKBOOK_RE.test(path);
    const all = single
      ? [
          {
            path: path.split("/").filter(Boolean).join("/"),
            read: () => tm1Client.files.getContentBytes(path, container),
          },
        ]
      : await tm1Client.files.listDocuments(path, container);
    // A backup sorts before its original and would use up maxMatches first.
    const docs = all.filter(
      (d) => single || (WORKBOOK_RE.test(d.path) && !BACKUP_RE.test(d.path)),
    );
    const skipped = all
      .filter((d) => /\.xls[b]?$/i.test(d.path))
      .map((d) => ({
        file: d.path,
        reason: "legacy .xls/.xlsb format is not supported",
      }));

    // Each workbook is matched as soon as it is read and then dropped, so at
    // most four are held at once; hits stay in file order.
    let found = 0;
    const settled = await mapSettledWithConcurrency(docs, 4, async (doc) => {
      if (found >= limit) return null; // not read
      const wb = readXlsx(await doc.read());
      const hits: Hit[] = [];
      let count = 0;
      for (const h of hitsOf(wb, doc.path, re, scope, !groupBy)) {
        // One past the limit is enough to know the result is truncated.
        if (count > limit) break;
        count++;
        // With groupBy a hit is counted and dropped, so nothing piles up.
        if (!groupBy) hits.push(h);
      }
      found += count;
      return { count, hits };
    });

    const hits: Hit[] = [];
    const groups: Array<{ file: string; matchCount: number }> = [];
    let filesScanned = 0;
    let truncated = false;
    settled.forEach((r, i) => {
      if (r.status === "rejected") {
        skipped.push({
          file: docs[i]!.path,
          reason: (r.reason as Error).message,
        });
      } else if (r.value === null) {
        truncated = true;
      } else {
        filesScanned++;
        if (groupBy) {
          if (r.value.count > 0)
            groups.push({ file: docs[i]!.path, matchCount: r.value.count });
          return;
        }
        for (const h of r.value.hits) {
          if (hits.length === limit) {
            truncated = true;
            break;
          }
          hits.push(h);
        }
      }
    });

    if (groupBy) {
      groups.sort((a, b) => b.matchCount - a.matchCount);
      return payloadResponse(
        { pattern, scope, filesScanned, skipped, truncated, hits, groups },
        format,
        (p) =>
          `## Workbook search: ${p.pattern} (${p.filesScanned} workbooks, ${p.skipped.length} skipped)\n\n` +
          renderTable(
            p.groups,
            columnsOf<(typeof groups)[number]>(["file", "matchCount"]),
          ),
      );
    }
    const payload = { pattern, scope, filesScanned, skipped, truncated, hits };
    const columns = columnsOf<Hit>([
      "file",
      "sheet",
      { header: "cell", get: (h) => h.range ?? h.cell },
      { header: "field", get: (h) => h.field ?? "" },
      { header: "formula", get: (h) => (h.formula ? `=${h.formula}` : "") },
      { header: "value", get: (h) => h.value ?? "" },
      {
        header: "refs",
        get: (h) =>
          Object.entries(h.refs)
            .map(([k, v]) => `${k}=${v}`)
            .join("  "),
      },
    ]);
    return payloadResponse(
      payload,
      format,
      (p) =>
        `## Workbook search: ${p.pattern} (${p.filesScanned} workbooks, ${p.skipped.length} skipped)\n\n` +
        `${p.hits.length} hits${p.truncated ? " · truncated at maxMatches" : ""}\n\n` +
        renderTable(p.hits, columns),
    );
  },
});
