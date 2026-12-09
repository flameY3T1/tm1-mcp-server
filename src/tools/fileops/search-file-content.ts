import { z } from "zod";
import { compileUserRegex } from "../../lib/safe-regex.js";
import { mapSettledWithConcurrency } from "../../lib/concurrency.js";
import { readXlsx, resolveRefs } from "../../lib/xlsx-scan.js";
import { PAGINATION_SCHEMA, paginate } from "../pagination.js";
import { FORMAT_SCHEMA, wrappedPageResponse, columnsOf } from "../format.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { CONTAINER_SCHEMA } from "./container.js";
import { pageShapeFor } from "../schemas/common.js";

const WORKBOOK_RE = /\.xls[xm]$/i;

const HitSchema = z.object({
  file: z.string(),
  sheet: z.string(),
  cell: z.string(),
  range: z.string().nullable().describe("Range a copied formula covers"),
  formula: z.string().nullable(),
  value: z.string().nullable().describe("Cached at last save"),
  refs: z.record(z.string(), z.string()),
});

const SkippedSchema = z.object({
  file: z.string(),
  reason: z.string(),
});

export const registerSearchFileContent = defineTool({
  name: "tm1_search_file_content",
  description: [
    "Search inside the Excel workbooks (.xlsx/.xlsm) stored on the TM1 server — cell formulas and cell values — and return only the matching cells.",
    "Walks the folder recursively, reads each workbook in the MCP server's memory; no file is written and no bytes pass through the conversation.",
    "For a formula hit, `refs` holds the cached values of the cells and defined names it refers to, so DBRW($B$1,…) also matches when $B$1 holds the search text.",
    "Values are those Excel cached at the last save — nothing is recalculated. Legacy .xls/.xlsb and encrypted workbooks are reported under `skipped`.",
    "Use container='applications' for workbooks uploaded through PAW/PAfE.",
  ],
  annotations: READ_ONLY,
  output: {
    pattern: z.string(),
    scope: z.enum(["formulas", "values", "both"]),
    filesScanned: z.number().int(),
    skipped: z.array(SkippedSchema),
    truncated: z.boolean(),
    ...pageShapeFor(HitSchema),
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
        "'formulas': formula text and the values it refers to. 'values': cached cell values. Default 'both'.",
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
    ...PAGINATION_SCHEMA,
    ...FORMAT_SCHEMA,
  },
  handler: async (
    {
      pattern,
      regex,
      scope,
      path,
      maxMatches,
      container,
      limit,
      offset,
      fetchAll,
      format,
    },
    tm1Client,
  ) => {
    const re = regex
      ? compileUserRegex(pattern, "i")
      : new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    const files = (await tm1Client.files.listDocuments(path, container)).filter(
      (f) => WORKBOOK_RE.test(f),
    );

    type Hit = z.infer<typeof HitSchema>;
    const hits: Hit[] = [];
    const skipped: Array<{ file: string; reason: string }> = [];
    let truncated = false;
    let filesScanned = 0;

    // shortcut: each read re-resolves its path (one listing per folder level); fine for tens of workbooks, cache the walk if hundreds get slow.
    const settled = await mapSettledWithConcurrency(files, 4, async (file) =>
      readXlsx(await tm1Client.files.getContentBytes(file, container)),
    );
    settled.forEach((r, i) => {
      const file = files[i]!;
      if (r.status === "rejected") {
        skipped.push({ file, reason: (r.reason as Error).message });
        return;
      }
      filesScanned++;
      const wb = r.value;
      const bySheet = new Map<string, Map<string, string | null>>();
      for (const c of wb.cells) {
        const key = c.sheet.toLowerCase();
        if (!bySheet.has(key)) bySheet.set(key, new Map());
        bySheet.get(key)!.set(c.ref, c.value);
      }
      const lookup = (sheet: string, ref: string) =>
        bySheet.get(sheet.toLowerCase())?.get(ref);
      for (const c of wb.cells) {
        if (hits.length >= maxMatches) {
          truncated = true;
          return;
        }
        const refs =
          c.formula !== null ? resolveRefs(c.formula, c.sheet, wb, lookup) : {};
        const inFormula =
          c.formula !== null &&
          (re.test(c.formula) || Object.values(refs).some((v) => re.test(v)));
        const inValue = c.value !== null && re.test(c.value);
        const match =
          scope === "formulas"
            ? inFormula
            : scope === "values"
              ? inValue
              : inFormula || inValue;
        if (match) {
          hits.push({
            file,
            sheet: c.sheet,
            cell: c.ref,
            range: c.range ?? null,
            formula: c.formula,
            value: c.value,
            refs,
          });
        }
      }
    });

    const page = paginate(hits, limit, offset, fetchAll);
    const wrapper = {
      pattern,
      scope,
      filesScanned,
      skipped,
      truncated,
      ...page,
    };
    const columns = columnsOf<Hit>([
      "file",
      "sheet",
      { header: "cell", get: (h) => h.range ?? h.cell },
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
    return wrappedPageResponse(wrapper, page, format, {
      title: `Workbook search: ${pattern} (${filesScanned} workbooks, ${skipped.length} skipped)`,
      columns,
    });
  },
});
