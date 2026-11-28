// Live proof that tm1_trace_data_flow follows a datasource the Prolog sets
// (DataSourceType / DatasourceNameForServer / DatasourceCubeview), lists the
// ones only the run decides, and names the datasource objects it could not
// read. Everything is created under the SANDBOX prefix and swept in afterAll.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  getHarness,
  LIVE_ENABLED,
  SANDBOX,
  sweepSandbox,
  type LiveHarness,
} from "./harness.js";

const DIM = `${SANDBOX}_DF_DIM`;
const DIM2 = `${SANDBOX}_DF_DIM2`;
const DIM3 = `${SANDBOX}_DF_DIM3`;
const SRC = `${SANDBOX}_DF_SRC`;
const DST = `${SANDBOX}_DF_DST`;
const VIEW = `${SANDBOX}_DF_VIEW`;
const P_LIT = `${SANDBOX}_DF_LIT`;
const P_PARAM = `${SANDBOX}_DF_PARAM`;
const P_OTHER = `${SANDBOX}_DF_OTHER`;
const P_SUB = `${SANDBOX}_DF_SUB`;
const P_ALT = `${SANDBOX}_DF_ALT`;
const P_GONE = `${SANDBOX}_DF_GONE`;

describe.skipIf(!LIVE_ENABLED)(
  "live: trace_data_flow with Prolog datasources",
  () => {
    let h: LiveHarness;

    beforeAll(async () => {
      h = await getHarness();
      await sweepSandbox(h);
      await h.ok("tm1_create_dimension", { dimensionName: DIM });
      await h.ok("tm1_bulk_upsert_elements", {
        dimensionName: DIM,
        elements: [
          { name: "a", type: "Numeric" },
          { name: "b", type: "Numeric" },
        ],
      });
      for (const [d, el] of [
        [DIM2, "m"],
        [DIM3, "r"],
      ] as const) {
        await h.ok("tm1_create_dimension", { dimensionName: d });
        await h.ok("tm1_bulk_upsert_elements", {
          dimensionName: d,
          elements: [{ name: el, type: "Numeric" }],
        });
      }
      for (const cube of [SRC, DST])
        await h.ok("tm1_create_cube", {
          cubeName: cube,
          dimensions: [DIM, DIM2, DIM3],
        });
      // A subset datasource on an alternate hierarchy is named `Dim:Alt`.
      await h.ok("tm1_create_hierarchy", {
        dimensionName: DIM,
        hierarchyName: "Alt",
      });
      await h.ok("tm1_bulk_upsert_elements", {
        dimensionName: DIM,
        hierarchyName: "Alt",
        elements: [{ name: "altOnly", type: "Numeric" }],
      });
      await h.ok("tm1_create_subset", {
        dimensionName: DIM,
        hierarchyName: "Alt",
        subsetName: "S1",
        elements: ["altOnly"],
      });
      await h.ok("tm1_upsert_process", {
        processName: P_ALT,
        dataSource: {
          type: "TM1DimensionSubset",
          dataSourceNameForServer: `${DIM}:Alt`,
          subset: "S1",
        },
      });
      await h.ok("tm1_create_native_view", {
        cubeName: SRC,
        viewName: VIEW,
        titles: [{ dimension: DIM, elements: ["a", "b"], selected: "b" }],
        columns: [{ dimension: DIM2, elements: ["m"] }],
        rows: [{ dimension: DIM3, elements: ["r"] }],
      });
      const prolog = (server: string, view: string) =>
        `DataSourceType = 'VIEW';\nDatasourceNameForServer = ${server};\nDatasourceCubeview = ${view};`;
      const data = `CellPutN(1, '${DST}', 'a', 'm', 'r');`;
      await h.ok("tm1_upsert_process", {
        processName: P_LIT,
        prolog: prolog(`'${SRC}'`, `'${VIEW}'`),
        data,
      });
      await h.ok("tm1_upsert_process", {
        processName: P_PARAM,
        parameters: [{ name: "pSrc", type: "String", defaultValue: "" }],
        prolog: prolog("pSrc", `'${VIEW}'`),
        data,
      });
      await h.ok("tm1_upsert_process", {
        processName: P_GONE,
        prolog: prolog(`'${SRC}'`, `'${VIEW}_MISSING'`),
        data,
      });
      // Reads DST through a view only the run names: concerns DST, not SRC.
      await h.ok("tm1_upsert_process", {
        processName: P_OTHER,
        prolog: prolog(`'${DST}'`, "sView"),
      });
      // Reads some dimension through a subset: never a cube.
      await h.ok("tm1_upsert_process", {
        processName: P_SUB,
        parameters: [{ name: "pDim", type: "String", defaultValue: "" }],
        prolog:
          "DataSourceType = 'SUBSET';\nDatasourceNameForServer = pDim;\nDatasourceDimensionSubset = 'All';",
      });
      await h.ok("tm1_invalidate_callgraph_cache", {});
    }, 120_000);

    afterAll(async () => {
      await sweepSandbox(h);
    }, 120_000);

    it("the source cube shows the reader whose Prolog sets the view", async () => {
      const r = await h.ok("tm1_trace_data_flow", {
        cubeName: SRC,
        direction: "downstream",
      });
      const readers = r.json.downstream as Array<{ process: string }>;
      expect(readers).toContainEqual({
        process: P_LIT,
        targetCubes: [DST],
        readsVia: "datasource",
        datasourceSetInCode: true,
      });
      expect(r.json.unresolvedDatasources).toContainEqual({
        process: P_PARAM,
        variable: "DatasourceNameForServer",
        expr: "pSrc",
      });
      const listed = (
        r.json.unresolvedDatasources as Array<{ process: string }>
      ).map((u) => u.process);
      expect(listed).not.toContain(P_OTHER);
      expect(listed).not.toContain(P_SUB);
      const own = await h.ok("tm1_trace_data_flow", {
        cubeName: DST,
        direction: "downstream",
      });
      expect(own.json.unresolvedDatasources).toContainEqual({
        process: P_OTHER,
        variable: "DatasourceCubeview",
        expr: "sView",
      });
    });

    it("the target cube names the source cube the Prolog reads from", async () => {
      const r = await h.ok("tm1_trace_data_flow", {
        cubeName: DST,
        direction: "upstream",
      });
      const lit = (r.json.upstream as Array<{ process: string }>).find(
        (w) => w.process === P_LIT,
      );
      expect(lit).toMatchObject({
        sourceCubes: [SRC],
        datasourceType: "TM1CubeView",
        datasourceSetInCode: true,
      });
    });

    it("element tracing reads the view the Prolog sets, and names a view that is missing", async () => {
      const r = await h.ok("tm1_trace_data_flow", {
        cubeName: SRC,
        dimension: DIM,
        element: "b",
      });
      const touching = r.json.element.processes as Array<{
        process: string;
        via?: string[];
      }>;
      expect(touching.find((p) => p.process === P_LIT)?.via).toContain(
        "view-native-title",
      );
      expect(r.json.unresolvedDatasources).toContainEqual({
        process: P_SUB,
        variable: "DatasourceNameForServer",
        expr: "pDim",
      });
      expect(r.json.element.datasourceFetchErrors).toContainEqual(
        expect.objectContaining({
          process: P_GONE,
          object: `view ${SRC}/${VIEW}_MISSING`,
        }),
      );
    });

    it("element tracing reads a subset datasource on an alternate hierarchy", async () => {
      const r = await h.ok("tm1_trace_data_flow", {
        cubeName: SRC,
        dimension: DIM,
        element: "altOnly",
      });
      expect(r.json.element.processes).toContainEqual({
        process: P_ALT,
        funcNames: [],
        access: ["source"],
        via: ["subset-static"],
      });
    });
  },
);
