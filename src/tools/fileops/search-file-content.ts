import { z } from "zod";
import { compileUserRegex, escapeRegex } from "../../lib/safe-regex.js";
import { mapSettledWithConcurrency } from "../../lib/concurrency.js";
import { readXlsx, resolveRefs, WORKBOOK_RE } from "../../lib/xlsx-scan.js";
import {
  FORMAT_SCHEMA,
  columnsOf,
  payloadResponse,
  renderTable,
} from "../format.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { CONTAINER_SCHEMA } from "./container.js";

const HitSchema = z.object({
  file: z.string(),
  sheet: z.string(),
  cell: z.string().describe("A1 reference, or the button caption"),
  field: z
    .string()
    .nullable()
    .describe("PAfE action-button setting, e.g. TiAction.ServerName"),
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

export const registerSearchFileContent = defineTool({
  name: "tm1_search_file_content",
  description: [
    "Search the cell formulas and values of the Excel workbooks (.xlsx/.xlsm) on the TM1 server and return only the matching cells.",
    "Walks the folder recursively and reads each workbook in server memory; nothing passes through the conversation.",
    "Formulas read as Excel shows them, without `_xll.`. For a formula hit, `refs` holds the cached values of the cells and names it refers to, so DBRW($B$1,…) also matches when $B$1 holds the text.",
    "Values are those cached at the last save. Scope 'values' also covers the settings of PAfE action buttons (server, process, target workbook): such a hit names the button in `cell` and the setting in `field`.",
    ".xls/.xlsb and encrypted workbooks are listed under `skipped`.",
  ],
  annotations: READ_ONLY,
  output: {
    pattern: z.string(),
    scope: z.enum(["formulas", "values", "both"]),
    filesScanned: z.number().int(),
    skipped: z.array(SkippedSchema),
    truncated: z
      .boolean()
      .describe("maxMatches reached; later workbooks were not read"),
    hits: z.array(HitSchema),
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
      .enum(["formulas", "values", "both"])
      .optional()
      .default("both")
      .describe(
        "'formulas': formula text and the values it refers to. 'values': cached cell values and action-button settings. Default 'both'.",
      ),
    path: z
      .string()
      .optional()
      .describe("Folder to search, recursively. Empty = root."),
    maxMatches: z
      .number()
      .int()
      .positive()
      .max(5000)
      .optional()
      .default(500)
      .describe("Stop after this many matching cells (default 500)."),
    ...CONTAINER_SCHEMA,
    ...FORMAT_SCHEMA,
  },
  handler: async (
    { pattern, regex, scope, path, maxMatches, container, format },
    tm1Client,
  ) => {
    const re = regex
      ? compileUserRegex(pattern, "i")
      : new RegExp(escapeRegex(pattern), "i");
    const wantFormulas = scope !== "values";
    const wantValues = scope !== "formulas";
    const all = await tm1Client.files.listDocuments(path, container);
    const docs = all.filter((d) => WORKBOOK_RE.test(d.path));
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
      if (found >= maxMatches) return null; // not read
      const wb = readXlsx(await doc.read());
      const hits: Hit[] = [];
      for (const c of wb.cells) {
        let refs: Record<string, string> = {};
        let match = wantValues && c.value !== null && re.test(c.value);
        if (wantFormulas && c.formula !== null) {
          refs = resolveRefs(c.formula, c.sheet, wb);
          match ||=
            re.test(c.formula) || Object.values(refs).some((v) => re.test(v));
        }
        if (!match) continue;
        // One past the limit is enough to know the result is truncated.
        if (hits.length > maxMatches) break;
        hits.push({
          file: doc.path,
          sheet: c.sheet,
          cell: c.ref,
          field: null,
          range: c.range ?? null,
          formula: c.formula,
          value: c.value,
          refs,
        });
      }
      for (const b of wantValues ? wb.buttons : []) {
        if (hits.length > maxMatches) break;
        if (!re.test(b.value)) continue;
        hits.push({
          file: doc.path,
          sheet: b.sheet,
          cell: b.button,
          field: b.field,
          range: null,
          formula: null,
          value: b.value,
          refs: {},
        });
      }
      found += hits.length;
      return hits;
    });

    const hits: Hit[] = [];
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
        for (const h of r.value) {
          if (hits.length === maxMatches) {
            truncated = true;
            break;
          }
          hits.push(h);
        }
      }
    });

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
