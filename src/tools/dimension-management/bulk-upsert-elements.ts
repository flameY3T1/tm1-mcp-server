import { z } from "zod";
import { withToolHint } from "../error-format.js";
import { actionResponse } from "../format.js";
import { IDEMPOTENT_DESTRUCTIVE } from "../annotations.js";
import { MutationResultSchema } from "../schemas/items.js";
import { defineTool } from "../define-tool.js";

const ElementSchema = z.object({
  name: z.string().describe("Element name"),
  type: z
    .enum(["Numeric", "String", "Consolidated"])
    .describe("N=numeric leaf, C=consolidated/parent, S=string"),
  components: z
    .array(
      z.object({
        name: z.string().describe("Child element name"),
        weight: z
          .number()
          .default(1)
          .describe("Consolidation weight (default: 1)"),
      }),
    )
    .optional()
    .describe(
      "Child elements for a Consolidated element. REPLACES the full existing child set (verified live: passing [X,Y] drops any current children not in the list — it does not append). Omit or pass an empty array to leave existing children unchanged. To add one child, list the complete intended set.",
    ),
});

export const registerBulkUpsertElements = defineTool({
  name: "tm1_bulk_upsert_elements",
  description: [
    "Create or update multiple elements in a TM1 hierarchy in bulk, in list order (any order of leaves and consolidations): missing elements are created in one atomic request, then types, components and weights are applied.",
    "Existing elements are updated; a type change is reported in typeChanges.",
    "Checked before anything is written: a child that exists nowhere, a String child or a cycle, an element under a consolidation turning String, and a consolidation with children turning Numeric/String (that drops its children; allowed only with allowStructureLoss).",
    "A type change discards the element's cell values. dryRun returns the plan, including which children each existing consolidation would lose, without writing.",
    "For a Consolidated element, a non-empty components list REPLACES its full child set (existing children not listed are dropped); omit components to leave children unchanged.",
  ],
  annotations: IDEMPOTENT_DESTRUCTIVE,
  output: MutationResultSchema,
  input: {
    dimensionName: z.string().describe("Dimension name"),
    hierarchyName: z
      .string()
      .optional()
      .describe("Hierarchy name (defaults to dimension name)"),
    elements: z
      .array(ElementSchema)
      .min(1)
      .describe("Elements to create or update"),
    dryRun: z
      .boolean()
      .optional()
      .describe(
        "Run every check and return the plan (create, update, typeChanges, childrenReplaced) without writing anything.",
      ),
    allowStructureLoss: z
      .boolean()
      .optional()
      .describe(
        "Let a consolidation that has children become Numeric or String. TM1 then drops its children; refused without this.",
      ),
  },
  handler: async (
    { dimensionName, hierarchyName, elements, dryRun, allowStructureLoss },
    tm1Client,
  ) => {
    const hier = hierarchyName ?? dimensionName;
    const { typeChanges, plan } = await withToolHint(
      tm1Client.elements.bulkUpsert(dimensionName, hier, elements, {
        ...(dryRun ? { dryRun } : {}),
        ...(allowStructureLoss ? { allowStructureLoss } : {}),
      }),
      "Bulk upsert failed. A VALIDATION_ERROR wrote nothing. Otherwise check the dimension and hierarchy names (tm1_list_dimensions); a failure in the type or components step can leave earlier entries applied, so read back with tm1_get_hierarchy.",
    );
    const counts = {
      N: elements.filter((e) => e.type === "Numeric").length,
      C: elements.filter((e) => e.type === "Consolidated").length,
      S: elements.filter((e) => e.type === "String").length,
    };
    if (plan) {
      return actionResponse({
        success: true,
        dryRun: true,
        dimensionName,
        hierarchyName: hier,
        total: elements.length,
        counts,
        plan,
        ...(typeChanges.length > 0 && {
          warning: `${typeChanges.length} element(s) would change type; TM1 discards their existing cell values.`,
        }),
      });
    }
    return actionResponse({
      success: true,
      dimensionName,
      hierarchyName: hier,
      total: elements.length,
      counts,
      // Existing elements whose Type was changed in place. Every type change
      // discards the element's cell values (measured), so surface it.
      typeChanges,
      ...(typeChanges.length > 0 && {
        warning: `${typeChanges.length} element(s) had their type changed in place; any existing cell values of those elements were discarded.`,
      }),
    });
  },
});
