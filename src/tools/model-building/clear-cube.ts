import { z } from "zod";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { actionResponse } from "../format.js";
import { CONFIRM_SCHEMA, requireConfirm } from "../confirm.js";
import { DESTRUCTIVE } from "../annotations.js";
import { MutationResultSchema } from "../schemas/items.js";
import { defineTool } from "../define-tool.js";

export const registerClearCube = defineTool({
  name: "tm1_clear_cube",
  description: [
    "Wipe every cell in a cube; there is no partial clear.",
    "FINAL: TM1 has no undo, and the next SaveDataAll writes the empty cube to disk.",
    "For part of a cube, run a TI process with tm1_execute_process instead.",
    "Pass confirm=<cube name verbatim>. Before: tm1_get_cube_stats to see what you would wipe.",
  ],
  annotations: DESTRUCTIVE,
  output: MutationResultSchema,
  input: {
    cubeName: z.string().describe("Cube to empty completely"),
    ...CONFIRM_SCHEMA,
    timeoutMs: z
      .number()
      .int()
      .min(1000)
      .max(3600000)
      .optional()
      .describe(
        "Override the default 30s request timeout (ms, 1000–3600000). A clear that outlasts it keeps running on the server and still empties the cube; the call then reports a timeout instead of success.",
      ),
    // Removed in 4.0.0, still DECLARED so a stored old call is refused instead
    // of silently widened: the SDK strips properties the schema does not
    // mention, so an undeclared field reaches the handler as if it was never
    // sent — and a region clear would become a full wipe.
    dimensions: z
      .array(z.string())
      .optional()
      .describe("REMOVED — passing this fails the call. Do not send it."),
    tuples: z
      .array(z.array(z.string()))
      .optional()
      .describe("REMOVED — passing this fails the call. Do not send it."),
  },
  handler: async (
    { cubeName, confirm, timeoutMs, dimensions, tuples },
    tm1Client,
  ) => {
    if (dimensions !== undefined || tuples !== undefined) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message:
          "tm1_clear_cube no longer takes `dimensions`/`tuples`, and this call was NOT executed. Sending them once meant a region clear, which the server never supported; ignoring them here would empty the whole cube instead.",
        hint: "To empty the whole cube, repeat the call with cubeName and confirm only. To empty part of it, run a TI process with CubeClearData()/view-based logic via tm1_execute_process.",
      });
    }
    requireConfirm(confirm, cubeName, "cube");
    await tm1Client.cubes.clear(
      cubeName,
      timeoutMs !== undefined ? { timeoutMs } : undefined,
    );
    return actionResponse({ success: true, cubeName, summary: "all cells" });
  },
});
