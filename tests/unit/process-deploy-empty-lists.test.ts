// A deploy must be able to REMOVE what the source no longer has. TM1 applies
// `Parameters: []`, `Variables: []` and `DataSource: {Type: "None"}` (measured
// on 11.8 and 12.5 on 2026-09-25); the tools used to skip exactly those
// calls, so a removed parameter or a source switched to None stayed on the
// server while the deploy reported success.
import { describe, it, expect } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TM1Client } from "../../src/tm1-client.js";
import { registerUpsertProcess } from "../../src/tools/ti-development/upsert-process.js";
import { registerImportProcessFromGit } from "../../src/tools/ti-development/import-process-from-git.js";
import { registerImportProFile } from "../../src/tools/ti-development/import-pro-file.js";
import type { ToolRegistrar } from "../../src/tools/define-tool.js";
import { serializeToPro } from "../../src/lib/pro-serializer.js";

type ToolCb = (
  args: Record<string, unknown>,
  extra: Record<string, unknown>,
) => Promise<{ content: Array<{ type: string; text: string }> }>;

const IGNORED = "IgnoredInputVarName=vsOld\fVarType=32\fColType=1165\f";
const NORMAL = "VarType=32\fColType=827\f";

function harness(
  register: ToolRegistrar,
  opts: { exists: boolean; serverUIData?: string[] },
) {
  const calls: Array<[string, ...unknown[]]> = [];
  const rec =
    (name: string) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
    };
  const processes = {
    exists: async () => opts.exists,
    list: async () => (opts.exists ? [{ name: "Load.Sales" }] : []),
    create: rec("create"),
    update: rec("update"),
    check: async () => ({ ok: true, errors: [] }),
    getVariableLayout: async () => ({
      variables: [],
      ignoredColumns: (opts.serverUIData ?? [])
        .map((u, i) => ({ position: i + 1, u }))
        .filter((c) => c.u.includes("ColType=1165")),
      ...(opts.serverUIData ? { variablesUIData: opts.serverUIData } : {}),
    }),
  };
  let cb: ToolCb | undefined;
  const server = {
    tool: (_n: string, _d: string, _s: unknown, handler: ToolCb) => {
      cb = handler;
    },
  } as unknown as McpServer;
  register(server, { processes } as unknown as TM1Client);
  if (!cb) throw new Error("handler not registered");
  const call = cb;
  return {
    calls,
    run: async (args: Record<string, unknown>) =>
      JSON.parse((await call(args, {})).content[0].text) as Record<
        string,
        unknown
      >,
    of: (name: string) => calls.filter((c) => c[0] === name),
  };
}

describe("tm1_upsert_process", () => {
  it("variables: [] is sent, like parameters: []", async () => {
    const h = harness(registerUpsertProcess, { exists: true });
    const out = await h.run({
      processName: "Load.Sales",
      variables: [],
      mode: "update",
    });
    expect(h.of("update")).toHaveLength(1);
    expect(h.of("update")[0]?.[2]).toMatchObject({
      variables: [],
      variablesUIData: undefined,
    });
    expect(out.appliedSteps).toEqual(["updateProcess"]);
    expect(out.updatedParts).toEqual(["variables"]);
  });

  it("with no parts only creates the process, without a PATCH", async () => {
    const h = harness(registerUpsertProcess, { exists: false });
    const out = await h.run({ processName: "Load.Sales", mode: "upsert" });
    expect(h.of("create")).toHaveLength(1);
    expect(h.of("update")).toHaveLength(0);
    expect(out).toMatchObject({
      action: "created",
      appliedSteps: ["createProcess"],
      updatedParts: [],
    });
  });

  it("passes variablesUIData through verbatim", async () => {
    const h = harness(registerUpsertProcess, { exists: true });
    await h.run({
      processName: "Load.Sales",
      variables: [{ name: "v1", type: "String", position: 2 }],
      variablesUIData: [IGNORED, NORMAL],
      mode: "update",
    });
    expect(h.of("update")[0]?.[2]).toMatchObject({
      variablesUIData: [IGNORED, NORMAL],
    });
  });

  it("warns when the kept column layout no longer fits the new variables", async () => {
    const h = harness(registerUpsertProcess, {
      exists: true,
      serverUIData: [NORMAL, IGNORED, NORMAL, NORMAL],
    });
    const out = await h.run({
      processName: "Load.Sales",
      variables: [{ name: "v1", type: "String", position: 1 }],
      mode: "update",
    });
    expect(out.warning).toMatch(/3 used and 1 ignored/);
  });

  it("stays quiet when the kept layout still fits", async () => {
    const h = harness(registerUpsertProcess, {
      exists: true,
      serverUIData: [NORMAL, IGNORED],
    });
    const out = await h.run({
      processName: "Load.Sales",
      variables: [{ name: "v1", type: "String", position: 1 }],
      mode: "update",
    });
    expect(out.warning).toBeUndefined();
  });
});

describe("imports apply empty lists and a None source", () => {
  it("tm1_import_process_from_git", async () => {
    const h = harness(registerImportProcessFromGit, { exists: true });
    await h.run({
      jsonContent: JSON.stringify({
        name: "Load.Sales",
        hasSecurityAccess: false,
        dataSource: { type: "None" },
        parameters: [],
        variables: [],
      }),
      tiContent: "#region Prolog\r\n#endregion\r\n",
      mode: "update",
      preflight: false,
    });
    // One write carrying every part, so TM1 applies it whole or not at all.
    expect(h.calls.map((c) => c[0])).toEqual(["update"]);
    expect(h.of("update")[0]?.[2]).toMatchObject({
      parameters: [],
      variables: [],
      dataSource: { type: "None" },
    });
  });

  it("tm1_import_pro_file", async () => {
    const h = harness(registerImportProFile, { exists: true });
    await h.run({
      content: [
        `602,"Load.Sales"`,
        `562,"NULL"`,
        `572,0`,
        `573,0`,
        `574,0`,
        `575,0`,
      ].join("\n"),
      mode: "update",
      preflight: false,
    });
    // One write carrying every part, so TM1 applies it whole or not at all.
    expect(h.calls.map((c) => c[0])).toEqual(["update"]);
    expect(h.of("update")[0]?.[2]).toMatchObject({
      parameters: [],
      variables: [],
      dataSource: { type: "None" },
    });
  });
});

// The .pro footer (576 UIData, 1217 HasSecurityAccess) and the 582 block are
// tested in the parser and serializer on their own; this runs the import
// handler, where they have to reach the service unchanged.
describe("tm1_import_pro_file carries the footer and the column layout", () => {
  it("passes false, an empty UIData and 582,0 through to a new process", async () => {
    const h = harness(registerImportProFile, { exists: false });
    await h.run({
      content: serializeToPro({
        name: "Load.Sales",
        variablesUIData: [],
        uiData: "",
        hasSecurityAccess: false,
      }),
      mode: "create",
      preflight: false,
    });
    expect(h.calls.map((c) => c[0])).toEqual(["create", "update"]);
    expect(h.of("update")[0]?.[2]).toMatchObject({
      variablesUIData: [],
      uiData: "",
      hasSecurityAccess: false,
    });
  });

  it("leaves both alone when the file has neither", async () => {
    const h = harness(registerImportProFile, { exists: true });
    await h.run({
      content: serializeToPro({ name: "Load.Sales" }),
      mode: "update",
      preflight: false,
    });
    const parts = h.of("update")[0]?.[2] as Record<string, unknown>;
    expect(parts.variablesUIData).toBeUndefined();
    expect(parts.uiData).toBeUndefined();
    expect(parts.hasSecurityAccess).toBeUndefined();
  });
});
