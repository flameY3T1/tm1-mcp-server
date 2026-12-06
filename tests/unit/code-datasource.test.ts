import { describe, it, expect } from "vitest";
import {
  applyCodeDatasources,
  extractCodeDatasource,
} from "../../src/lib/callgraph/codeDatasource.js";
import {
  traceDataFlow,
  type DataSourceEntry,
} from "../../src/lib/callgraph/dataFlow.js";
import { buildReferenceIndex } from "../../src/lib/callgraph/referenceIndex.js";

const NONE = (name: string): DataSourceEntry => ({ name, type: "None" });
const apply = (
  prolog: string,
  params: string[] = [],
  stored: DataSourceEntry = NONE("P"),
) => {
  const cd = extractCodeDatasource(prolog, params);
  return applyCodeDatasources([stored], new Map(cd ? [["p", cd]] : []));
};

describe("datasource set in the Prolog", () => {
  it("a literal view on another cube replaces the stored datasource", () => {
    const { effective, unresolved } = apply(
      "DataSourceType = 'VIEW';\nDatasourceNameForServer = 'Sales';\nDatasourceCubeview = 'zExport';",
    );
    expect(effective).toEqual([
      {
        name: "P",
        type: "TM1CubeView",
        sourceName: "Sales",
        view: "zExport",
        subset: undefined,
        setInCode: true,
      },
    ]);
    expect(unresolved).toEqual([]);
  });

  it("folds constant concatenation through a local variable, any case", () => {
    const { effective } = apply(
      "sCube = 'Sales' | '_' | 'Plan';\ndatasourcetype = 'view';\nDATASOURCENAMEFORSERVER = sCube;",
    );
    expect(effective[0]).toMatchObject({
      type: "TM1CubeView",
      sourceName: "Sales_Plan",
    });
  });

  it("a parameter is reported, not guessed from its default", () => {
    const { effective, unresolved } = apply(
      "DataSourceType = 'VIEW';\nDatasourceNameForServer = pSrcCube;\nDatasourceCubeview = 'v';",
      ["pSrcCube"],
    );
    expect(effective[0]).toMatchObject({ type: "TM1CubeView" });
    expect(effective[0].sourceName).toBeUndefined();
    expect(unresolved).toEqual([
      { process: "P", variable: "DatasourceNameForServer", expr: "pSrcCube" },
    ]);
  });

  it("differing assignments (IF branches) count as unresolved", () => {
    const { unresolved } = apply(
      "DataSourceType = 'VIEW';\nIF(pX = 1);\n  DatasourceNameForServer = 'A';\nELSE;\n  DatasourceNameForServer = 'B';\nENDIF;",
      ["pX"],
    );
    expect(unresolved).toEqual([
      {
        process: "P",
        variable: "DatasourceNameForServer",
        expr: "'A' / 'B'",
      },
    ]);
  });

  it("keeps the stored type when the Prolog only renames the view", () => {
    const { effective, unresolved } = apply(
      "DatasourceCubeview = 'zOther';",
      [],
      { name: "P", type: "TM1CubeView", sourceName: "Sales", view: "zDefault" },
    );
    expect(effective[0]).toMatchObject({
      type: "TM1CubeView",
      sourceName: "Sales",
      view: "zOther",
    });
    expect(unresolved).toEqual([]);
  });

  it("a computed file name for an ASCII source does not matter to cube flow", () => {
    const { effective, unresolved } = apply(
      "DataSourceType = 'CHARACTERDELIMITED';\nDatasourceNameForServer = sDir | pFile;",
      ["pFile"],
    );
    expect(effective[0]).toMatchObject({ type: "ASCII" });
    expect(unresolved).toEqual([]);
  });

  it("ignores commented assignments and processes without any", () => {
    expect(
      extractCodeDatasource("# DatasourceNameForServer = 'X';\nnX = 1;", []),
    ).toBeUndefined();
  });

  it("a scope keeps open datasources that cannot concern the trace out", () => {
    const prologs: Record<string, string> = {
      openCube: "DataSourceType = 'VIEW';\nDatasourceNameForServer = pCube;",
      otherCube:
        "DataSourceType = 'VIEW';\nDatasourceNameForServer = 'Other';\nDatasourceCubeview = sView;",
      thisCube:
        "DataSourceType = 'VIEW';\nDatasourceNameForServer = 'sales';\nDatasourceCubeview = sView;",
      openSubset:
        "DataSourceType = 'SUBSET';\nDatasourceNameForServer = pDim | ':' | pHier;",
      otherSubset:
        "DataSourceType = 'SUBSET';\nDatasourceNameForServer = 'Region:Alt';\nDatasourceDimensionSubset = pSub;",
      file: "DataSourceType = 'POSITIONDELIMITED';\nDatasourceNameForServer = pFile;",
    };
    const byProcess = new Map(
      Object.entries(prologs).map(([n, code]) => [
        n.toLowerCase(),
        extractCodeDatasource(code, [
          "pCube",
          "pDim",
          "pHier",
          "pSub",
          "pFile",
        ])!,
      ]),
    );
    const stored = Object.keys(prologs).map(NONE);
    const listed = (scope: { cube: string; dimension?: string }) => [
      ...new Set(
        applyCodeDatasources(stored, byProcess, scope).unresolved.map(
          (u) => u.process,
        ),
      ),
    ];
    expect(listed({ cube: "Sales" })).toEqual(["openCube", "thisCube"]);
    expect(listed({ cube: "Sales", dimension: "region" })).toEqual([
      "openCube",
      "thisCube",
      "openSubset",
      "otherSubset",
    ]);
    expect(listed({ cube: "Sales", dimension: "Product" })).toEqual([
      "openCube",
      "thisCube",
      "openSubset",
    ]);
  });

  it("a view the Prolog sets shows up as a datasource read in the flow", async () => {
    const index = await buildReferenceIndex({
      fetchProcesses: async () => [
        {
          name: "Copy",
          prolog:
            "DataSourceType = 'VIEW';\nDatasourceNameForServer = 'Src';\nDatasourceCubeview = 'v';",
          metadata: "",
          data: "CellPutN(1, 'Dst', 'a', 'b');",
          epilog: "",
          parameters: [],
        },
      ],
      fetchCubesWithRules: async () => [],
    });
    const { effective } = applyCodeDatasources(
      [NONE("Copy")],
      index.codeDatasourceByProcess,
    );
    const down = traceDataFlow(index, effective, "Src", "downstream");
    expect(down.downstream).toEqual([
      {
        process: "Copy",
        targetCubes: ["Dst"],
        readsVia: "datasource",
        datasourceSetInCode: true,
      },
    ]);
    const up = traceDataFlow(index, effective, "Dst", "upstream");
    expect(up.upstream?.[0]).toMatchObject({
      process: "Copy",
      sourceCubes: ["Src"],
      datasourceType: "TM1CubeView",
      datasourceSetInCode: true,
    });
  });

  it("reads an assignment whose value sits on the next line", () => {
    const { effective, unresolved } = apply(
      "DataSourceType =\n  'VIEW';\nDatasourceNameForServer =\n  'Sales' |\n  '_Plan';\nDatasourceCubeview = 'v';",
    );
    expect(effective[0]).toMatchObject({
      type: "TM1CubeView",
      sourceName: "Sales_Plan",
    });
    expect(unresolved).toEqual([]);
  });

  it("an assignment under IF keeps the stored cube possible, for either trace", () => {
    const stored: DataSourceEntry = {
      name: "P",
      type: "TM1CubeView",
      sourceName: "StoredCube",
      view: "v",
    };
    const cd = extractCodeDatasource(
      "IF(pOther = 1);\n  DatasourceNameForServer = 'OtherCube';\nENDIF;",
      ["pOther"],
    )!;
    for (const cube of ["StoredCube", "OtherCube"]) {
      const { effective, unresolved } = applyCodeDatasources(
        [stored],
        new Map([["p", cd]]),
        { cube },
      );
      expect(effective[0].sourceName).toBeUndefined();
      expect(unresolved).toEqual([
        {
          process: "P",
          variable: "DatasourceNameForServer",
          expr: "'OtherCube'",
        },
      ]);
    }
  });

  it("an assignment after ENDIF is certain again", () => {
    const { effective } = apply(
      "IF(pX = 1);\n  sTmp = 'a';\nENDIF;\nDataSourceType = 'VIEW';\nDatasourceNameForServer = 'Sales';",
      ["pX"],
    );
    expect(effective[0]).toMatchObject({
      type: "TM1CubeView",
      sourceName: "Sales",
    });
  });

  it("reads several statements on one line, a one-line IF and a # in a name", () => {
    const { effective, unresolved } = apply(
      "IF(pX = 1); sTmp = 'a'; ENDIF;\nDataSourceType = 'VIEW'; DatasourceNameForServer = 'C#1';",
      ["pX"],
    );
    expect(effective[0]).toMatchObject({
      type: "TM1CubeView",
      sourceName: "C#1",
    });
    expect(unresolved).toEqual([]);
    const cond = apply(
      "DataSourceType = 'VIEW';\nIF(pX = 1); DatasourceNameForServer = 'A'; ENDIF;",
      ["pX"],
    );
    expect(cond.unresolved.map((u) => u.variable)).toEqual([
      "DatasourceNameForServer",
    ]);
  });
});
