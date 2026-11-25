import { describe, it, expect } from "vitest";
import { DimensionService } from "../../src/tm1-client/services/dimension-service.js";

// The server counts per element type; the service joins the three answers by
// dimension and hierarchy name, never by position.
describe("DimensionService.list includeElementStats", () => {
  it("builds the stats from nested server counts, joined by name", async () => {
    const paths: string[] = [];
    const hier = (name: string, count: number, levels?: number) => ({
      Name: name,
      "Elements@odata.count": count,
      ...(levels !== undefined ? { "Levels@odata.count": levels } : {}),
    });
    const http = {
      request: async (_m: string, path: string) => {
        paths.push(decodeURIComponent(path));
        if (path.includes("Type%20eq%201")) {
          return {
            value: [
              { Name: "Region", Hierarchies: [hier("Region", 5, 3)] },
              { Name: "Empty", Hierarchies: [hier("Empty", 0, 1)] },
            ],
          };
        }
        // Reversed order on purpose: a positional join would mix them up.
        const n = path.includes("Type%20eq%202") ? [1, 0] : [2, 0];
        return {
          value: [
            { Name: "Empty", Hierarchies: [hier("Empty", n[1])] },
            { Name: "Region", Hierarchies: [hier("Region", n[0])] },
          ],
        };
      },
    };
    const dims = await new DimensionService(http as never).list({
      includeElementStats: true,
    });

    expect(paths).toHaveLength(3);
    expect(paths.every((p) => !p.includes("$select=Type,Level"))).toBe(true);
    expect(dims.find((d) => d.name === "Region")?.elementStats).toEqual({
      Region: { total: 8, numeric: 5, string: 1, consolidated: 2, maxLevel: 2 },
    });
    expect(dims.find((d) => d.name === "Empty")?.elementStats).toEqual({
      Empty: { total: 0, numeric: 0, string: 0, consolidated: 0, maxLevel: 0 },
    });
  });
});
