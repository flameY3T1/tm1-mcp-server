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

  it("does not cache a failed load — a later call retries and can succeed", async () => {
    let calls = 0;
    const hier: HierarchyMock = {
      getConsolidatedNames: vi.fn(async () => {
        calls++;
        if (calls === 1) throw new Error("transient timeout");
        return ["DE"];
      }),
      get: vi.fn(),
    };
    const cache = new ElementTypeCache(hier);

    expect(await cache.isConsolidated("Region", "Region", "DE")).toBe(false);
    expect(await cache.isConsolidated("Region", "Region", "DE")).toBe(true);
    expect(hier.getConsolidatedNames).toHaveBeenCalledTimes(2);

    // …and the successful load is cached from then on.
    expect(await cache.isConsolidated("Region", "Region", "DE")).toBe(true);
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

  it("gives up after 3 consecutive failures and stops issuing requests", async () => {
    const hier: HierarchyMock = {
      getConsolidatedNames: vi.fn(async () => {
        // Deterministic failure, e.g. TM1's HTTP 400 ObjectSecurityNoReadRights
        // for a dimension the auditing user may not read.
        throw new Error("ObjectSecurityNoReadRights");
      }),
      get: vi.fn(),
    };
    const cache = new ElementTypeCache(hier);

    // Failures 1 and 2 each retry.
    expect(await cache.isConsolidated("Region", "Region", "DE")).toBe(false);
    expect(hier.getConsolidatedNames).toHaveBeenCalledTimes(1);
    expect(await cache.isConsolidated("Region", "Region", "DE")).toBe(false);
    expect(hier.getConsolidatedNames).toHaveBeenCalledTimes(2);

    // The 3rd failure pins the slot to null.
    expect(await cache.isConsolidated("Region", "Region", "DE")).toBe(false);
    expect(hier.getConsolidatedNames).toHaveBeenCalledTimes(3);

    // No further requests, however many lookups follow — this is the bound
    // that keeps a per-feeder-entry loop from issuing N failing calls.
    for (let i = 0; i < 25; i++) {
      expect(await cache.isConsolidated("Region", "Region", `E${i}`)).toBe(
        false,
      );
    }
    expect(hier.getConsolidatedNames).toHaveBeenCalledTimes(3);
  });

  it("spends the retry budget before the threshold and still heals on the last attempt", async () => {
    let calls = 0;
    const hier: HierarchyMock = {
      getConsolidatedNames: vi.fn(async () => {
        calls++;
        if (calls < 3) throw new Error("transient");
        return ["DE"];
      }),
      get: vi.fn(),
    };
    const cache = new ElementTypeCache(hier);

    expect(await cache.isConsolidated("Region", "Region", "DE")).toBe(false);
    expect(await cache.isConsolidated("Region", "Region", "DE")).toBe(false);
    // Attempt 3 succeeds: the slot must be cached as the success, never pinned
    // to null by the two failures that preceded it.
    expect(await cache.isConsolidated("Region", "Region", "DE")).toBe(true);
    expect(await cache.isConsolidated("Region", "Region", "FR")).toBe(false);
    expect(hier.getConsolidatedNames).toHaveBeenCalledTimes(3);
  });

  it("counts failures per slot — one dead dimension does not pin the others", async () => {
    const hier: HierarchyMock = {
      getConsolidatedNames: vi.fn(async (dim: string) => {
        if (dim === "Region") throw new Error("ObjectSecurityNoReadRights");
        return ["P1"];
      }),
      get: vi.fn(),
    };
    const cache = new ElementTypeCache(hier);

    for (let i = 0; i < 5; i++) {
      expect(await cache.isConsolidated("Region", "Region", "DE")).toBe(false);
    }
    // Region pinned after 3; Product unaffected and still resolvable.
    expect(hier.getConsolidatedNames).toHaveBeenCalledTimes(3);
    expect(await cache.isConsolidated("Product", "Product", "P1")).toBe(true);
    expect(hier.getConsolidatedNames).toHaveBeenCalledTimes(4);
  });

  it("counts a shared failing attempt as one failure, not one per caller", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let first = true;
    const hier: HierarchyMock = {
      getConsolidatedNames: vi.fn(async () => {
        if (first) {
          first = false;
          await gate;
        }
        throw new Error("hier 500");
      }),
      get: vi.fn(),
    };
    const cache = new ElementTypeCache(hier);

    const inflight = Promise.all([
      cache.isConsolidated("Region", "Region", "DE"),
      cache.isConsolidated("Region", "Region", "FR"),
      cache.isConsolidated("Region", "Region", "IT"),
      cache.isConsolidated("Region", "Region", "ES"),
    ]);
    release();
    expect(await inflight).toEqual([false, false, false, false]);
    // One shared attempt → one failure counted, so the budget is not burned
    // by the number of waiting callers.
    expect(hier.getConsolidatedNames).toHaveBeenCalledTimes(1);

    expect(await cache.isConsolidated("Region", "Region", "DE")).toBe(false);
    expect(await cache.isConsolidated("Region", "Region", "DE")).toBe(false);
    expect(hier.getConsolidatedNames).toHaveBeenCalledTimes(3);
    // Third failure pinned it.
    expect(await cache.isConsolidated("Region", "Region", "DE")).toBe(false);
    expect(hier.getConsolidatedNames).toHaveBeenCalledTimes(3);
  });
});
