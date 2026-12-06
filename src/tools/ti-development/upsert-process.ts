import { z } from "zod";
import { checkDeployMode } from "./deploy-process.js";
import { invalidateCallgraphCache } from "../../lib/callgraph/tm1-adapter.js";
import {
  dataSourceSchema as sharedDataSourceSchema,
  parameterSchema,
  variablesSchema,
} from "../../lib/process-parts-schema.js";
import { IDEMPOTENT_WRITE } from "../annotations.js";
import { UpsertProcessResultSchema } from "../schemas/items.js";
import { defineTool } from "../define-tool.js";

// The same data source shape the git round-trip and check_process_code use.
// This tool used to carry its own copy, which had drifted: it was missing
// `query`, so an ODBC source could be created here but its SQL could not —
// while tm1_get_process_datasource reads it back.
// Strict, so a misspelled field is rejected instead of silently dropped.
const dataSourceSchema = sharedDataSourceSchema.strict();

export const registerUpsertProcess = defineTool({
  name: "tm1_upsert_process",
  description:
    "Atomic-style create-or-update for a TI process. Bundles createProcess (if missing) + updateProcessCode + updateProcessParameters + updateProcessVariables + updateProcessDataSource into a single MCP call. The parts are written in one PATCH that TM1 applies whole or not at all; only a process this call created can stay behind empty when that write fails.",
  annotations: IDEMPOTENT_WRITE,
  output: UpsertProcessResultSchema,
  input: {
    processName: z.string(),
    prolog: z.string().optional(),
    metadata: z.string().optional(),
    data: z.string().optional(),
    epilog: z.string().optional(),
    parameters: z.array(parameterSchema).optional(),
    variables: variablesSchema
      .optional()
      .describe(
        "Replaces the complete variable list; [] removes every variable.",
      ),
    variablesUIData: z
      .array(z.string())
      .optional()
      .describe(
        "Raw per-column layout (VariablesUIData), one entry per source column including ignored ones, sent verbatim. Take it from tm1_get_process_variables or an export; do not construct entries. Omitted: the server keeps its current layout.",
      ),
    dataSource: dataSourceSchema.optional(),
    hasSecurityAccess: z
      .boolean()
      .optional()
      .describe(
        "When set, applies the process's HasSecurityAccess flag via a dedicated PATCH after the other steps.",
      ),
    mode: z.enum(["create", "update", "upsert"]).optional().default("upsert"),
    autoCompile: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "After deploy, run tm1.Compile and include the result in the response (compile: {ok, errorCount, errors}). Off by default — compile holds a brief lock on the process and serializes badly under bulk-deploy.",
      ),
  },
  handler: async (
    {
      processName,
      prolog,
      metadata,
      data,
      epilog,
      parameters,
      variables,
      variablesUIData,
      dataSource,
      hasSecurityAccess,
      mode,
      autoCompile,
    },
    tm1Client,
  ) => {
    const trail: string[] = [];
    const exists = await checkDeployMode(tm1Client, processName, mode);

    if (!exists) {
      await tm1Client.processes.create(processName);
      trail.push("createProcess");
    }

    const hasCode =
      prolog !== undefined ||
      metadata !== undefined ||
      data !== undefined ||
      epilog !== undefined;
    let warning: string | undefined;
    if (variables !== undefined || variablesUIData !== undefined) {
      // A Variables PATCH alone leaves the server's VariablesUIData in place
      // (measured on 11.8 and 12.5). When the new variable count no longer
      // matches the kept layout's non-ignored columns, the ignore markers
      // point at the wrong columns — say so rather than guess a layout.
      if (exists && variables !== undefined && variablesUIData === undefined) {
        const layout = await tm1Client.processes.getVariableLayout(processName);
        const kept = layout.variablesUIData?.length ?? 0;
        const used = kept - layout.ignoredColumns.length;
        if (kept > 0 && used !== variables.length) {
          warning = `VariablesUIData left as on the server: it describes ${used} used and ${layout.ignoredColumns.length} ignored column(s), but ${variables.length} variable(s) were written. Pass variablesUIData to replace the column layout.`;
        }
      }
    }
    const steps: string[] = [];
    if (hasCode) steps.push("updateProcessCode");
    if (parameters !== undefined) steps.push("updateProcessParameters");
    if (variables !== undefined || variablesUIData !== undefined)
      steps.push("updateProcessVariables");
    if (dataSource !== undefined) steps.push("updateProcessDataSource");
    if (hasSecurityAccess !== undefined) steps.push("updateSecurityAccess");
    if (steps.length > 0) {
      // One PATCH, applied whole or not at all.
      await tm1Client.processes.update(processName, {
        code: hasCode
          ? {
              ...(prolog !== undefined ? { prolog } : {}),
              ...(metadata !== undefined ? { metadata } : {}),
              ...(data !== undefined ? { data } : {}),
              ...(epilog !== undefined ? { epilog } : {}),
            }
          : undefined,
        parameters,
        variables,
        variablesUIData,
        dataSource,
        hasSecurityAccess,
      });
      trail.push(...steps);
    }

    // Process body/parameters/datasource may have changed call sites — drop the
    // 60s callgraph TTL so the next analysis sees fresh references instead of stale graph.
    const { cleared: callgraphEntriesCleared } = invalidateCallgraphCache();

    let compile:
      { ok: boolean; errorCount: number; errors: unknown[] } | undefined;
    if (autoCompile) {
      const result = await tm1Client.processes.compile(processName);
      compile = {
        ok: result.success,
        errorCount: result.errors.length,
        errors: result.errors,
      };
      trail.push("compileProcess");
    }

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              processName,
              action: exists ? "updated" : "created",
              appliedSteps: trail,
              callgraphEntriesCleared,
              ...(compile !== undefined ? { compile } : {}),
              ...(warning !== undefined ? { warning } : {}),
            },
            null,
            2,
          ),
        },
      ],
    };
  },
});
