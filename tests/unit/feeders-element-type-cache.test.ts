import { describe, it, expect, vi } from "vitest";
import type { FnSpy } from "../helpers/spy-types.js";
import { ElementTypeCache } from "../../src/lib/feeders/element-type-cache.js";

interface HierarchyMock {
  getConsolidatedNames: FnSpy;
  get: FnSpy;
}

function makeHierarchyMock(map: Record<string, string[]>): HierarchyMock {
  return {
    getConsolidatedNames: vi.fn(async (dim: string, hier: string) => {
      return map[`${dim}|${hier}`] ?? [];
    }),
    // The full-hierarchy read must never be used for a type lookup — it
    // expands Parents and scans Edges.
    get: vi.fn(async () => {
      throw new Error(
        "hierarchy.get() must not be called for consolidation lookups",
      );
    }),
  };
}

describe("ElementTypeCache", () => {
  it("tells consolidated elements from the rest", async () => {
    const hier = makeHierarchyMock({
      "Region|Region": ["Total"],
    });
    const cache = new ElementTypeCache(hier);

    expect(await cache.isConsolidated("Region", "Region", "Total")).toBe(true);
    expect(await cache.isConsolidated("Region", "Region", "DE")).toBe(false);
  });

  it("returns false for unknown elements", async () => {
    const hier = makeHierarchyMock({
      "Region|Region": ["DE"],
    });
    const cache = new ElementTypeCache(hier);
    expect(await cache.isConsolidated("Region", "Region", "ZZ")).toBe(false);
  });

  it("caches (dim, hier) — only one REST call per pair", async () => {
    const hier = makeHierarchyMock({
      "Region|Region": ["DE"],
    });
    const cache = new ElementTypeCache(hier);
    await cache.isConsolidated("Region", "Region", "DE");
    await cache.isConsolidated("Region", "Region", "DE");
    await cache.isConsolidated("Region", "Region", "FR");
    expect(hier.getConsolidatedNames).toHaveBeenCalledTimes(1);
  });

  it("uses the filtered consolidated-name read, not the full hierarchy expand", async () => {
    const hier = makeHierarchyMock({
      "Region|Region": ["DE"],
    });
    const cache = new ElementTypeCache(hier);
    expect(await cache.isConsolidated("Region", "Region", "DE")).toBe(true);
    expect(hier.getConsolidatedNames).toHaveBeenCalledWith("Region", "Region");
    expect(hier.get).not.toHaveBeenCalled();
  });

  it("element names case-insensitive on lookup (TM1 semantics)", async () => {
    const hier = makeHierarchyMock({
      "Region|Region": ["DE"],
    });
    const cache = new ElementTypeCache(hier);
    expect(await cache.isConsolidated("Region", "Region", "de")).toBe(true);
    expect(await cache.isConsolidated("Region", "Region", "DE")).toBe(true);
  });

  it("dim/hier names case-insensitive — same underlying cache slot", async () => {
    const hier = makeHierarchyMock({
      "Region|Region": ["DE"],
    });
    const cache = new ElementTypeCache(hier);
    await cache.isConsolidated("region", "REGION", "DE");
    await cache.isConsolidated("Region", "Region", "DE");
    expect(hier.getConsolidatedNames).toHaveBeenCalledTimes(1);
  });

  it("returns false and does not throw when hierarchy fetch fails", async () => {
    const hier: HierarchyMock = {
      getConsolidatedNames: vi.fn(async () => {
        throw new Error("hier 404");
      }),
      get: vi.fn(),
    };
    const cache = new ElementTypeCache(hier);
    expect(await cache.isConsolidated("Bogus", "Bogus", "X")).toBe(false);
  });

  it("caches a failed load per slot — one dead dimension does not block the others", async () => {
    const hier: HierarchyMock = {
      getConsolidatedNames: vi.fn(async (dim: string) => {
        // Deterministic failure, e.g. TM1's HTTP 400 ObjectSecurityNoReadRights.
        if (dim === "Region") throw new Error("ObjectSecurityNoReadRights");
        return ["P1"];
      }),
      get: vi.fn(),
    };
    const cache = new ElementTypeCache(hier);

    for (let i = 0; i < 5; i++) {
      expect(await cache.isConsolidated("Region", "Region", "DE")).toBe(false);
    }
    expect(hier.getConsolidatedNames).toHaveBeenCalledTimes(1);
    expect(await cache.isConsolidated("Product", "Product", "P1")).toBe(true);
    expect(hier.getConsolidatedNames).toHaveBeenCalledTimes(2);
  });

  it("concurrent callers share a single failing load attempt", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const hier: HierarchyMock = {
      getConsolidatedNames: vi.fn(async () => {
        await gate;
        throw new Error("hier 500");
      }),
      get: vi.fn(),
    };
    const cache = new ElementTypeCache(hier);

    const inflight = Promise.all([
      cache.isConsolidated("Region", "Region", "DE"),
      cache.isConsolidated("Region", "Region", "FR"),
      cache.isConsolidated("region", "region", "IT"),
    ]);
    release();
    expect(await inflight).toEqual([false, false, false]);
    expect(hier.getConsolidatedNames).toHaveBeenCalledTimes(1);
  });
});
