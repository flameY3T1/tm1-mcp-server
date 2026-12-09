import { z } from "zod";
import { withToolHint } from "../error-format.js";
import { CheckFeedersResultSchema } from "../schemas/items.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";

export const registerCheckFeeders = defineTool({
  name: "tm1_check_feeders",
  description: [
    "Check the feeders of a cell: returns the underlying cells with feeder problems, fed=false marking a broken or missing feeder (the classic cause of empty consolidated/rule cells). An empty result means no problems.",
    "Per-cell runtime check; complements tm1_audit_feeders (static rule analysis).",
    "Elements in cube dimension order (tm1_list_cubes); see `elements` for alternate hierarchies.",
    "Related: tm1_trace_feeders (statements involved), tm1_trace_cell_calculation (why a cell has value X).",
  ],
  annotations: READ_ONLY,
  output: CheckFeedersResultSchema,
  input: {
    cubeName: z.string().describe("Name of the TM1 cube"),
    elements: z
      .array(z.string())
      .describe(
        "Element names for each dimension of the cube, in cube dimension order. Sandboxes may be left out (bound to Base). Prefix with a hierarchy to leave the default one: 'AltHier:Elem'. The split takes the first colon: 'Region:A:B' is element 'A:B' of hierarchy Region.",
      ),
    timeoutMs: z
      .number()
      .int()
      .min(1000)
      .max(3600000)
      .optional()
      .describe(
        "Override the default request timeout (ms, 1000–3600000). Checks over deep consolidations can be slow.",
      ),
  },
  handler: async ({ cubeName, elements, timeoutMs }, tm1Client, extra) => {
    const fedCells = await withToolHint(
      tm1Client.cells.checkFeeders(cubeName, elements, {
        signal: extra?.signal,
        ...(timeoutMs ? { timeoutMs } : {}),
      }),
      `CheckFeeders failed for cube '${cubeName}'. Verify dimension order/elements via tm1_list_cubes.`,
    );
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              count: fedCells.length,
              unfedCount: fedCells.filter((c) => !c.fed).length,
              fedCells,
            },
            null,
            2,
          ),
        },
      ],
    };
  },
});
