import { z } from "zod";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { DefaultMembersBulkResultSchema } from "../schemas/items.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";

export const registerResolveDefaultMembers = defineTool({
  name: "tm1_resolve_default_members",
  description: [
    "Resolve N hierarchies' effective default members in parallel from one tool call; pass items:[{dimensionName}] with a single entry for a one-off lookup.",
    "Designed for view-construction workflows where 8+ slicer dimensions previously required dozens of sequential round-trips.",
    "Each result carries its own source/confidence/alternatives so callers can audit per-dimension reliability. resolved.name is always the member TM1 uses; source=defined only when a stored default member is in effect.",
    "Per-item failures surface as result entries with an `error` field instead of `resolved`; the call itself does not fail unless input is empty/invalid.",
  ],
  annotations: READ_ONLY,
  output: DefaultMembersBulkResultSchema,
  input: {
    items: z
      .array(
        z.object({
          dimensionName: z.string(),
          hierarchyName: z.string().optional(),
        }),
      )
      .min(1)
      .max(64)
      .describe(
        "List of {dimensionName, hierarchyName?} pairs. Capped at 64 per call to bound parallelism.",
      ),
  },
  handler: async ({ items }, tm1Client) => {
    const settled = await Promise.allSettled(
      items.map((it) =>
        tm1Client.dimensions.resolveDefaultMember(
          it.dimensionName,
          it.hierarchyName,
        ),
      ),
    );
    const results = settled.map((s, i) => {
      if (s.status === "fulfilled") return s.value;
      const err: unknown = s.reason;
      const item = items[i]!; // settled.length === items.length
      const message = err instanceof Error ? err.message : String(err);
      const code = err instanceof TM1Error ? err.code : TM1ErrorCode.TM1_ERROR;
      return {
        dimension: item.dimensionName,
        hierarchy: item.hierarchyName ?? item.dimensionName,
        error: { code, message },
      };
    });
    return {
      content: [{ type: "text" as const, text: JSON.stringify({ results }) }],
    };
  },
});
