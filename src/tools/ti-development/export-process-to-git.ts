import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { supportsCredentialExport } from "../../lib/credential-format.js";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { resolveLocalPath } from "../local-file.js";
import {
  EMPTY_CODE_BLOB,
  parseProcessFromGit,
  serializeProcessToGit,
} from "../../lib/git-process.js";
import { maskCode, resolveMaskSecrets } from "../../lib/mask-secrets.js";
import { ExportProcessToGitResultSchema } from "../schemas/items.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";

export const registerExportProcessToGit = defineTool({
  name: "tm1_export_process_to_git",
  // The .ti holds the code as TM1's native `Code` (#region <Tab>/#endregion,
  // CRLF, empty tabs omitted). The password export is v12-only because the
  // credential v11 hands out expires with the server run.
  description: [
    "Serialize a TM1 process to the tm1-git two-file layout: '{name}.json' (the server's REST payload without the code: Name, HasSecurityAccess, UIData, VariablesUIData, DataSource, Parameters, Variables) and '{name}.ti' (the code tabs in TM1's native #region format).",
    "Returns both inline by default; the inline .ti has credential literals masked and is for reading, not re-importing.",
    "writeToDir writes the files instead and returns only metadata; those files round-trip with tm1_import_process_from_git.",
    "The ODBC password is stripped (credentialsOmitted=true) unless includeDataSourcePassword is set, which needs writeToDir and v12.",
  ],
  annotations: READ_ONLY,
  output: ExportProcessToGitResultSchema,
  input: {
    processName: z.string().describe("Name of the TI process to export"),
    writeToDir: z
      .string()
      .optional()
      .describe(
        "Optional absolute host directory to write '{name}.json' and '{name}.ti' into. Disabled unless TM1_LOCAL_FILE_ROOT is set; the path must resolve within that directory. If omitted, content is only returned inline.",
      ),
    maskSecrets: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "Mask credential literals in the inline .ti. Default true. Files from writeToDir are never masked, so they re-import intact and hold any password literal the code has.",
      ),
    includeDataSourcePassword: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Write the plain ODBC password into the .json. v12 only (the v11 credential expires with the server run); requires writeToDir. Do not commit the result.",
      ),
  },
  handler: async (
    { processName, writeToDir, maskSecrets, includeDataSourcePassword },
    tm1Client,
  ) => {
    if (includeDataSourcePassword && !writeToDir) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message:
          "includeDataSourcePassword requires writeToDir — the credential must go to a file, not into the inline response.",
      });
    }
    // See src/lib/credential-format.ts: a v11 credential is scoped to one
    // server run, so an exported one rots without any visible sign.
    if (
      includeDataSourcePassword &&
      !supportsCredentialExport(tm1Client.version)
    ) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message:
          "includeDataSourcePassword is v12-only. On v11 the exported credential stops working when the TM1 service restarts, and the .json gives no sign of it. To clone a process with its password inside this instance use tm1_copy_process; to deploy elsewhere or later, export without the password and pass dataSourcePassword to tm1_import_process_from_git.",
      });
    }
    const [codeBlob, header] = await Promise.all([
      tm1Client.processes.getCodeBlob(processName),
      tm1Client.processes.getGitHeader(processName),
    ]);

    // The file is the deployable copy and gets the code as it is: a masked
    // literal would re-import as broken code ('***' instead of the password).
    // Masking applies to what goes back to the model — the inline body.
    const ti = codeBlob === "" ? EMPTY_CODE_BLOB : codeBlob;
    const inlineTi = resolveMaskSecrets(maskSecrets) ? maskCode(ti) : ti;
    const { json, credentialsOmitted } = serializeProcessToGit(header, {
      includePassword: includeDataSourcePassword === true,
    });

    // The .json is the server's payload verbatim, so a field or data source
    // type the import does not know gets written without complaint. Say so
    // now rather than at the next import.
    let warning: string | undefined;
    try {
      parseProcessFromGit(json, ti);
    } catch (e) {
      warning = `tm1_import_process_from_git would refuse this export: ${(e as Error).message}`;
    }

    const jsonFileName = `${processName}.json`;
    const tiFileName = `${processName}.ti`;

    const writtenTo: { json: string | null; ti: string | null } = {
      json: null,
      ti: null,
    };
    if (writeToDir) {
      // Reject path separators in the process name so the join below cannot
      // climb out of the target directory (resolveLocalPath also confines it).
      if (/[\\/]|\.\./.test(processName)) {
        throw new TM1Error({
          code: TM1ErrorCode.VALIDATION_ERROR,
          message: `Process name '${processName}' contains path separators; cannot derive safe file names`,
        });
      }
      const dir = resolveLocalPath(writeToDir, "writeToDir");
      const jsonPath = resolveLocalPath(
        path.join(dir, jsonFileName),
        "writeToDir",
      );
      const tiPath = resolveLocalPath(path.join(dir, tiFileName), "writeToDir");
      // Create the target directory only AFTER confinement above, so the
      // symlink-aware realpath check ran against the pre-existing tree.
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(jsonPath, json, "utf8");
      await fs.writeFile(tiPath, ti, "utf8");
      writtenTo.json = jsonPath;
      writtenTo.ti = tiPath;
    }

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({
            processName,
            jsonFileName,
            tiFileName,
            parameterCount: header.Parameters.length,
            variableCount: header.Variables.length,
            dataSourceType: header.DataSource.Type,
            credentialsOmitted,
            hasSecurityAccess: header.HasSecurityAccess === true,
            writtenTo,
            ...(warning ? { warning } : {}),
            // Echo the file bodies inline only when NOT persisting to disk. With
            // writeToDir the caller already has the files, so returning the code
            // would just duplicate thousands of tokens into the context window.
            ...(writeToDir ? {} : { json, ti: inlineTi }),
          }),
        },
      ],
    };
  },
});
