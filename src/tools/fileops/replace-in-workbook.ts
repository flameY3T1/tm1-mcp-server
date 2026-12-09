import { createHash } from "node:crypto";
import { z } from "zod";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { compileUserRegex } from "../../lib/safe-regex.js";
import { readXlsx } from "../../lib/xlsx-scan.js";
import { replaceInXlsx, type Replacer } from "../../lib/xlsx-edit.js";
import { requireConfirm } from "../confirm.js";
import { withToolHint } from "../error-format.js";
import { actionResponse } from "../format.js";
import { DESTRUCTIVE } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { CONTAINER_SCHEMA } from "./container.js";

const WORKBOOK_RE = /\.xls[xm]$/i;
const LISTED_CHANGES = 200;

// PAfE worksheet functions. Excel stores them as `_xll.NAME(`; written without
// the prefix, the cell shows #NAME? after opening. Explicit DB* names only:
// Excel has native functions starting with DB (DB, DBCS).
const PAFE_FN_RE =
  /(?<![\w.])(TM1[A-Z0-9_]*|DBRW|DBRA|DBR|DBSS|DBSW|DBSA|DBS|SUBNM|SUBSIZ|ELPAR|ELCOMPN|ELCOMP|ELISANC|ELISCOMP|ELISPAR|ELLEV|ELWEIGHT|ELCOUNT|DIMIX|DIMNM|DIMSIZ|ATTRN|ATTRS|DFRST|DNEXT|DNLEV|DTYPE|VIEW)\(/gi;
const withXll = (s: string) =>
  s.replace(PAFE_FN_RE, (_m, fn: string) => `_xll.${fn}(`);

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** `Reports/Plan.xlsm` → `Reports/Plan.backup-20261209T183000.xlsm` */
function backupName(path: string, now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").slice(0, 15);
  return path.replace(/(\.[^./]+)$/, `.backup-${stamp}$1`);
}

const ChangeSchema = z.object({
  sheet: z.string(),
  cell: z.string(),
  kind: z.enum(["formula", "value"]),
  before: z.string(),
  after: z.string(),
  note: z.string().optional(),
});

export const registerReplaceInWorkbook = defineTool({
  name: "tm1_replace_in_workbook",
  description: [
    "Find and replace text in the cells of one Excel workbook (.xlsx/.xlsm) stored on the TM1 server — formulas and/or cell values — and save it as a new file or over the original.",
    "`replacements` is a list of {find, replace} pairs applied in order to each cell, all in one write; a cell is reported once, with its original and final text.",
    "dryRun (default true) only lists every cell it would change, before and after. Nothing is written until dryRun=false with confirm=<target file name>.",
    "saveAs writes a new file next to the original and refuses an existing name. Without saveAs the original is replaced, after a backup copy (<name>.backup-<timestamp>.<ext>) unless backup=false.",
    "In formulas, PAfE functions written without the `_xll.` prefix Excel stores (TM1USER(, DBRW(, TM1PRIMARYDBNAME(, …) get it added in `find` and `replace`, so find='TM1USER(\"Srv\")' matches what the file holds.",
    "Only the changed sheets are rewritten; macros, styles and everything else stay byte-identical. Excel recalculates on open. Defined names, data validation, charts and comments are not searched.",
    "Use tm1_search_file_content first to see where the text occurs.",
  ],
  annotations: DESTRUCTIVE,
  output: {
    fileName: z.string(),
    target: z.string(),
    dryRun: z.boolean(),
    written: z.boolean(),
    backup: z.string().nullable(),
    verified: z
      .boolean()
      .nullable()
      .describe("Read-back matched what was sent"),
    changeCount: z.number().int(),
    changes: z.array(ChangeSchema).describe(`First ${LISTED_CHANGES} changes`),
  },
  input: {
    fileName: z
      .string()
      .min(1)
      .describe("Workbook to edit (path in the container)."),
    replacements: z
      .array(
        z.object({
          find: z
            .string()
            .min(1)
            .max(2000)
            .describe("Text to find. A JavaScript regex when regex=true."),
          replace: z
            .string()
            .max(2000)
            .describe("Replacement. With regex=true, $1… refer to groups."),
        }),
      )
      .min(1)
      .max(50)
      .describe(
        "Pairs applied in this order; each sees the result of the previous one.",
      ),
    regex: z.boolean().optional().default(false),
    caseSensitive: z.boolean().optional().default(false),
    scope: z
      .enum(["formulas", "values", "both"])
      .optional()
      .default("both")
      .describe(
        "'formulas': formula text. 'values': constant cell values. Default 'both'.",
      ),
    wholeCell: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Values only: replace a value only when `find` is the whole cell (so 1000 does not hit 10000).",
      ),
    saveAs: z
      .string()
      .optional()
      .describe(
        "Save the result as this new file instead of replacing the original.",
      ),
    backup: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "When replacing the original: upload a backup copy first. Default true.",
      ),
    dryRun: z.boolean().optional().default(true),
    confirm: z
      .string()
      .optional()
      .describe(
        "Required with dryRun=false: the target file name verbatim (saveAs, else fileName).",
      ),
    ...CONTAINER_SCHEMA,
  },
  handler: async (
    {
      fileName,
      replacements,
      regex,
      caseSensitive,
      scope,
      wholeCell,
      saveAs,
      backup,
      dryRun,
      confirm,
      container,
    },
    tm1Client,
  ) => {
    const target = saveAs ?? fileName;
    for (const name of [fileName, target]) {
      if (!WORKBOOK_RE.test(name)) {
        throw new TM1Error({
          code: TM1ErrorCode.VALIDATION_ERROR,
          message: `'${name}' is not an .xlsx or .xlsm workbook`,
        });
      }
    }
    // The confirm check comes before any read, so a write call never runs on a
    // mistyped target.
    if (!dryRun) requireConfirm(confirm ?? "", target, "file");

    const flags = caseSensitive ? "g" : "gi";
    const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const build = (f: string) => {
      const body = regex ? f : escape(f);
      return compileUserRegex(wholeCell ? `^(?:${body})$` : body, flags);
    };
    // Compiled once per call, before any read: a bad pattern fails fast.
    const steps = replacements.map(({ find, replace }) => ({
      // wholeCell is for values; a formula is matched anywhere in its text.
      reFormula: regex
        ? compileUserRegex(find, flags)
        : new RegExp(escape(withXll(find)), flags),
      reValue: build(find),
      formulaReplacement: regex ? replace : withXll(replace),
      replace,
    }));
    const replacer: Replacer = (text, kind) => {
      if (kind === "formula" ? scope === "values" : scope === "formulas")
        return text;
      return steps.reduce((t, s) => {
        const re = kind === "formula" ? s.reFormula : s.reValue;
        const to = kind === "formula" ? s.formulaReplacement : s.replace;
        return regex ? t.replace(re, to) : t.replace(re, () => to);
      }, text);
    };

    const original = await withToolHint(
      tm1Client.files.getContentBytes(fileName, container),
      "Verify the path with tm1_search_file_content or tm1_list_files.",
    );
    const { bytes, changes } = replaceInXlsx(original, replacer);
    // Never upload an archive that does not read back as a workbook.
    if (changes.length > 0) readXlsx(bytes);

    const result = {
      fileName,
      target,
      dryRun,
      written: false,
      backup: null as string | null,
      verified: null as boolean | null,
      changeCount: changes.length,
      changes: changes.slice(0, LISTED_CHANGES),
    };
    if (dryRun || changes.length === 0) return actionResponse(result);

    if (saveAs !== undefined) {
      if (await tm1Client.files.exists(saveAs, container)) {
        throw new TM1Error({
          code: TM1ErrorCode.CONFLICT,
          message: `'${saveAs}' already exists — saveAs only creates a new file`,
          hint: "Pick another name, or omit saveAs to replace the original (with a backup).",
        });
      }
    } else if (backup) {
      result.backup = backupName(fileName, new Date());
      await tm1Client.files.upload(result.backup, original, container, false);
    }
    await tm1Client.files.upload(target, bytes, container, true);
    result.written = true;
    result.verified = await tm1Client.files
      .getContentBytes(target, container)
      .then((back) => sha256(back) === sha256(bytes))
      .catch(() => false);
    return actionResponse(result);
  },
});
