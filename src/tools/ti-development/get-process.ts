import { z } from "zod";
import { commentStats, stripCommentBlocks } from "../../lib/strip-comments.js";
import { maskCode, resolveMaskSecrets, MASK } from "../../lib/mask-secrets.js";
import { GetProcessResultSchema } from "../schemas/items.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";

const TABS = ["prolog", "metadata", "data", "epilog"] as const;
const HEAVY_MIN_LINES = 20;
const HEAVY_RATIO = 0.4;

export const registerGetProcess = defineTool({
  name: "tm1_get_process",
  description: [
    "Native full read of a TI process, the read-twin of tm1_upsert_process: code tabs, parameters, variables (plus ignored datasource columns), datasource and the HasSecurityAccess flag.",
    "Field names match upsert_process, so the result can be fed back. Each part has an include flag (default true).",
    "For Git, use tm1_export_process_to_git.",
  ],
  annotations: READ_ONLY,
  output: GetProcessResultSchema,
  input: {
    processName: z.string().describe("Name of the TI process"),
    includeCode: z
      .boolean()
      .optional()
      .default(true)
      .describe("Include the four code tabs (default true)."),
    includeParameters: z
      .boolean()
      .optional()
      .default(true)
      .describe("Include parameters (default true)."),
    includeVariables: z
      .boolean()
      .optional()
      .default(true)
      .describe("Include variables (default true)."),
    includeDataSource: z
      .boolean()
      .optional()
      .default(true)
      .describe("Include the datasource config (default true)."),
    includeSecurityAccess: z
      .boolean()
      .optional()
      .default(true)
      .describe("Include the HasSecurityAccess elevation flag (default true)."),
    maskSecrets: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "Mask credential literals (ODBCOpen passwords, quoted values of credential-named variables) in the code tabs, plus PWD/UID pairs in the ODBC connection string; the datasource password field is always redacted. Default true; set false only to audit credentials.",
      ),
    stripComments: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Collapse runs of 4+ comment lines in the code tabs into a marker (dead-code reduction). Default false.",
      ),
  },
  handler: async (
    {
      processName,
      includeCode = true,
      includeParameters = true,
      includeVariables = true,
      includeDataSource = true,
      includeSecurityAccess = true,
      maskSecrets: maskSecretsRequested = true,
      stripComments = false,
    },
    tm1Client,
  ) => {
    // A model-supplied `maskSecrets:false` only takes effect when the
    // operator allowed it via TM1_ALLOW_UNMASKED_SECRETS.
    const maskSecrets = resolveMaskSecrets(maskSecretsRequested);
    const payload: Record<string, unknown> = { name: processName };
    let hint: string | undefined;

    // All enabled fetches run in parallel; disabled flags resolve to
    // undefined so the destructuring below stays positional.
    const [code, parameters, varLayout, dataSourceRaw, deployMeta] =
      await Promise.all([
        includeCode ? tm1Client.processes.getCode(processName) : undefined,
        includeParameters
          ? tm1Client.processes.getParameters(processName)
          : undefined,
        includeVariables
          ? tm1Client.processes.getVariableLayout(processName)
          : undefined,
        includeDataSource
          ? tm1Client.processes.getDataSource(processName)
          : undefined,
        includeSecurityAccess
          ? tm1Client.processes.getDeployMeta(processName)
          : undefined,
      ]);

    if (code !== undefined) {
      const tabs: Record<(typeof TABS)[number], string> = {
        prolog: code.prolog,
        metadata: code.metadata,
        data: code.data,
        epilog: code.epilog,
      };

      if (stripComments) {
        let removedLines = 0;
        let collapsedBlocks = 0;
        for (const tab of TABS) {
          const r = stripCommentBlocks(tabs[tab]);
          tabs[tab] = r.code;
          removedLines += r.removedLines;
          collapsedBlocks += r.collapsedBlocks;
        }
        if (collapsedBlocks > 0) {
          hint =
            `stripComments collapsed ${collapsedBlocks} comment block(s) (${removedLines} lines) into markers. ` +
            `Re-run without stripComments for the full source.`;
        }
      } else {
        let worst:
          | { tab: string; total: number; comment: number; ratio: number }
          | undefined;
        for (const tab of TABS) {
          const s = commentStats(tabs[tab]);
          if (s.totalLines < HEAVY_MIN_LINES) continue;
          const ratio = s.commentLines / s.totalLines;
          if (ratio >= HEAVY_RATIO && (!worst || ratio > worst.ratio)) {
            worst = {
              tab,
              total: s.totalLines,
              comment: s.commentLines,
              ratio,
            };
          }
        }
        if (worst) {
          const pct = Math.round(worst.ratio * 100);
          hint =
            `${worst.tab} tab is ${pct}% comments (${worst.comment}/${worst.total} lines). ` +
            `Set stripComments=true to collapse dead-code blocks and save context.`;
        }
      }

      if (maskSecrets) {
        for (const tab of TABS) tabs[tab] = maskCode(tabs[tab]);
      }
      Object.assign(payload, tabs);
    }

    if (parameters !== undefined) payload.parameters = parameters;
    if (varLayout !== undefined) {
      payload.variables = varLayout.variables;
      // Only reported when there are any: an ignored column is the reason the
      // remaining positions have gaps, and staying silent invites the reader to
      // treat the gap as a bug.
      if (varLayout.ignoredColumns.length > 0)
        payload.ignoredColumns = varLayout.ignoredColumns;
    }
    if (dataSourceRaw !== undefined) {
      const ds = dataSourceRaw;
      if (maskSecrets) {
        if (ds.password !== undefined && ds.password !== "") ds.password = MASK;
      }
      payload.dataSource = ds;
    }
    if (deployMeta !== undefined)
      payload.hasSecurityAccess = deployMeta.hasSecurityAccess;
    if (hint) payload.hint = hint;

    return {
      content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    };
  },
});
