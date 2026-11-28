import { z } from "zod";
import { buildIndexFromTM1 } from "../../lib/callgraph/tm1-adapter.js";
import { traceDataFlow } from "../../lib/callgraph/dataFlow.js";
import { applyCodeDatasources } from "../../lib/callgraph/codeDatasource.js";
import {
  buildDatasourceMembership,
  type DatasourceMembership,
} from "../../lib/callgraph/datasourceMembership.js";
import { membersFromAxis } from "../../lib/callgraph/mdxMembers.js";
import { tm1NameKey } from "../../lib/tm1-name.js";
import { escapeMdxName } from "../../lib/mdx.js";
import { DataFlowResultSchema } from "../schemas/items.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";

// Per-direction ceiling. Flow rows carry a process name plus cube/element
// arrays, so they are heavier than a list row — this sits well below the
// list-tool cap on purpose.
const FLOW_MAX_ITEMS = 500;

export const registerTraceDataFlow = defineTool({
  name: "tm1_trace_data_flow",
  description: [
    "Trace data flow into and out of a cube in one call, instead of analyze_object_usage + N× get_process_code.",
    "downstream: processes that READ the cube and which cubes they WRITE to (where the data flows next).",
    "upstream: processes that WRITE the cube and where they SOURCE data (read cubes + datasource).",
    "Combines code-level CellGet/CellPut/DB access with each process's datasource, so view-sourced reads",
    "(a TM1CubeView datasource with no CellGet in the code) are caught too, also when the Prolog sets the datasource (DataSourceType, DatasourceNameForServer, …; marked datasourceSetInCode).",
    "A datasource the Prolog sets from a parameter or a computed value is listed in unresolvedDatasources, not guessed. Read-only.",
    "Pass element+dimension to also get which processes touch that element via in-code subset-membership calls.",
    "Each touching process is tagged access=source|write|zero-out|indeterminate so a zero-out is not mistaken for a read-source.",
    "Element tracing also resolves view/subset datasources (native-view titles + static subsets exactly; MDX views/subsets by literal member; computed selectors are flagged, not resolved).",
    "With resolveComputed=true, computed native-view axis selectors are resolved to exact members (via 'view-native-computed'); otherwise they stay flagged in computedInProcesses.",
  ],
  annotations: READ_ONLY,
  output: DataFlowResultSchema,
  input: {
    cubeName: z.string().describe("Cube to trace (case-insensitive)"),
    direction: z
      .enum(["upstream", "downstream", "both"])
      .optional()
      .default("both")
      .describe(
        "'downstream': readers → their write targets. 'upstream': writers → their data sources. 'both' (default).",
      ),
    includeControl: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "Include control processes (names starting with '}') when building the index. Default: false.",
      ),
    element: z
      .string()
      .optional()
      .describe(
        "Element name to trace. With 'dimension', results add which processes touch this element via in-code subset-membership calls (SubsetElementInsert/Add/Delete).",
      ),
    dimension: z
      .string()
      .optional()
      .describe(
        "Owning dimension of 'element' (required when 'element' is set).",
      ),
    resolveDatasourceMembership: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "When tracing an element, also resolve server-side view/subset datasources (extra fetches; sources that cannot hold the dimension are skipped). Default true; set false to skip for speed.",
      ),
    resolveComputed: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "When tracing an element, additionally RESOLVE computed native-view axis selectors (e.g. TM1FILTERBYLEVEL/DESCENDANTS) by live-evaluating just that dimension's set against the view's cube (read-only). Off by default (extra queries). Only affects native-view axis expressions; stored subsets are already resolved exactly.",
      ),
    elementAccess: z
      .array(z.enum(["source", "write", "zero-out", "indeterminate"]))
      .optional()
      .describe(
        "Element roles to include (default source+write+zero-out). Add 'indeterminate' to also list processes that build the subset but whose use we could not classify (NOT proof of no use).",
      ),
    limit: z
      .number()
      .int()
      .positive()
      .max(FLOW_MAX_ITEMS)
      .optional()
      .default(FLOW_MAX_ITEMS)
      .describe(
        `Max entries per direction (default ${FLOW_MAX_ITEMS}). counts stay unclipped; truncated=true says the cap bit.`,
      ),
  },
  handler: async (
    {
      cubeName,
      direction,
      includeControl,
      element,
      dimension,
      resolveDatasourceMembership,
      resolveComputed,
      elementAccess,
      limit,
    },
    tm1Client,
  ) => {
    if (element && !dimension) {
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: "When 'element' is set, 'dimension' is required (element names are only unique within a dimension).",
          },
        ],
      };
    }
    const [index, storedDs] = await Promise.all([
      buildIndexFromTM1(tm1Client, { includeControl }),
      tm1Client.processes.listDataSources(includeControl),
    ]);
    // What each process really reads: the stored datasource, overlaid with
    // the one its Prolog sets.
    const { effective: dsList, unresolved: allUnresolved } =
      applyCodeDatasources(storedDs, index.codeDatasourceByProcess);
    // Only what can concern this trace. A view (or an open type) reads a
    // cube: listed when that cube is open or is this one. A subset reads a
    // dimension: listed only for an element trace, when that dimension is
    // open or is the traced one. A file or ODBC source never.
    const dsOf = new Map(dsList.map((ds) => [tm1NameKey(ds.name), ds]));
    const openOrIs = (name: string | undefined, want: string) =>
      name === undefined || tm1NameKey(name) === tm1NameKey(want);
    const unresolvedDatasources = allUnresolved.filter((u) => {
      const ds = dsOf.get(tm1NameKey(u.process));
      if (!ds) return false;
      if (ds.type === "TM1CubeView" || ds.type === "Unknown")
        return openOrIs(ds.sourceName, cubeName);
      if (ds.type === "TM1DimensionSubset")
        return (
          dimension !== undefined &&
          openOrIs(ds.sourceName?.split(":")[0], dimension)
        );
      return false;
    });

    let datasourceMembership: DatasourceMembership | undefined;
    if (element && dimension && resolveDatasourceMembership) {
      // Only a source that can hold the dimension can read the element: a view
      // on a cube without it, or a subset of another dimension, is skipped
      // instead of fetched. Unknown cubes stay in, so their error is reported.
      const dimKey = tm1NameKey(dimension);
      const cubeHasDim = new Map(
        (await tm1Client.cubes.list()).map((c) => [
          tm1NameKey(c.name),
          c.dimensions.some((d) => tm1NameKey(d) === dimKey),
        ]),
      );
      const relevant = dsList.filter((ds) =>
        ds.type === "TM1CubeView"
          ? cubeHasDim.get(tm1NameKey(ds.sourceName ?? "")) !== false
          : ds.type === "TM1DimensionSubset"
            ? tm1NameKey(ds.sourceName ?? "") === dimKey
            : true,
      );
      datasourceMembership = await buildDatasourceMembership(
        {
          getViewDefinition: (cube, view) =>
            tm1Client.views.getDefinition(cube, view),
          getSubset: (dim, hier, sub) => tm1Client.subsets.get(dim, hier, sub),
          ...(resolveComputed
            ? {
                evaluateSetExpression: async (
                  cube: string,
                  dim: string,
                  mdxSet: string,
                ): Promise<string[]> => {
                  const res = await tm1Client.cells.executeMdx(
                    `SELECT {${mdxSet}} ON 0 FROM [${escapeMdxName(cube)}]`,
                    1,
                  );
                  return membersFromAxis(res, dim);
                },
              }
            : {}),
        },
        relevant,
      );
    }

    const flow = traceDataFlow(
      index,
      dsList,
      cubeName,
      direction,
      element && dimension
        ? {
            element: { dimension, name: element },
            ...(elementAccess ? { elementAccess } : {}),
            ...(datasourceMembership ? { datasourceMembership } : {}),
          }
        : undefined,
    );

    // An element filter that found hits is meaningful output on its own — don't let
    // a cube with no up/downstream flow overwrite it with a contradictory "not found" hint.
    const elementHasHits = (flow.element?.processes.length ?? 0) > 0;
    const empty =
      !elementHasHits &&
      (flow.counts.upstream ?? 0) === 0 &&
      (flow.counts.downstream ?? 0) === 0;
    const hint = empty
      ? `No data flow found for '${cubeName}'. Check the cube name, or set includeControl=true if it is touched only by control (}) processes.`
      : undefined;

    // This tool had no limit, offset or summary mode at all — on a large
    // model it returned every reader and every writer of a cube in one
    // response. Clip the two arrays but leave `counts` alone: the caller
    // still sees the true totals, so a clipped answer is visibly partial
    // rather than quietly wrong.
    const clip = <T>(rows: T[] | undefined): T[] | undefined =>
      rows && rows.length > limit ? rows.slice(0, limit) : rows;
    const truncated =
      (flow.upstream?.length ?? 0) > limit ||
      (flow.downstream?.length ?? 0) > limit ||
      unresolvedDatasources.length > limit;

    const payload = {
      ...flow,
      ...(flow.upstream ? { upstream: clip(flow.upstream) } : {}),
      ...(flow.downstream ? { downstream: clip(flow.downstream) } : {}),
      ...(unresolvedDatasources.length
        ? { unresolvedDatasources: clip(unresolvedDatasources) }
        : {}),
      ...(truncated ? { truncated } : {}),
      ...(hint ? { hint } : {}),
    };
    return {
      content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    };
  },
});
