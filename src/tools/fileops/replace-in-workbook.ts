import { z } from "zod";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { compileUserRegex, escapeRegex } from "../../lib/safe-regex.js";
import { readXlsx, stripXll, WORKBOOK_RE } from "../../lib/xlsx-scan.js";
import { replaceInXlsx, type Replacer } from "../../lib/xlsx-edit.js";
import { requireConfirm } from "../confirm.js";
import { withToolHint } from "../error-format.js";
import { actionResponse } from "../format.js";
import { DESTRUCTIVE } from "../annotations.js";
import { defineTool } from "../define-tool.js";
import { CONTAINER_SCHEMA } from "./container.js";

const LISTED_CHANGES = 50;

/** `Reports/Plan.xlsm` → `Reports/Plan.backup-20261209T183000.xlsm` */
function backupName(path: string, now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").slice(0, 15);
  return path.replace(/(\.[^./]+)$/, `.backup-${stamp}$1`);
}

const ChangeSchema = z.object({
  sheet: z.string(),
  cell: z
    .string()
    .describe(
      "A1 reference; for a button its caption, else the cell it sits in, else its key",
    ),
  kind: z.enum(["formula", "value", "button"]),
  field: z.string().optional().describe("Action-button setting"),
  before: z.string(),
  after: z.string(),
  note: z
    .string()
    .optional()
    .describe(
      "What else the edit did or lost; also marks a button no shape calls",
    ),
});

export const registerReplaceInWorkbook = defineTool({
  name: "tm1_replace_in_workbook",
  description: [
    "Find and replace text in the cells of one Excel workbook (.xlsx/.xlsm) on the TM1 server, in formulas and/or values.",
    "`replacements` are applied in order, in one write. dryRun (default) lists each cell it would change, before and after.",
    "saveAs writes a new file; without it the original is replaced after a backup copy.",
    "Formulas match as Excel shows them; on write the `_xll.` prefix goes back on PAfE functions and on add-in functions the cell already used.",
    "Numbers are replaced only when `find` matches the whole number.",
    "A constant whose new text starts with `=` becomes a formula, as when typed into Excel.",
    "Scope 'values' also covers the text settings of PAfE action buttons (server, process, parameters, target workbook). Scope 'buttons' leaves the cells alone. A button is named by its caption, else by the cell it sits in. A TI button's server name replaced by a reference (`=Name`) also gets its use-reference switch turned on.",
    "Macros and untouched parts stay byte-identical; Excel recalculates on open. Defined names, data validation, charts and comments are not searched.",
    "A changed Excel-table header renames its table column, and every structured reference to it (Table[Column]) follows, as in Excel, also in defined names; those formulas are listed too.",
    "Find the cells first with tm1_search_file_content.",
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
    changesByKind: z.object({
      formula: z.number().int(),
      value: z.number().int(),
      button: z.number().int(),
    }),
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
      .enum(["formulas", "values", "buttons", "both"])
      .optional()
      .default("both")
      .describe(
        "'formulas': formula text. 'values': constant cell values and action-button settings. 'buttons': action-button settings only, no cell. Default 'both'.",
      ),
    wholeCell: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Values only: replace a value or button setting only when `find` is all of it (so 1000 does not hit 10000).",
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
    // The bytes keep their package type, and Excel refuses an .xlsm package named .xlsx.
    const ext = (n: string) => n.slice(-5).toLowerCase();
    if (ext(target) !== ext(fileName)) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message: `saveAs '${target}' must keep the extension of '${fileName}'`,
      });
    }
    // The confirm check comes before any read, so a write call never runs on a
    // mistyped target.
    if (!dryRun) requireConfirm(confirm ?? "", target, "file");

    const flags = caseSensitive ? "g" : "gi";
    const whole = (body: string) => `^(?:${body})$`;
    // Only a regex replacement expands $1…; a literal one is taken as is.
    const sub = (body: string, to: string) => {
      const re = compileUserRegex(body, flags);
      return regex
        ? (t: string) => t.replace(re, to)
        : (t: string) => t.replace(re, () => to);
    };
    // Compiled once per call, before any read: a bad pattern fails fast.
    const steps = replacements.map(({ find, replace }) => {
      // Values are matched as typed: only formulas hide the `_xll.` prefix.
      const body = regex ? find : escapeRegex(find);
      const text = sub(wholeCell ? whole(body) : body, replace);
      return {
        formula: regex
          ? sub(find, replace)
          : sub(escapeRegex(stripXll(find)), stripXll(replace)),
        text,
        button: text,
        number: sub(whole(body), replace),
      };
    });
    const cells = scope === "values" || scope === "both";
    const inScope = {
      formula: scope === "formulas" || scope === "both",
      text: cells,
      number: cells,
      button: cells || scope === "buttons",
    };
    const replacer: Replacer = (text, kind) =>
      inScope[kind] ? steps.reduce((t, step) => step[kind](t), text) : text;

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
      changesByKind: {
        formula: changes.filter((c) => c.kind === "formula").length,
        value: changes.filter((c) => c.kind === "value").length,
        button: changes.filter((c) => c.kind === "button").length,
      },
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
      const name = backupName(fileName, new Date());
      // The 'files' container replaces silently, so a second run within the
      // same second would overwrite the backup holding the real original.
      if (await tm1Client.files.exists(name, container)) {
        throw new TM1Error({
          code: TM1ErrorCode.CONFLICT,
          message: `Backup '${name}' already exists — refusing to overwrite it`,
          hint: "Retry in a second.",
        });
      }
      await tm1Client.files.upload(name, original, container, false);
      result.backup = name;
    }
    const up = await tm1Client.files.uploadVerified(target, bytes, container);
    result.written = true;
    result.verified = up.verified;
    return actionResponse(result);
  },
});
