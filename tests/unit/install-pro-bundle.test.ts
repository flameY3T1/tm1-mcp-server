import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TM1Client } from "../../src/tm1-client.js";
import { registerInstallProBundle } from "../../src/tools/ti-development/install-pro-bundle.js";

type ToolCb = (
  args: Record<string, unknown>,
  extra: Record<string, unknown>,
) => Promise<{ content: Array<{ type: string; text: string }> }>;

// A process that has lost its parameters, variables and source: the file
// still says so, and an update must carry that to the server.
const BARE_PRO = [
  `602,"zzBundleBare"`,
  `562,"NULL"`,
  `572,1`,
  `sVal = 'x';`,
  `573,0`,
  `574,0`,
  `575,0`,
  `576,CubeAction=1511DataAction=1503CubeLogChanges=0`,
  `1217,1`,
].join("\n");

function capture(existing: boolean): {
  cb: ToolCb;
  calls: Array<[string, unknown]>;
} {
  const calls: Array<[string, unknown]> = [];
  const rec =
    (step: string) =>
    async (_name: string, ...args: unknown[]): Promise<void> => {
      calls.push([step, args.length > 1 ? args : args[0]]);
    };
  const processes = {
    exists: async () => existing,
    create: rec("create"),
    updateCode: rec("code"),
    updateParameters: rec("parameters"),
    updateVariables: rec("variables"),
    updateDataSource: rec("dataSource"),
    updateDeployMeta: rec("deployMeta"),
  };
  let cb: ToolCb | undefined;
  const server = {
    tool: (_n: string, _d: string, _s: unknown, handler: ToolCb) => {
      cb = handler;
    },
  } as unknown as McpServer;
  registerInstallProBundle(server, { processes } as unknown as TM1Client);
  if (!cb) throw new Error("handler not registered");
  return { cb, calls };
}

describe("tm1_install_pro_bundle", () => {
  let dir: string;
  let prev: string | undefined;
  beforeEach(() => {
    prev = process.env.TM1_LOCAL_FILE_ROOT;
    dir = mkdtempSync(path.join(os.tmpdir(), "tm1-bundle-"));
    process.env.TM1_LOCAL_FILE_ROOT = dir;
    writeFileSync(path.join(dir, "zzBundleBare.pro"), BARE_PRO);
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.TM1_LOCAL_FILE_ROOT;
    else process.env.TM1_LOCAL_FILE_ROOT = prev;
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes empty lists, a None source and the footer like tm1_import_pro_file", async () => {
    const { cb, calls } = capture(true);
    await cb({ directory: dir, mode: "upsert", preflight: false }, {});
    expect(calls.map(([step]) => step)).toEqual([
      "code",
      "parameters",
      "variables",
      "dataSource",
      "deployMeta",
    ]);
    expect(calls).toContainEqual(["parameters", []]);
    expect(calls).toContainEqual(["dataSource", { type: "None" }]);
    expect(calls.find(([s]) => s === "deployMeta")?.[1]).toMatchObject({
      hasSecurityAccess: true,
    });
  });

  it("keeps the process name on a mode error", async () => {
    const { cb } = capture(true);
    const res = await cb(
      { directory: dir, mode: "create", preflight: false },
      {},
    );
    const out = JSON.parse(res.content[0]?.text ?? "") as {
      results: Array<{
        processName: string | null;
        status: string;
        error: string;
      }>;
    };
    expect(out.results[0]).toMatchObject({
      processName: "zzBundleBare",
      status: "error",
    });
    expect(out.results[0]?.error).toContain("CONFLICT");
  });
});
