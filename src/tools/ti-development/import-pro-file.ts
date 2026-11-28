import { promises as fs } from "node:fs";
import { resolveLocalPath } from "../local-file.js";
import { z } from "zod";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { parseProFile } from "../../lib/pro-parser.js";
import { checkDeployMode, deployProcessFile } from "./deploy-process.js";
import { IDEMPOTENT_WRITE } from "../annotations.js";
import { ImportProFileResultSchema } from "../schemas/items.js";
import { defineTool } from "../define-tool.js";

export const registerImportProFile = defineTool({
  name: "tm1_import_pro_file",
  description:
    "Parse a TM1 .pro file (Tabs / Parameters / Variables / DataSource) and deploy the process in one call. Provide either filePath (absolute path on the MCP host) or content (the .pro file body as string). Modes: 'create' (fail if exists), 'update' (fail if missing), 'upsert' (default — create or update). A .pro carries an ODBC password only when it came from tm1_export_process_to_pro against a v12 database, which writes it in clear; TM1's own Datadir .pro encodes slot 565 in a form that cannot be replayed over REST, and v11 exports never contain a password at all. Pass dataSourcePassword in every other case.",
  annotations: IDEMPOTENT_WRITE,
  output: ImportProFileResultSchema,
  input: {
    filePath: z
      .string()
      .optional()
      .describe(
        "Absolute path to the .pro file on the MCP server host. Disabled unless TM1_LOCAL_FILE_ROOT is set; the path must resolve within that directory. Otherwise pass 'content' inline.",
      ),
    content: z
      .string()
      .optional()
      .describe("Raw .pro file content as string (alternative to filePath)"),
    processName: z
      .string()
      .optional()
      .describe(
        "Override process name. Default: name parsed from .pro (602,'Name').",
      ),
    mode: z
      .enum(["create", "update", "upsert"])
      .optional()
      .default("upsert")
      .describe("Deployment mode (default: upsert)"),
    preflight: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "Run tm1_check_process_code before applying. Abort on syntax errors. Default true.",
      ),
    dataSourcePassword: z
      .string()
      .optional()
      .describe(
        "ODBC password to inject, in clear text; the target server encrypts it. Overrides whatever the file carries. This is the normal way to deploy an ODBC process: a .pro from TM1's own Datadir has its slot 565 ignored (that encoding cannot be replayed over REST), and a v11 export never carries a password. Ignored for non-ODBC datasources.",
      ),
  },
  handler: async (
    {
      filePath,
      content,
      processName: nameOverride,
      mode,
      preflight,
      dataSourcePassword,
    },
    tm1Client,
  ) => {
    if (!filePath && !content) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message: "Provide filePath or content",
      });
    }

    let body = content ?? "";
    if (!body && filePath) {
      body = await fs.readFile(resolveLocalPath(filePath), "utf8");
    }

    const parsed = parseProFile(body);
    if (parsed.dataSource.type === "ODBC" && dataSourcePassword !== undefined)
      parsed.dataSource.password = dataSourcePassword;
    const processName = nameOverride ?? parsed.name;
    if (!processName) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message:
          "Process name not found in .pro (602,'Name') and no name override provided",
      });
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
        dataSource: parsed.dataSource,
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
    // A file without a column-layout block leaves the server's layout as it
    // is; one that carries it replaces it. UIData is line 576, the security
    // access flag line 1217.
    await deployProcessFile(tm1Client, processName, exists, {
      code: {
        prolog: parsed.prolog,
        metadata: parsed.metadata,
        data: parsed.data,
        epilog: parsed.epilog,
      },
      parameters: parsed.parameters,
      variables: parsed.variables,
      variablesUIData: parsed.variablesUIData,
      dataSource: parsed.dataSource,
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
              parsed: {
                prologLines: parsed.prolog.split("\n").length,
                metadataLines: parsed.metadata.split("\n").length,
                dataLines: parsed.data.split("\n").length,
                epilogLines: parsed.epilog.split("\n").length,
                parameterCount: parsed.parameters.length,
                variableCount: parsed.variables.length,
                dataSourceType: parsed.dataSource.type,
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
