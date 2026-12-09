import { z } from "zod";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { mapWithConcurrency } from "../../lib/concurrency.js";
import type { ElementSearchHit } from "../../tm1-client/services/element-service.js";
import {
  FORMAT_SCHEMA,
  payloadResponse,
  renderTable,
  columnsOf,
} from "../format.js";
import { SearchElementsResultSchema } from "../schemas/items.js";
import { READ_ONLY } from "../annotations.js";
import { defineTool } from "../define-tool.js";

export const registerSearchElements = defineTool({
  name: "tm1_search_elements",
  description: [
    "Find elements by a business term instead of guessing names: case-insensitive substring match on names and Alias values, plus the String attributes listed in `attributes` (opt-in; each costs time, tm1_list_element_attributes names them).",
    "Unlike tm1_get_hierarchy nameContains, it matches aliases/attributes and can span a cube: cubeName searches every dimension (default hierarchies), dimensionName one hierarchy.",
    "Use before tm1_execute_mdx / tm1_get_cell_value to resolve exact element names.",
    "elements is capped at topN while total counts all matches; narrow the term when truncated.",
  ],
  annotations: READ_ONLY,
  output: SearchElementsResultSchema,
  input: {
    searchTerm: z
      .string()
      .min(1)
      .describe("Text to look for, case-insensitive substring."),
    cubeName: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Search all dimensions of this cube. Give cubeName or dimensionName.",
      ),
    dimensionName: z
      .string()
      .min(1)
      .optional()
      .describe("Search only this dimension. Give cubeName or dimensionName."),
    hierarchyName: z
      .string()
      .optional()
      .describe(
        "Hierarchy with dimensionName. Defaults to the same-named hierarchy.",
      ),
    attributes: z
      .array(z.string())
      .optional()
      .describe(
        "String attributes to search as well. Names a dimension lacks are skipped.",
      ),
    topN: z
      .number()
      .int()
      .positive()
      .max(100)
      .optional()
      .default(10)
      .describe("Max elements returned per dimension (default 10, max 100)."),
    ...FORMAT_SCHEMA,
  },
  handler: async (
    {
      searchTerm,
      cubeName,
      dimensionName,
      hierarchyName,
      attributes,
      topN,
      format,
    },
    tm1Client,
  ) => {
    let targets: ReadonlyArray<readonly [string, string]>;
    if (cubeName !== undefined && dimensionName === undefined) {
      targets = (await tm1Client.cubes.getDimensionNames(cubeName)).map(
        (d) => [d, d] as const,
      );
    } else if (dimensionName !== undefined && cubeName === undefined) {
      targets = [[dimensionName, hierarchyName ?? dimensionName]];
    } else {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message: "Provide exactly one of cubeName or dimensionName",
      });
    }
    const dimensions = await mapWithConcurrency(
      targets,
      4,
      async ([dimension, hierarchy]) => {
        const { total, elements } = await tm1Client.elements.searchElements(
          dimension,
          hierarchy,
          searchTerm,
          topN,
          attributes,
        );
        return {
          dimension,
          hierarchy,
          total,
          truncated: total > elements.length,
          elements,
        };
      },
    );
    // Cube-wide, a dimension without hits only costs tokens.
    const result = {
      searchTerm,
      dimensions:
        cubeName !== undefined
          ? dimensions.filter((d) => d.total > 0)
          : dimensions,
    };
    type Row = ElementSearchHit & { dimension: string };
    const columns = columnsOf<Row>([
      "dimension",
      "name",
      "type",
      "level",
      "matchedOn",
      "matchedValue",
    ]);
    return payloadResponse(result, format, (r) => {
      const rows = r.dimensions.flatMap((d) =>
        d.elements.map((e) => ({ dimension: d.dimension, ...e })),
      );
      const counts = r.dimensions
        .filter((d) => d.total > 0)
        .map((d) => `${d.dimension}: ${d.total}`)
        .join(", ");
      return `## Elements matching "${r.searchTerm}"\n\n${counts || "_no matches_"}\n\n${renderTable(rows, columns)}`;
    });
  },
});
