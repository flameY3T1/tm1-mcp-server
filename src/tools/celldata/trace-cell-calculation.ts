import { z } from "zod";
import { withToolHint } from "../error-format.js";
import { CalculationTraceResultSchema } from "../schemas/items.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";

export const registerTraceCellCalculation = defineTool({
  name: "tm1_trace_cell_calculation",
  description: [
    "Trace how a cell value is calculated: recursive component tree with type (Consolidation/Rule/Simple), status, value and the rule statements involved — answers 'why is this cell X / empty?'.",
    "maxDepth/maxComponents cut the tree; truncated=true marks cut branches (re-run from that tuple to drill deeper).",
    "A consolidation lists its leaves without weights (TM1 returns none), so their sum can differ from its value; tm1_get_hierarchy shows the weights.",
    "Elements in cube dimension order (tm1_list_cubes); see `elements` for alternate hierarchies.",
    "Related: tm1_check_feeders / tm1_trace_feeders for feeder issues, tm1_get_cube_rules for the full rules.",
  ],
  annotations: READ_ONLY,
  output: CalculationTraceResultSchema,
  input: {
    cubeName: z.string().describe("Name of the TM1 cube"),
    elements: z
      .array(z.string())
      .describe(
        "Element names for each dimension of the cube, in cube dimension order. Sandboxes may be left out (bound to Base). Prefix with a hierarchy to leave the default one: 'AltHier:Elem'. The split takes the first colon: 'Region:A:B' is element 'A:B' of hierarchy Region.",
      ),
    maxDepth: z
      .number()
      .int()
      .min(1)
      .max(10)
      .optional()
      .describe(
        "Maximum component-tree depth to return (default 3). Deep consolidations explode quickly.",
      ),
    maxComponents: z
      .number()
      .int()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Maximum components per node (default 20). Excess children are dropped and the node marked truncated.",
      ),
    timeoutMs: z
      .number()
      .int()
      .min(1000)
      .max(3600000)
      .optional()
      .describe(
        "Override the default request timeout (ms, 1000–3600000). Traces over deep consolidations can be slow.",
      ),
  },
  handler: async (
    { cubeName, elements, maxDepth, maxComponents, timeoutMs },
    tm1Client,
    extra,
  ) => {
    const tree = await withToolHint(
      tm1Client.cells.traceCellCalculation(
        cubeName,
        elements,
        maxDepth,
        maxComponents,
        {
          signal: extra?.signal,
          ...(timeoutMs ? { timeoutMs } : {}),
        },
      ),
      `TraceCellCalculation failed for cube '${cubeName}'. Verify dimension order/elements via tm1_list_cubes.`,
    );
    return {
      content: [{ type: "text" as const, text: JSON.stringify(tree) }],
    };
  },
});
