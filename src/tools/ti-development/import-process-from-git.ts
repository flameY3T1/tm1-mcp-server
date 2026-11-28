import { promises as fs } from "node:fs";
import { z } from "zod";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { resolveLocalPath } from "../local-file.js";
import { parseProcessFromGit, toCodeBlob } from "../../lib/git-process.js";
import { checkDeployMode, deployProcessFile } from "./deploy-process.js";
import { IDEMPOTENT_WRITE } from "../annotations.js";
import { ImportProcessFromGitResultSchema } from "../schemas/items.js";
import { defineTool } from "../define-tool.js";

export const registerImportProcessFromGit = defineTool({
  name: "tm1_import_process_from_git",
  description: [
    "Deploy a TM1 process from the tm1-git two-file layout ('{name}.json' + '{name}.ti'). Provide the pair inline (jsonContent + tiContent) or as host paths (jsonPath + tiPath). The .json is the server's REST payload (as tm1_export_process_to_git and the VS Code extension write it); files in the older lowercase layout are read too.",
    "Reverse of tm1_export_process_to_git. Modes: 'create' (fail if exists), 'update' (fail if missing), 'upsert' (default).",
    "If the source datasource is ODBC, pass dataSourcePassword to re-inject the credential that export strips.",
  ],
  annotations: IDEMPOTENT_WRITE,
  output: ImportProcessFromGitResultSchema,
  input: {
    jsonContent: z
      .string()
      .optional()
      .describe("Raw '{name}.json' body as string (structure)."),
    tiContent: z
      .string()
      .optional()
      .describe("Raw '{name}.ti' body as string (procedure tabs)."),
    jsonPath: z
      .string()
      .optional()
      .describe(
        "Absolute host path to the .json file. Disabled unless TM1_LOCAL_FILE_ROOT is set; must resolve within that directory.",
      ),
    tiPath: z
      .string()
      .optional()
      .describe(
        "Absolute host path to the .ti file. Disabled unless TM1_LOCAL_FILE_ROOT is set; must resolve within that directory.",
      ),
    processName: z
      .string()
      .optional()
      .describe("Override process name. Default: name from the JSON."),
    mode: z
      .enum(["create", "update", "upsert"])
      .optional()
      .default("upsert")
      .describe("Deployment mode (default: upsert)"),
    dataSourcePassword: z
      .string()
      .optional()
      .describe(
        "ODBC password to re-inject, in clear text; the target server encrypts it. Overrides whatever the .json carries. Export omits the password unless includeDataSourcePassword was set, which is possible on v12 only — so on v11 this is the only way to deploy a working ODBC process. Ignored for non-ODBC datasources.",
      ),
    preflight: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "Run tm1_check_process_code before applying. Abort on syntax errors. Default true.",
      ),
  },
  handler: async (
    {
      jsonContent,
      tiContent,
      jsonPath,
      tiPath,
      processName: nameOverride,
      mode,
      dataSourcePassword,
      preflight,
    },
    tm1Client,
  ) => {
    let json = jsonContent ?? "";
    let ti = tiContent ?? "";
    if (!json && jsonPath)
      json = await fs.readFile(resolveLocalPath(jsonPath, "jsonPath"), "utf8");
    if (!ti && tiPath)
      ti = await fs.readFile(resolveLocalPath(tiPath, "tiPath"), "utf8");

    if (!json || !ti) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message:
          "Provide both the JSON and TI parts (jsonContent+tiContent or jsonPath+tiPath)",
      });
    }

    let parsed;
    try {
      parsed = parseProcessFromGit(json, ti);
    } catch (err) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message: (err as Error).message,
      });
    }

    const processName = nameOverride ?? parsed.name;
    if (!processName) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message:
          "Process name not found in JSON ('Name', or 'name' in the older layout) and no name override provided",
      });
    }

    const dataSource = { ...parsed.dataSource };
    if (dataSource.type === "ODBC" && dataSourcePassword !== undefined) {
      dataSource.password = dataSourcePassword;
    }

    if (preflight) {
      const check = await tm1Client.processes.check({
        name: processName,
        prolog: parsed.prolog,
        metadata: parsed.metadata,
        data: parsed.data,
        epilog: parsed.epilog,
        parameters: parsed.parameters,
        variables: parsed.variables,
        dataSource,
      });
      if (!check.success) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                stage: "preflight",
                processName,
                errors: check.errors,
              }),
            },
          ],
          isError: true,
        };
      }
    }

    const exists = await checkDeployMode(tm1Client, processName, mode);
    const action = exists ? "updated" : "created";

    // Code goes in as TM1's native Code property: the raw #region blob
    // (normalized to CRLF, as TM1 emits/expects), split into the four tabs by
    // the server. This is a full replace — tabs whose region is absent are
    // cleared, matching the exported .ti exactly. The parsed tabs only fed the
    // preflight above. Only a file in the extension's former layout is
    // rebuilt (toCodeBlob). An export without variablesUIData (older format)
    // leaves the server's column layout as it is.
    await deployProcessFile(tm1Client, processName, exists, {
      code: toCodeBlob(ti, parsed),
      parameters: parsed.parameters,
      variables: parsed.variables,
      variablesUIData: parsed.variablesUIData,
      dataSource,
      uiData: parsed.uiData,
      hasSecurityAccess: parsed.hasSecurityAccess,
    });

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              action,
              processName,
              ...(parsed.hasSecurityAccess !== undefined
                ? { hasSecurityAccess: parsed.hasSecurityAccess }
                : {}),
              parsed: {
                prologLines: parsed.prolog.split("\n").length,
                metadataLines: parsed.metadata.split("\n").length,
                dataLines: parsed.data.split("\n").length,
                epilogLines: parsed.epilog.split("\n").length,
                parameterCount: parsed.parameters.length,
                variableCount: parsed.variables.length,
                dataSourceType: dataSource.type,
              },
            },
            null,
            2,
          ),
        },
      ],
    };
  },
});
