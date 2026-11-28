import type { TM1Client } from "../../tm1-client.js";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import type {
  DataSource,
  ProcessCode,
  ProcessParameter,
  ProcessVariable,
} from "../../schemas/processes.js";
import { withToolHint } from "../error-format.js";

// Shared by tm1_import_pro_file, tm1_import_process_from_git and
// tm1_install_pro_bundle. tm1_upsert_process only uses the mode gate: it
// writes the parts it is given, not a whole file.

export type DeployMode = "create" | "update" | "upsert";

/** Applies the mode gate; returns whether the process already exists. */
export async function checkDeployMode(
  tm1Client: TM1Client,
  processName: string,
  mode: DeployMode,
): Promise<boolean> {
  // TM1 looks names up case-insensitively; a list compare would not.
  const exists = await tm1Client.processes.exists(processName);
  if (mode === "create" && exists) {
    throw new TM1Error({
      code: TM1ErrorCode.CONFLICT,
      message: `Process '${processName}' already exists; mode=create`,
    });
  }
  if (mode === "update" && !exists) {
    throw new TM1Error({
      code: TM1ErrorCode.NOT_FOUND,
      message: `Process '${processName}' does not exist; mode=update`,
    });
  }
  return exists;
}

export interface ProcessFile {
  /** The four tabs, or a native `#region` blob that TM1 splits itself. */
  code: ProcessCode | string;
  parameters: ProcessParameter[];
  variables: ProcessVariable[];
  /** Undefined: the server keeps its column layout. */
  variablesUIData?: string[] | undefined;
  dataSource: DataSource;
  uiData?: string | undefined;
  hasSecurityAccess?: boolean | undefined;
}

/**
 * Writes a whole process file: the file is the whole truth. An empty list or
 * a None source is sent as well, because TM1 applies both (measured on 11.8
 * and 12.5) and skipping them left the removed parameters, variables and
 * source on the server. Not atomic: a failing step leaves the earlier ones
 * applied, and its hint says so.
 */
export async function deployProcessFile(
  tm1Client: TM1Client,
  processName: string,
  exists: boolean,
  file: ProcessFile,
): Promise<void> {
  const p = tm1Client.processes;
  if (!exists) {
    await withToolHint(
      p.create(processName),
      `Process create failed mid-deploy. Name '${processName}' may already exist (race) or contain invalid characters. tm1_list_processes to verify state before retry.`,
    );
  }
  await withToolHint(
    typeof file.code === "string"
      ? p.updateCodeBlob(processName, file.code)
      : p.updateCode(processName, file.code),
    `Code update failed after process '${processName}' was ${exists ? "located" : "created"}. PARTIAL APPLY: the process shell exists but tabs are stale/empty. Re-run with mode=update once root cause fixed, or tm1_delete_process to roll back.`,
  );
  await withToolHint(
    p.updateParameters(processName, file.parameters),
    `Parameter update failed for '${processName}'. Code applied but parameters missing. Re-run with mode=update once root cause fixed.`,
  );
  await withToolHint(
    p.updateVariables(processName, file.variables, file.variablesUIData),
    `Variable update failed for '${processName}'. Code+parameters applied but variables missing. Re-run with mode=update once root cause fixed.`,
  );
  await withToolHint(
    p.updateDataSource(processName, file.dataSource),
    `Datasource update failed for '${processName}' (type=${file.dataSource.type}). Code+params+vars applied. Verify the source (ASCII file, ODBC DSN and dataSourcePassword, view name) and re-run with mode=update.`,
  );
  // A POST does not create UIData and a PATCH without it leaves it alone, so
  // a new process would lose the Architect action settings and the security
  // access flag.
  if (file.uiData !== undefined || file.hasSecurityAccess !== undefined) {
    await withToolHint(
      p.updateDeployMeta(processName, {
        uiData: file.uiData,
        hasSecurityAccess: file.hasSecurityAccess,
      }),
      `HasSecurityAccess/UIData update failed for '${processName}'. Code+params+vars+datasource applied. Re-run with mode=update once root cause fixed.`,
    );
  }
}
