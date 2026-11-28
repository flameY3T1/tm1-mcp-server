import { describe, it, expect } from "vitest";
import { buildDatasourceMembership } from "../../src/lib/callgraph/datasourceMembership.js";
import { elementKey } from "../../src/lib/callgraph/referenceIndex.js";

const noView = async () => {
  throw new Error("no view");
};
const noSubset = async () => {
  throw new Error("no subset");
};

describe("buildDatasourceMembership", () => {
  // A subset datasource on an alternate hierarchy is named `Dim:Hier`
  // (measured on 11.8); its members belong to the dimension.
  it("reads a Dim:Hier subset datasource from that hierarchy", async () => {
    const asked: string[][] = [];
    const m = await buildDatasourceMembership(
      {
        getViewDefinition: noView,
        getSubset: async (dim: string, hier: string, sub: string) => {
          asked.push([dim, hier, sub]);
          return {
            name: sub,
            dimensionName: dim,
            hierarchyName: hier,
            private: false,
            expression: undefined,
            elements: ["altOnly"],
            alias: undefined,
          };
        },
      },
      [
        {
          name: "P",
          type: "TM1DimensionSubset",
          sourceName: "Region:Alt",
          subset: "S1",
        },
      ],
    );
    expect(asked[0]).toEqual(["Region", "Alt", "S1"]);
    expect(m.byElement.get(elementKey("Region", "altOnly"))).toEqual([
      { process: "P", via: "subset-static" },
    ]);
    expect(m.fetchErrors).toEqual([]);
  });

  it("resolves a static subset datasource to exact elements", async () => {
    const m = await buildDatasourceMembership(
      {
        getViewDefinition: noView,
        getSubset: async (dim: string, _h: string, sub: string) => ({
          name: sub,
          dimensionName: dim,
          hierarchyName: dim,
          private: false,
          expression: undefined,
          elements: ["SuKanaele_C", "SuKanaele_D"],
          alias: undefined,
        }),
      },
      [
        {
          name: "P",
          type: "TM1DimensionSubset",
          sourceName: "Kanaele",
          subset: "sMy",
        },
      ],
    );
    expect(m.byElement.get(elementKey("Kanaele", "SuKanaele_C"))).toEqual([
      { process: "P", via: "subset-static" },
    ]);
  });

  it("resolves an MDX view datasource to literal members + flags computed selectors", async () => {
    const m = await buildDatasourceMembership(
      {
        getViewDefinition: async (cube: string, view: string) => ({
          cubeName: cube,
          viewName: view,
          private: false,
          type: "MDX" as const,
          mdx: "{ TM1FILTERBYLEVEL(TM1SUBSETALL([Zeit]),0) } * { [Kanaele].[SuKanaele_C] }",
        }),
        getSubset: noSubset,
      },
      [
        {
          name: "P",
          type: "TM1CubeView",
          sourceName: "ZusaetzlicheFahrten",
          view: "vMy",
        },
      ],
    );
    expect(m.byElement.get(elementKey("Kanaele", "SuKanaele_C"))).toEqual([
      { process: "P", via: "view-mdx" },
    ]);
    // Whole-MDX-VIEW datasource: not tied to a single axis → recorded under the "*" sentinel.
    expect([...(m.computedByProcess.get("P")?.get("*") ?? [])].sort()).toEqual([
      "TM1FILTERBYLEVEL",
      "TM1SUBSETALL",
    ]);
  });

  it("resolves a native view title's selectedElement exactly", async () => {
    const m = await buildDatasourceMembership(
      {
        getViewDefinition: async (cube: string, view: string) => ({
          cubeName: cube,
          viewName: view,
          private: false,
          type: "Native" as const,
          native: {
            titles: [{ dimensionName: "Szenario", selectedElement: "Ist" }],
            columns: [],
            rows: [],
          },
        }),
        getSubset: noSubset,
      },
      [{ name: "P", type: "TM1CubeView", sourceName: "C", view: "vT" }],
    );
    expect(m.byElement.get(elementKey("Szenario", "Ist"))).toEqual([
      { process: "P", via: "view-native-title" },
    ]);
  });

  it("does not enumerate a title's underlying subset — only the selected member is reported", async () => {
    let getSubsetCalled = false;
    const m = await buildDatasourceMembership(
      {
        getViewDefinition: async (cube: string, view: string) => ({
          cubeName: cube,
          viewName: view,
          private: false,
          type: "Native" as const,
          native: {
            titles: [
              {
                dimensionName: "Szenario",
                selectedElement: "Ist",
                subsetName: "sScenario",
              },
            ],
            columns: [],
            rows: [],
          },
        }),
        getSubset: async (dim: string, _h: string, sub: string) => {
          getSubsetCalled = true;
          return {
            name: sub,
            dimensionName: dim,
            hierarchyName: dim,
            private: false,
            expression: undefined,
            elements: ["Ist", "Plan", "Forecast"],
            alias: undefined,
          };
        },
      },
      [{ name: "P", type: "TM1CubeView", sourceName: "C", view: "vT" }],
    );
    expect(m.byElement.get(elementKey("Szenario", "Ist"))).toEqual([
      { process: "P", via: "view-native-title" },
    ]);
    expect(m.byElement.get(elementKey("Szenario", "Plan"))).toBeUndefined();
    expect(getSubsetCalled).toBe(false);
  });

  it("records a per-object fetch error without throwing", async () => {
    const m = await buildDatasourceMembership(
      {
        getViewDefinition: async () => {
          throw new Error("boom");
        },
        getSubset: noSubset,
      },
      [{ name: "P", type: "TM1CubeView", sourceName: "C", view: "vX" }],
    );
    expect(m.byElement.size).toBe(0);
    expect(m.fetchErrors).toEqual([
      { process: "P", object: "view C/vX", message: "boom" },
    ]);
  });
});

describe("buildDatasourceMembership — computed axis resolution (C1)", () => {
  it("resolves a computed native-axis expression via evaluateSetExpression", async () => {
    const calls: Array<{ cube: string; dim: string; set: string }> = [];
    const m = await buildDatasourceMembership(
      {
        getViewDefinition: async (cube: string, view: string) => ({
          cubeName: cube,
          viewName: view,
          private: false,
          type: "Native" as const,
          native: {
            titles: [],
            columns: [],
            rows: [
              {
                dimensionName: "Currency",
                hierarchyName: "Currency",
                expression: "{TM1FILTERBYLEVEL({TM1SUBSETALL([Currency])},0)}",
              },
            ],
          },
        }),
        getSubset: async () => {
          throw new Error("n/a");
        },
        evaluateSetExpression: async (
          cube: string,
          dim: string,
          set: string,
        ) => {
          calls.push({ cube, dim, set });
          return ["EUR", "CHF", "USD", "Group_CHF"];
        },
      },
      [
        {
          name: "P",
          type: "TM1CubeView",
          sourceName: "Cube_Inputs",
          view: "vC",
        },
      ],
    );
    expect(m.byElement.get(elementKey("Currency", "USD"))).toEqual([
      { process: "P", via: "view-native-computed" },
    ]);
    expect(calls).toEqual([
      {
        cube: "Cube_Inputs",
        dim: "Currency",
        set: "{TM1FILTERBYLEVEL({TM1SUBSETALL([Currency])},0)}",
      },
    ]);
    // computed selector still recorded (honest provenance) even though resolved
    expect([
      ...(m.computedByProcess.get("P")?.get("currency") ?? []),
    ]).toContain("TM1FILTERBYLEVEL");
  });

  it("without evaluateSetExpression, a computed axis stays flagged (no members)", async () => {
    const m = await buildDatasourceMembership(
      {
        getViewDefinition: async (cube: string, view: string) => ({
          cubeName: cube,
          viewName: view,
          private: false,
          type: "Native" as const,
          native: {
            titles: [],
            columns: [],
            rows: [
              {
                dimensionName: "Currency",
                hierarchyName: "Currency",
                expression: "{TM1FILTERBYLEVEL({TM1SUBSETALL([Currency])},0)}",
              },
            ],
          },
        }),
        getSubset: async () => {
          throw new Error("n/a");
        },
        // no evaluateSetExpression
      },
      [{ name: "P", type: "TM1CubeView", sourceName: "C", view: "vC" }],
    );
    expect(m.byElement.get(elementKey("Currency", "USD"))).toBeUndefined();
    expect([
      ...(m.computedByProcess.get("P")?.get("currency") ?? []),
    ]).toContain("TM1FILTERBYLEVEL");
  });

  it("eval failure is recorded in fetchErrors and does not throw", async () => {
    const m = await buildDatasourceMembership(
      {
        getViewDefinition: async (cube: string, view: string) => ({
          cubeName: cube,
          viewName: view,
          private: false,
          type: "Native" as const,
          native: {
            titles: [],
            columns: [],
            rows: [
              {
                dimensionName: "Currency",
                hierarchyName: "Currency",
                expression: "{DESCENDANTS([Currency])}",
              },
            ],
          },
        }),
        getSubset: async () => {
          throw new Error("n/a");
        },
        evaluateSetExpression: async () => {
          throw new Error("bad mdx");
        },
      },
      [{ name: "P", type: "TM1CubeView", sourceName: "C", view: "vC" }],
    );
    expect(m.byElement.size).toBe(0);
    expect(
      m.fetchErrors.some((e) => e.process === "P" && /eval/i.test(e.object)),
    ).toBe(true);
  });
});

describe("buildDatasourceMembership — shared objects", () => {
  it("fetches a view read by several processes once and keeps the process order", async () => {
    let viewCalls = 0;
    const m = await buildDatasourceMembership(
      {
        getViewDefinition: async (cube: string, view: string) => {
          viewCalls++;
          return {
            cubeName: cube,
            viewName: view,
            private: false,
            type: "MDX" as const,
            mdx: "{ [Region].[North] }",
          };
        },
        getSubset: noSubset,
      },
      ["P1", "P2", "P3"].map((name) => ({
        name,
        type: "TM1CubeView",
        sourceName: "Sales",
        // Same view in a different case is still the same view.
        view: name === "P2" ? "VSHARED" : "vShared",
      })),
    );
    expect(viewCalls).toBe(1);
    expect(m.byElement.get(elementKey("Region", "North"))).toEqual([
      { process: "P1", via: "view-mdx" },
      { process: "P2", via: "view-mdx" },
      { process: "P3", via: "view-mdx" },
    ]);
  });

  it("records a failed shared fetch once per process that needed it", async () => {
    const m = await buildDatasourceMembership(
      { getViewDefinition: noView, getSubset: noSubset },
      ["P1", "P2"].map((name) => ({
        name,
        type: "TM1DimensionSubset",
        sourceName: "Region",
        subset: "sGone",
      })),
    );
    expect(m.fetchErrors.map((e) => e.process)).toEqual(["P1", "P2"]);
  });
});
