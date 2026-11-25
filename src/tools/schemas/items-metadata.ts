// Metadata-domain item/result schemas: cubes, dimensions, hierarchies,
// elements, attributes, rules, cube stats and hierarchy navigation.
import { z } from "zod";
export {
  ElementAttributeValueSchema,
  ElementStatsSchema,
} from "../../schemas/metadata.js";
import {
  CubeSchema,
  DimensionSchema,
  HierarchyElementSchema as HierarchyElementBase,
  HierarchySchema as HierarchyBase,
} from "../../schemas/metadata.js";

// Published list item = the canonical shape with the projections tm1_list_cubes
// offers made optional. Derived, so a new cube field cannot reach the client
// without appearing here.
export const CubeItemSchema = CubeSchema.partial({
  // Omitted when caller sets includeDimensions=false on tm1_list_cubes.
  dimensions: true,
});

// `lastUpdated` is only attached when the caller asks for it — but it IS part
// of the payload then, so the published schema has to carry it (a strict
// schema that omits it makes the client reject the whole response).
export const DimensionItemSchema = DimensionSchema;

// parents/children are omitted when the caller passes compact=true to
// tm1_get_hierarchy.
export const HierarchyElementSchema = HierarchyElementBase.partial({
  parents: true,
  children: true,
});

// The tool wraps the canonical hierarchy in a page envelope.
export const HierarchySchema = HierarchyBase.extend({
  elements: z.array(HierarchyElementSchema),
  total: z.number().int(),
  offset: z.number().int(),
  has_more: z.boolean(),
  // true when the topN cap clipped the (post-filter) element set — raise topN.
  truncated: z.boolean(),
});

// Attribute *definition* (as returned by listAttributes) — distinct from a
// per-element attribute *value* above. Used by tm1_list_element_attributes.
export const ElementAttributeDefinitionSchema = z.object({
  name: z.string().describe("Attribute name"),
  type: z
    .enum(["Numeric", "String", "Alias"])
    .describe("Attribute storage type"),
});

export const CubeRulesSchema = z.object({
  cubeName: z.string(),
  skipCheck: z.boolean(),
  // Full mode (default): rulesText carries the verbatim TM1 rule body.
  // Summary mode (tm1_get_all_cube_rules summary=true): rulesText is replaced
  // by aggregate metrics so analysis agents can survey rule landscapes
  // without paying full token cost.
  rulesText: z.string().optional(),
  lineCount: z.number().int().optional(),
  ruleCount: z.number().int().optional(),
  feederCount: z.number().int().optional(),
  commentLineCount: z.number().int().optional(),
  referencedCubes: z.array(z.string()).optional(),
});

// ── tm1_get_cube_stats result schemas ────────────────────────────────────────
// Stats elements differ between TM1 v11 and v12. We expose well-known names
// as typed fields (best-effort match) and the entire raw element-name → value
// map under `raw` so callers can read whatever the server actually returned
// — no version drift breaks the tool, only renames new well-known fields.
export const CubeStatsItemSchema = z
  .object({
    cubeName: z.string(),
    // Cell counts
    populatedNumeric: z.number().optional(),
    populatedString: z.number().optional(),
    storedCalculated: z.number().optional(),
    storedViews: z.number().optional(),
    fedCells: z.number().optional(),
    // Memory (bytes)
    memoryViews: z.number().optional(),
    memoryInput: z.number().optional(),
    memoryFeeders: z.number().optional(),
    memoryCalculations: z.number().optional(),
    memoryTotal: z.number().optional(),
    // Performance
    avgCalculationSteps: z.number().optional(),
    cacheMissRate: z.number().optional(),
    // Derived
    feederEfficiency: z.number().optional(),
    // Always present: full element-name → value map (carries everything,
    // including v12-only or new-build metrics that aren't in KNOWN_METRICS).
    raw: z.record(z.string(), z.union([z.number(), z.null()])),
    error: z.string().optional(),
  })
  .passthrough();

// Set only when EVERY requested cube failed the same server- or account-wide
// way: `absent` = no }Stats* control cubes here (TM1 v12 ships none),
// `denied` = they exist but this account may not read them.
export const StatsUnavailableSchema = z.object({
  reason: z.enum(["absent", "denied"]),
  message: z.string(),
});

export const CubeStatsResultSchema = z
  .object({
    count: z.number().int(),
    items: z.array(CubeStatsItemSchema),
    statsUnavailable: StatsUnavailableSchema.optional(),
  })
  .passthrough();

// ── Phase 2i: hierarchy navigation, server snapshots, diagnostics ────────────

export const AncestorsResultSchema = z.object({
  element: z.string(),
  ancestors: z.array(z.object({ name: z.string(), level: z.number().int() })),
  paths: z.array(z.array(z.string())),
});

export const DescendantsResultSchema = z.object({
  element: z.string(),
  descendants: z.array(
    z.object({
      name: z.string(),
      type: z.string(),
      level: z.number().int(),
      depth: z.number().int(),
    }),
  ),
  // true when the topN cap clipped the descendant set — raise topN.
  truncated: z.boolean(),
});

export const SearchElementsResultSchema = z.object({
  searchTerm: z.string(),
  dimensions: z.array(
    z.object({
      dimension: z.string(),
      hierarchy: z.string(),
      // Every match in the hierarchy; elements is capped at topN.
      total: z.number().int(),
      // true when topN clipped the match set — narrow the term.
      truncated: z.boolean(),
      elements: z.array(
        z.object({
          name: z.string(),
          type: z.string(),
          level: z.number().int(),
          matchedOn: z.string(),
          matchedValue: z.string(),
        }),
      ),
    }),
  ),
});

export const DefaultMemberResolutionSchema = z.object({
  dimension: z.string(),
  hierarchy: z.string(),
  resolved: z.object({ name: z.string(), level: z.number().int() }),
  source: z.enum(["defined", "single_root", "first_root", "index_1"]),
  confidence: z.enum(["high", "medium", "low"]),
  alternatives: z
    .object({
      roots: z.array(z.object({ name: z.string(), level: z.number().int() })),
      indexOne: z.string().optional(),
    })
    .optional(),
  warning: z.string().optional(),
});

export const DefaultMemberErrorSchema = z.object({
  dimension: z.string(),
  hierarchy: z.string(),
  error: z.object({ code: z.string(), message: z.string() }),
});

export const DefaultMembersBulkResultSchema = z.object({
  results: z.array(
    z.union([DefaultMemberResolutionSchema, DefaultMemberErrorSchema]),
  ),
});

export const OrphanDimensionSchema = z.object({
  name: z.string(),
  hierarchies: z.array(z.string()),
});

export const FindOrphanDimensionsResultSchema = z.object({
  totalDimensions: z.number().int(),
  totalCubes: z.number().int(),
  orphanCount: z.number().int(),
  includeControl: z.boolean(),
  total: z.number().int(),
  count: z.number().int(),
  offset: z.number().int(),
  has_more: z.boolean(),
  next_offset: z.number().int().nullable(),
  items: z.array(OrphanDimensionSchema),
});
