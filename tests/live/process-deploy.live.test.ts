// Live proof that the three file deploy tools (tm1_import_pro_file,
// tm1_import_process_from_git, tm1_install_pro_bundle) treat the file as the
// whole truth, and that this loses nothing on real processes:
//   1. a bundle update clears parameters, variables and source the file no
//      longer has (the bundle path used to skip them);
//   2. every process already on the server survives export -> bundle install
//      -> export byte for byte, as a copy under the sandbox prefix;
//   3. Bedrock (when LIVE_BEDROCK_DIR points at its .pro files) installs
//      and reads back with the same parts the files carry.
// Copies are named with the SANDBOX prefix and swept in afterAll.
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { parseProFile } from "../../src/lib/pro-parser.js";
import {
  getHarness,
  LIVE_ENABLED,
  SANDBOX,
  sweepSandbox,
  type LiveHarness,
} from "./harness.js";

const BARE = `${SANDBOX}_DEPLOY_BARE`;
const NAME_LINE = /^602,.*$/m;

const setName = (pro: string, name: string): string =>
  pro.replace(NAME_LINE, `602,"${name}"`);

interface BundleResult {
  file: string;
  processName: string | null;
  status: string;
  error?: string;
}

describe.skipIf(!LIVE_ENABLED)("live: process deploy (file = truth)", () => {
  let h: LiveHarness;
  let root = "";
  let prevFileRoot: string | undefined;

  const install = async (
    directory: string,
    mode: "create" | "update",
    preflight: boolean,
  ): Promise<BundleResult[]> => {
    const r = await h.ok("tm1_install_pro_bundle", {
      directory,
      mode,
      preflight,
      continueOnError: true,
    });
    return r.json.results as BundleResult[];
  };

  const exportTo = async (processName: string, file: string) => {
    // v12 answers a burst of a few hundred requests with 429 (measured
    // 2026-11-28); back off instead of failing the comparison.
    for (let attempt = 0; ; attempt++) {
      const r = await h.call("tm1_export_process_to_pro", {
        processName,
        writeToFile: file,
      });
      if (!r.isError) break;
      if (attempt >= 5 || !r.text?.includes("HTTP 429")) {
        throw new Error(`export of ${processName} failed: ${r.text ?? ""}`);
      }
      await new Promise((res) => setTimeout(res, 2000 * (attempt + 1)));
    }
    return fs.readFile(file, "utf8");
  };

  beforeAll(async () => {
    h = await getHarness();
    prevFileRoot = process.env.TM1_LOCAL_FILE_ROOT;
    root = await fs.mkdtemp(path.join(os.tmpdir(), "zz_mcp_live_deploy_"));
    process.env.TM1_LOCAL_FILE_ROOT = root;
    await sweepSandbox(h);
  }, 600_000);

  afterAll(async () => {
    await sweepSandbox(h);
    if (prevFileRoot === undefined) delete process.env.TM1_LOCAL_FILE_ROOT;
    else process.env.TM1_LOCAL_FILE_ROOT = prevFileRoot;
    await fs.rm(root, { recursive: true, force: true });
  }, 600_000);

  it("bundle update clears parameters, variables and source the file dropped", async () => {
    await h.ok("tm1_upsert_process", {
      processName: BARE,
      mode: "create",
      prolog: "nX = 1;",
      parameters: [{ name: "pX", type: "String", defaultValue: "a" }],
      variables: [
        { name: "vB", type: "String", position: 2 },
        { name: "vD", type: "Numeric", position: 4 },
      ],
      variablesUIData: [
        "IgnoredInputVarName=vA\fVarType=32\fColType=1165\f",
        "VarType=32\fColType=827\f",
        "IgnoredInputVarName=vC\fVarType=32\fColType=1165\f",
        "VarType=33\fColType=827\f",
      ],
      dataSource: {
        type: "ASCII",
        dataSourceNameForServer: "zz_mcp_live_deploy.csv",
        dataSourceNameForClient: "zz_mcp_live_deploy.csv",
        asciiDelimiterType: "Character",
        asciiDelimiterChar: ",",
        asciiHeaderRecords: 1,
      },
      hasSecurityAccess: true,
    });

    const dir = path.join(root, "bare");
    await fs.mkdir(dir);
    await fs.writeFile(
      path.join(dir, `${BARE}.pro`),
      [
        `602,"${BARE}"`,
        `562,"NULL"`,
        `572,1`,
        `nX = 2;`,
        `573,0`,
        `574,0`,
        `575,0`,
        `576,`,
        `1217,0`,
      ].join("\n"),
    );
    const [res] = await install(dir, "update", true);
    expect(res).toMatchObject({ processName: BARE, status: "updated" });

    const back = parseProFile(
      await exportTo(BARE, path.join(root, "bare-back.pro")),
    );
    expect(back.prolog.trim()).toBe("nX = 2;");
    expect(back.parameters).toEqual([]);
    expect(back.variables).toEqual([]);
    expect(back.dataSource.type).toBe("None");
    expect(back.hasSecurityAccess).toBe(false);
  }, 120_000);

  it("every process on the server survives export -> bundle -> export byte for byte", async () => {
    const list = await h.ok("tm1_list_processes", { fetchAll: true });
    const names = (list.json.items as Array<{ name: string } | string>)
      .map((p) => (typeof p === "string" ? p : p.name))
      .filter((n) => !n.startsWith("}") && !n.startsWith(SANDBOX));
    expect(names.length).toBeGreaterThan(0);

    const orig = path.join(root, "orig");
    const bundle = path.join(root, "bundle");
    await fs.mkdir(orig);
    await fs.mkdir(bundle);
    const copies = new Map<string, string>(); // copy name -> original export
    for (const [i, name] of names.entries()) {
      const copy = `${SANDBOX}_RT_${String(i).padStart(4, "0")}`;
      const pro = await exportTo(name, path.join(orig, `${i}.pro`));
      copies.set(copy, setName(pro, copy));
      await fs.writeFile(path.join(bundle, `${copy}.pro`), setName(pro, copy));
    }

    const report: string[] = [];
    for (const mode of ["create", "update"] as const) {
      const results = await install(bundle, mode, false);
      for (const r of results) {
        const expected = mode === "create" ? "created" : "updated";
        if (r.status !== expected) {
          const src = names[Number(r.processName?.slice(-4))];
          report.push(`${mode} ${src}: ${r.status} ${r.error ?? ""}`);
          copies.delete(r.processName ?? "");
        }
      }
      for (const [copy, want] of copies) {
        const got = await exportTo(
          copy,
          path.join(root, `back-${mode}-${copy}.pro`),
        );
        if (got !== want) {
          const a = want.split("\n");
          const b = got.split("\n");
          const at = a.findIndex((l, j) => l !== b[j]);
          const src = names[Number(copy.slice(-4))];
          report.push(
            `${mode} ${src}: differs at line ${at + 1}: ${JSON.stringify(a[at])} -> ${JSON.stringify(b[at])}`,
          );
        }
      }
    }
    console.log(
      `roundtrip v${h.client.version}: ${names.length} processes, ${report.length} findings\n${report.join("\n")}`,
    );
    expect(report).toEqual([]);
  }, 1_800_000);

  it.skipIf(!process.env.LIVE_BEDROCK_DIR)(
    "Bedrock installs and reads back with the parts its files carry",
    async () => {
      const src = process.env.LIVE_BEDROCK_DIR!;
      // cube.data.import declares NVALUE/SVALUE/VALUE_IS_STRING, which TM1
      // refuses over REST on every version: it cannot deploy this way.
      const files = (await fs.readdir(src))
        .filter(
          (f) => f.endsWith(".pro") && f !== "}bedrock.cube.data.import.pro",
        )
        .sort();
      const dir = path.join(root, "bedrock");
      await fs.mkdir(dir);
      const want = new Map<string, { file: string; pro: string }>();
      for (const [i, f] of files.entries()) {
        const copy = `${SANDBOX}_BR_${String(i).padStart(4, "0")}`;
        const pro = setName(await fs.readFile(path.join(src, f), "utf8"), copy);
        want.set(copy, { file: f, pro });
        await fs.writeFile(path.join(dir, `${copy}.pro`), pro);
      }

      const norm = (s: string) => s.replace(/\r\n/g, "\n").replace(/\n+$/, "");
      const parts = (pro: string) => {
        const p = parseProFile(pro);
        const { password: _pw, ...dataSource } = p.dataSource;
        return {
          prolog: norm(p.prolog),
          metadata: norm(p.metadata),
          data: norm(p.data),
          epilog: norm(p.epilog),
          parameters: p.parameters,
          variables: p.variables,
          variablesUIData: p.variablesUIData ?? [],
          dataSource,
          uiData: p.uiData,
          hasSecurityAccess: p.hasSecurityAccess,
        };
      };

      const report: string[] = [];
      for (const mode of ["create", "update"] as const) {
        // No preflight: 19 Bedrock files call TI functions v12 removed
        // (ExecuteCommand, CubeSetLogChanges, …). This checks what lands on
        // the server, not whether the code compiles there.
        const results = await install(dir, mode, false);
        for (const r of results) {
          const expected = mode === "create" ? "created" : "updated";
          const name = r.processName ?? path.basename(r.file, ".pro");
          if (r.status !== expected) {
            report.push(
              `${mode} ${want.get(name)?.file}: ${r.status} ${r.error ?? JSON.stringify((r as { preflightErrors?: unknown }).preflightErrors ?? "")}`,
            );
            want.delete(name);
          }
        }
        for (const [copy, { file, pro }] of want) {
          const got = parts(
            await exportTo(copy, path.join(root, `br-${mode}-${copy}.pro`)),
          );
          const exp = parts(pro);
          for (const k of Object.keys(exp) as Array<keyof typeof exp>) {
            if (JSON.stringify(exp[k]) !== JSON.stringify(got[k])) {
              report.push(
                `${mode} ${file}: ${k} ${JSON.stringify(exp[k]).slice(0, 160)} -> ${JSON.stringify(got[k]).slice(0, 160)}`,
              );
            }
          }
        }
      }
      console.log(
        `bedrock v${h.client.version}: ${files.length} files, ${report.length} findings\n${report.join("\n")}`,
      );
      expect(report).toEqual([]);
    },
    1_800_000,
  );
});
