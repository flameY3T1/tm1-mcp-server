// Live lifecycle test for the DIMENSION / ELEMENT / ATTRIBUTE domain. Drives
// the real MCP tool layer against a running TM1 server through a full
// create → read → update → move → attribute → delete cycle. Every object is
// prefixed with SANDBOX so it can never collide with real model objects, and
// afterAll cascades a dimension delete so a mid-test failure still cleans up.
//
// Opt-in: requires TM1_BASE_URL + TM1_USER (see harness.ts). Skips otherwise.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  getHarness,
  LIVE_ENABLED,
  SANDBOX,
  type LiveHarness,
} from "./harness.js";

const DIM = `${SANDBOX}_DIM_A`;
const HIER = DIM; // default hierarchy shares the dimension name
const ALT_HIER = `${SANDBOX}_DIM_A_ALT`;
// Single-quote in the name exercises OData literal quote-escaping end-to-end.
const QUOTE_EL = `${SANDBOX}_DIM_A_X'Y`;
const NONEXISTENT = `${SANDBOX}_DIM_DOES_NOT_EXIST`;

const TOP = "Total"; // consolidated root
const SUB = "Region_North"; // intermediate consolidation
const LEAF1 = "City_A"; // leaf under SUB
const LEAF2 = "City_B"; // leaf created standalone, then attached under SUB
const LEAF3 = "City_C"; // leaf for attribute values
const TC = "TypeChangeLeaf"; // standalone leaf for the upsert idempotency / type-change test

describe.skipIf(!LIVE_ENABLED)(
  "live: dimension / element / attribute lifecycle",
  () => {
    let h: LiveHarness;

    beforeAll(async () => {
      h = await getHarness();
      // Defensive: drop a stale sandbox dim from a crashed prior run.
      await h.call("tm1_delete_dimension", {
        dimensionName: DIM,
        confirm: DIM,
      });
    });

    afterAll(async () => {
      // delete_dimension cascades all hierarchies + elements + attributes.
      try {
        await h.call("tm1_delete_dimension", {
          dimensionName: DIM,
          confirm: DIM,
        });
      } catch {
        /* best-effort teardown */
      }
    });

    it("creates a dimension", async () => {
      const r = await h.ok("tm1_create_dimension", { dimensionName: DIM });
      expect(r.json).toMatchObject({ success: true, dimensionName: DIM });
    });

    it("creates leaf + consolidated elements", async () => {
      // Leaf first (single create path).
      await h.ok("tm1_create_element", {
        dimensionName: DIM,
        hierarchyName: HIER,
        element: { name: LEAF1, type: "Numeric" },
      });
      // Element whose name contains a single quote — OData escaping path.
      await h.ok("tm1_create_element", {
        dimensionName: DIM,
        hierarchyName: HIER,
        element: { name: QUOTE_EL, type: "Numeric" },
      });
      // Consolidation rolling up LEAF1 (component must already exist).
      await h.ok("tm1_create_element", {
        dimensionName: DIM,
        hierarchyName: HIER,
        element: {
          name: SUB,
          type: "Consolidated",
          // Weight deliberately NOT 1: 1 is what a missing edge falls back to,
          // so a test built on it cannot tell a real weight from a lost one.
          components: [{ name: LEAF1, weight: -1 }],
        },
      });
    });

    it("reports the real edge weight, not the fallback", async () => {
      // get_hierarchy reads child weights from the Edges the element carries.
      // A missing edge silently falls back to 1, so a consolidation weighted
      // -1 is the only way to tell "weight read" from "weight invented" — and
      // -1 is the case that matters in practice (P&L dimensions that net
      // costs against revenue).
      const r = await h.ok("tm1_get_hierarchy", {
        dimensionName: DIM,
        hierarchyName: HIER,
        limit: 200,
      });
      const elements = (
        r.json as {
          elements?: Array<{
            name: string;
            children?: Array<{ name: string; weight: number }>;
          }>;
        }
      ).elements;
      const parent = elements?.find((e) => e.name === SUB);
      expect(parent, `expected ${SUB} in the hierarchy`).toBeDefined();
      const child = parent!.children?.find((c) => c.name === LEAF1);
      expect(child, `expected ${LEAF1} as a child of ${SUB}`).toBeDefined();
      expect(child!.weight).toBe(-1);
    });

    it("bulk_upsert_elements keeps a weight that is not 1", async () => {
      // The bulk path builds hierarchies wholesale and had the same defect the
      // single-element path was fixed for: TM1 takes `Weight` inside the
      // Components link and ignores it, so every edge landed at 1. Found by
      // driving the tool by hand against 11.8 — a component asked for at -1
      // read back as +1, which inverts a netting consolidation without a word.
      const BULK_C = `${SANDBOX}_BULK_C`;
      await h.ok("tm1_bulk_upsert_elements", {
        dimensionName: DIM,
        hierarchyName: HIER,
        elements: [
          { name: LEAF1, type: "Numeric" },
          { name: LEAF2, type: "Numeric" },
          {
            name: BULK_C,
            type: "Consolidated",
            components: [
              { name: LEAF1, weight: 1 },
              { name: LEAF2, weight: -1 },
            ],
          },
        ],
      });

      const r = await h.ok("tm1_get_hierarchy", {
        dimensionName: DIM,
        hierarchyName: HIER,
        limit: 200,
      });
      const elements = (
        r.json as {
          elements?: Array<{
            name: string;
            children?: Array<{ name: string; weight: number }>;
          }>;
        }
      ).elements;
      const parent = elements?.find((e) => e.name === BULK_C);
      expect(parent, `expected ${BULK_C} in the hierarchy`).toBeDefined();
      const kept = parent!.children?.find((c) => c.name === LEAF2);
      expect(kept, `expected ${LEAF2} as a child of ${BULK_C}`).toBeDefined();
      expect(kept!.weight).toBe(-1);
      // The 1s are left alone on purpose — no request is spent on them.
      const unchanged = parent!.children?.find((c) => c.name === LEAF1);
      expect(unchanged!.weight).toBe(1);
    });

    it("the naming audit finds a violating element name on this server", async () => {
      // The audit no longer downloads element names: it asks TM1 for the ones
      // that MIGHT violate a rule and checks only those. That is only safe if
      // the server's evaluation agrees with ours, which no unit test can
      // establish — a mock agreeing with itself proves nothing.
      //
      // QUOTE_EL contains an apostrophe, a TM1-Server-reserved character, and
      // is also the literal OData is likeliest to misparse (the quote has to
      // be doubled inside the filter). If the push-down were unsound, this
      // element would be missing from the findings and the audit would report
      // a clean model — the exact failure this test exists to prevent.
      const r = await h.ok("tm1_audit_naming", {
        scope: ["elements"],
        maxFindings: 500,
      });
      const findings = (
        r.json as {
          findings?: Array<{
            objectName: string;
            violations: Array<{ rule: string }>;
          }>;
        }
      ).findings;
      const hit = findings?.find((f) => f.objectName === QUOTE_EL);
      expect(
        hit,
        `expected ${QUOTE_EL} among the naming findings`,
      ).toBeDefined();
      expect(hit!.violations.map((v) => v.rule)).toContain(
        "server_reserved_char",
      );
    });

    it("bulk-upserts more elements (leafs before consolidation)", async () => {
      const r = await h.ok("tm1_bulk_upsert_elements", {
        dimensionName: DIM,
        hierarchyName: HIER,
        elements: [
          { name: LEAF2, type: "Numeric" },
          { name: LEAF3, type: "Numeric" },
          {
            name: TOP,
            type: "Consolidated",
            components: [{ name: SUB, weight: 1 }],
          },
        ],
      });
      expect(r.json).toMatchObject({ success: true, total: 3 });
    });

    it("bulk-upsert is idempotent and surfaces in-place type changes", async () => {
      // Create a standalone leaf.
      const a = await h.ok("tm1_bulk_upsert_elements", {
        dimensionName: DIM,
        hierarchyName: HIER,
        elements: [{ name: TC, type: "Numeric" }],
      });
      expect(a.json).toMatchObject({ success: true });
      expect(a.json.typeChanges ?? []).toEqual([]);

      // Re-upsert with the SAME type must be idempotent. Regression: TM1 v11
      // reports "element already exists" as HTTP 400 (not 409), which used to
      // escape the conflict handler and throw.
      const b = await h.ok("tm1_bulk_upsert_elements", {
        dimensionName: DIM,
        hierarchyName: HIER,
        elements: [{ name: TC, type: "Numeric" }],
      });
      expect(b.json).toMatchObject({ success: true });
      expect(b.json.typeChanges ?? []).toEqual([]);

      // Changing the type in place must be reported (it discards leaf data).
      const c = await h.ok("tm1_bulk_upsert_elements", {
        dimensionName: DIM,
        hierarchyName: HIER,
        elements: [{ name: TC, type: "String" }],
      });
      expect(c.json.typeChanges).toEqual([
        { name: TC, from: "Numeric", to: "String" },
      ]);
      expect(typeof c.json.warning).toBe("string");
    });

    it("get_hierarchy returns the created elements (incl. quoted name)", async () => {
      const r = await h.ok("tm1_get_hierarchy", {
        dimensionName: DIM,
        hierarchyName: HIER,
      });
      expect(Array.isArray(r.json.elements)).toBe(true);
      const names: string[] = r.json.elements.map(
        (e: { name: string }) => e.name,
      );
      expect(names).toContain(LEAF1);
      expect(names).toContain(QUOTE_EL);
      expect(names).toContain(SUB);
      expect(names).toContain(TOP);
    });

    it("attaches a standalone leaf under SUB", async () => {
      await h.ok("tm1_update_element", {
        dimensionName: DIM,
        hierarchyName: HIER,
        elementName: SUB,
        update: {
          type: "Consolidated",
          components: [
            { name: LEAF1, weight: -1 },
            { name: LEAF2, weight: 1 },
          ],
        },
      });
    });

    it("get_descendants returns the subtree under SUB", async () => {
      const r = await h.ok("tm1_get_descendants", {
        dimensionName: DIM,
        hierarchyName: HIER,
        elementName: SUB,
      });
      const names: string[] = r.json.descendants.map(
        (d: { name: string }) => d.name,
      );
      expect(names).toContain(LEAF1);
      expect(names).toContain(LEAF2); // the attached element now rolls up under SUB
    });

    it("get_descendants leavesOnly drops consolidations", async () => {
      const r = await h.ok("tm1_get_descendants", {
        dimensionName: DIM,
        hierarchyName: HIER,
        elementName: TOP,
        leavesOnly: true,
      });
      const types: string[] = r.json.descendants.map(
        (d: { type: string }) => d.type,
      );
      expect(types.length).toBeGreaterThan(0);
      expect(types).not.toContain("Consolidated");
    });

    it("get_ancestors walks the roll-up path from a leaf", async () => {
      const r = await h.ok("tm1_get_ancestors", {
        dimensionName: DIM,
        hierarchyName: HIER,
        elementName: LEAF1,
      });
      const names: string[] = r.json.ancestors.map(
        (a: { name: string }) => a.name,
      );
      expect(names).toContain(SUB);
      expect(names).toContain(TOP);
    });

    it("updates a consolidation's components", async () => {
      // Element rename via OData PATCH(Name) is a no-op in TM1; the supported
      // mutation through this path is changing a consolidation's Components.
      // Add LEAF3 directly under SUB and verify it becomes a descendant.
      await h.ok("tm1_update_element", {
        dimensionName: DIM,
        hierarchyName: HIER,
        elementName: SUB,
        update: {
          type: "Consolidated",
          components: [
            { name: LEAF1, weight: 1 },
            { name: LEAF2, weight: 1 },
            { name: LEAF3, weight: 1 },
          ],
        },
      });
      const r = await h.ok("tm1_get_descendants", {
        dimensionName: DIM,
        hierarchyName: HIER,
        elementName: SUB,
      });
      const names: string[] = r.json.descendants.map(
        (d: { name: string }) => d.name,
      );
      expect(names).toContain(LEAF3);
    });

    it("find_orphan_dimensions lists our unused dimension", async () => {
      // Must run BEFORE attribute creation: creating an element attribute spawns
      // a }ElementAttributes_{DIM} control cube that references DIM, which would
      // make DIM count as "used" and drop it from the orphan set.
      const r = await h.ok("tm1_find_orphan_dimensions", { fetchAll: true });
      const names: string[] = r.json.items.map((o: { name: string }) => o.name);
      expect(names).toContain(DIM);
    });

    it("creates an alternate hierarchy", async () => {
      const r = await h.ok("tm1_create_hierarchy", {
        dimensionName: DIM,
        hierarchyName: ALT_HIER,
      });
      expect(r.json).toMatchObject({ success: true, hierarchyName: ALT_HIER });
    });

    it("resolves a single default member via the bulk tool (1-item array)", async () => {
      const r = await h.ok("tm1_resolve_default_members", {
        items: [{ dimensionName: DIM }],
      });
      expect(r.json.results.length).toBe(1);
      expect(r.json.results[0]).toHaveProperty("source");
      expect(r.json.results[0]).toHaveProperty("confidence");
    });

    it("bulk-resolves default members", async () => {
      const r = await h.ok("tm1_resolve_default_members", {
        items: [
          { dimensionName: DIM },
          { dimensionName: DIM, hierarchyName: ALT_HIER },
        ],
      });
      expect(Array.isArray(r.json.results)).toBe(true);
      expect(r.json.results.length).toBe(2);
    });

    it("creates string + numeric attributes and lists them", async () => {
      await h.ok("tm1_create_element_attribute", {
        dimensionName: DIM,
        hierarchyName: HIER,
        attributeName: "Caption",
        attributeType: "String",
      });
      await h.ok("tm1_create_element_attribute", {
        dimensionName: DIM,
        hierarchyName: HIER,
        attributeName: "SortOrder",
        attributeType: "Numeric",
      });
      const r = await h.ok("tm1_list_element_attributes", {
        dimensionName: DIM,
        hierarchyName: HIER,
        fetchAll: true,
      });
      const names: string[] = r.json.items.map((a: { name: string }) => a.name);
      expect(names).toContain("Caption");
      expect(names).toContain("SortOrder");
    });

    it("sets and reads back attribute values", async () => {
      await h.ok("tm1_update_element_attribute_value", {
        dimensionName: DIM,
        elementName: LEAF1,
        attributeName: "Caption",
        value: "North City A",
      });
      await h.ok("tm1_update_element_attribute_value", {
        dimensionName: DIM,
        elementName: LEAF1,
        attributeName: "SortOrder",
        value: 42,
      });
      const r = await h.ok("tm1_get_element_attribute_values", {
        dimensionName: DIM,
        elementName: LEAF1,
      });
      const byName = new Map<string, unknown>(
        r.json.attributes.map(
          (a: { attributeName: string; value: unknown }) => [
            a.attributeName,
            a.value,
          ],
        ),
      );
      expect(String(byName.get("Caption"))).toBe("North City A");
      expect(Number(byName.get("SortOrder"))).toBe(42);
    });

    it("deletes an element", async () => {
      await h.ok("tm1_delete_element", {
        dimensionName: DIM,
        hierarchyName: HIER,
        elementName: QUOTE_EL,
        confirm: QUOTE_EL,
      });
      const r = await h.ok("tm1_get_hierarchy", {
        dimensionName: DIM,
        hierarchyName: HIER,
      });
      const names: string[] = r.json.elements.map(
        (e: { name: string }) => e.name,
      );
      expect(names).not.toContain(QUOTE_EL);
    });

    it("deletes the alternate hierarchy", async () => {
      const r = await h.ok("tm1_delete_hierarchy", {
        dimensionName: DIM,
        hierarchyName: ALT_HIER,
        confirm: ALT_HIER,
      });
      expect(r.json).toMatchObject({ success: true, hierarchyName: ALT_HIER });
    });

    // ── Negative path ──────────────────────────────────────────────────────
    it("get_hierarchy on a nonexistent dimension errors with a code", async () => {
      const r = await h.call("tm1_get_hierarchy", {
        dimensionName: NONEXISTENT,
        hierarchyName: NONEXISTENT,
      });
      expect(r.isError).toBe(true);
      expect(r.json?.code).toBeTruthy();
    });

    it("deletes the dimension (cascade)", async () => {
      const r = await h.ok("tm1_delete_dimension", {
        dimensionName: DIM,
        confirm: DIM,
      });
      expect(r.json).toMatchObject({ success: true, dimensionName: DIM });
    });
  },
);

// TM1 answers DefaultMember with its own pick when none is stored, so only a
// stored default that is in effect may be labelled "defined".
describe.skipIf(!LIVE_ENABLED)("live: default member resolution", () => {
  const DM = `${SANDBOX}_DIM_DM`;
  type RawHttp = {
    request: <T>(method: string, url: string, body?: unknown) => Promise<T>;
  };
  let h: LiveHarness;
  const raw = (): RawHttp => (h.client as unknown as { http: RawHttp }).http;
  const base = `/api/v1/Dimensions('${DM}')/Hierarchies('${DM}')`;
  const resolve = async () =>
    (
      await h.ok("tm1_resolve_default_members", {
        items: [{ dimensionName: DM }],
      })
    ).json.results[0];
  const store = async (name: string) => {
    if (h.client.version === 12) {
      await raw().request("PATCH", base, { DefaultMemberName: name });
      return;
    }
    // v11 keeps it in a control cube that only TI writes reliably.
    const proc = `${SANDBOX}_DM_SET`;
    await h.ok("tm1_upsert_process", {
      processName: proc,
      prolog: `CellPutS('${name}', '}HierarchyProperties', '${DM}', 'hierarchy0', 'defaultMember'); RefreshMdxHierarchy('${DM}');`,
    });
    try {
      await h.ok("tm1_execute_process", { processName: proc, confirm: proc });
    } finally {
      await h.call("tm1_delete_process", { processName: proc, confirm: proc });
    }
  };

  beforeAll(async () => {
    h = await getHarness();
    await h.call("tm1_delete_dimension", { dimensionName: DM, confirm: DM });
    await h.ok("tm1_create_dimension", { dimensionName: DM });
    await h.ok("tm1_bulk_upsert_elements", {
      dimensionName: DM,
      elements: [
        { name: "m_leaf", type: "Numeric" },
        {
          name: "b_root",
          type: "Consolidated",
          components: [{ name: "m_leaf" }],
        },
        { name: "a_root", type: "Consolidated" },
      ],
    });
  });

  afterAll(async () => {
    await h.call("tm1_delete_dimension", { dimensionName: DM, confirm: DM });
  });

  it("unset: names TM1's own pick with its element level, labelled derived", async () => {
    const effective = await raw().request<{ Name: string }>(
      "GET",
      `${base}/DefaultMember?$select=Name`,
    );
    const r = await resolve();
    expect(r.resolved).toEqual({ name: effective.Name, level: 1 });
    expect(r.source).toBe("first_root");
    expect(r.confidence).toBe("medium");
    expect(
      r.alternatives.roots.map((x: { name: string }) => x.name).sort(),
    ).toEqual(["a_root", "b_root"]);
  });

  it("stored and in effect: defined, high", async () => {
    await store("a_root");
    const r = await resolve();
    expect(r).toMatchObject({
      resolved: { name: "a_root", level: 1 },
      source: "defined",
      confidence: "high",
    });
  });

  it("stored but stale (element deleted): not trusted, reported", async () => {
    await h.ok("tm1_delete_element", {
      dimensionName: DM,
      hierarchyName: DM,
      elementName: "a_root",
      confirm: "a_root",
    });
    const r = await resolve();
    expect(r.resolved.name).toBe("b_root");
    expect(r.source).toBe("single_root");
    expect(r.warning).toMatch(
      /Stored default member 'a_root' is not in effect/,
    );
  });

  // TM1's own pick is the first parentless element in insertion order.
  it.each([
    {
      shape: "a stray leaf before the total",
      elements: [
        { name: "orphan", type: "Numeric" },
        { name: "x1", type: "Numeric" },
        {
          name: "Total",
          type: "Consolidated",
          components: [{ name: "x1", weight: 1 }],
        },
      ],
      want: { name: "orphan", source: "first_root", firstRoot: "Total" },
    },
    {
      shape: "a flat hierarchy",
      elements: [
        { name: "f1", type: "Numeric" },
        { name: "f2", type: "Numeric" },
      ],
      want: { name: "f1", source: "index_1", firstRoot: "f1" },
    },
  ])(
    "unset over $shape: TM1's pick, labelled low",
    async ({ elements, want }) => {
      const D2 = `${SANDBOX}_DIM_DM2`;
      await h.call("tm1_delete_dimension", { dimensionName: D2, confirm: D2 });
      await h.ok("tm1_create_dimension", { dimensionName: D2 });
      try {
        // One at a time: TM1's pick follows insertion order, which
        // bulk_upsert_elements does not keep on v12.
        for (const element of elements)
          await h.ok("tm1_create_element", {
            dimensionName: D2,
            hierarchyName: D2,
            element,
          });
        const r = (
          await h.ok("tm1_resolve_default_members", {
            items: [{ dimensionName: D2 }],
          })
        ).json.results[0];
        expect(r).toMatchObject({
          resolved: { name: want.name, level: 0 },
          source: want.source,
          confidence: "low",
        });
        expect(r.alternatives.roots[0].name).toBe(want.firstRoot);
      } finally {
        await h.call("tm1_delete_dimension", {
          dimensionName: D2,
          confirm: D2,
        });
      }
    },
  );

  // v12 runs $batch sub-requests in any order; the element order TM1 keeps
  // (Index) is what its default member pick and ByInput sorting follow.
  it("bulk_upsert_elements keeps the list order as TM1's Index order", async () => {
    const D3 = `${SANDBOX}_DIM_DM3`;
    const names = Array.from(
      { length: 12 },
      (_, i) => `o${String(i).padStart(2, "0")}`,
    );
    await h.call("tm1_delete_dimension", { dimensionName: D3, confirm: D3 });
    await h.ok("tm1_create_dimension", { dimensionName: D3 });
    try {
      await h.ok("tm1_bulk_upsert_elements", {
        dimensionName: D3,
        elements: [
          ...names.map((name) => ({ name, type: "Numeric" })),
          {
            name: "Total",
            type: "Consolidated",
            components: [{ name: "o00" }],
          },
        ],
      });
      const r = await raw().request<{ value: Array<{ Name: string }> }>(
        "GET",
        `/api/v1/Dimensions('${D3}')/Hierarchies('${D3}')/Elements?$select=Name&$orderby=Index`,
      );
      expect(r.value.map((e) => e.Name)).toEqual([...names, "Total"]);

      // Re-upsert with existing names in the middle and one type change: the
      // new ones append in list order, the existing keep their place.
      const again = await h.ok("tm1_bulk_upsert_elements", {
        dimensionName: D3,
        elements: [
          { name: "n_a", type: "Numeric" },
          { name: "O03", type: "String" }, // exists as o03, other case
          { name: "n_b", type: "Numeric" },
          { name: "o05", type: "Numeric" },
          { name: "n_c", type: "Numeric" },
        ],
      });
      expect(again.json.typeChanges).toEqual([
        { name: "O03", from: "Numeric", to: "String" },
      ]);
      const r2 = await raw().request<{
        value: Array<{ Name: string; Type: string }>;
      }>(
        "GET",
        `/api/v1/Dimensions('${D3}')/Hierarchies('${D3}')/Elements?$select=Name,Type&$orderby=Index`,
      );
      expect(r2.value.map((e) => e.Name)).toEqual([
        ...names,
        "Total",
        "n_a",
        "n_b",
        "n_c",
      ]);
      expect(r2.value.find((e) => e.Name === "o03")?.Type).toBe("String");
    } finally {
      await h.call("tm1_delete_dimension", { dimensionName: D3, confirm: D3 });
    }
  });

  it("bulk_upsert_elements refuses a missing component before writing anything", async () => {
    const D4 = `${SANDBOX}_DIM_DM4`;
    await h.call("tm1_delete_dimension", { dimensionName: D4, confirm: D4 });
    await h.ok("tm1_create_dimension", { dimensionName: D4 });
    try {
      const r = await h.call("tm1_bulk_upsert_elements", {
        dimensionName: D4,
        elements: [
          { name: "Jan", type: "Numeric" },
          { name: "Q1", type: "Consolidated", components: [{ name: "Jan" }] },
          { name: "Q2", type: "Consolidated", components: [{ name: "Sepp" }] },
        ],
      });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("'Sepp' (component of 'Q2') does not exist");
      const els = await raw().request<{ value: unknown[] }>(
        "GET",
        `/api/v1/Dimensions('${D4}')/Hierarchies('${D4}')/Elements?$select=Name`,
      );
      expect(els.value).toEqual([]);
    } finally {
      await h.call("tm1_delete_dimension", { dimensionName: D4, confirm: D4 });
    }
  });

  // Type changes TM1 refuses half-way or that drop structure are refused
  // before anything is written (measured on 11.8 and 12.5).
  describe("bulk_upsert_elements type changes", () => {
    const DT = `${SANDBOX}_DIM_TYPE`;
    const els = async () =>
      (
        await raw().request<{
          value: Array<{
            Name: string;
            Type: string;
            Components?: Array<{ Name: string }>;
          }>;
        }>(
          "GET",
          `/api/v1/Dimensions('${DT}')/Hierarchies('${DT}')/Elements?$select=Name,Type&$expand=Components($select=Name)`,
        )
      ).value;

    beforeAll(async () => {
      await h.call("tm1_delete_dimension", { dimensionName: DT, confirm: DT });
      await h.ok("tm1_create_dimension", { dimensionName: DT });
      await h.ok("tm1_bulk_upsert_elements", {
        dimensionName: DT,
        elements: [
          { name: "Leaf", type: "Numeric" },
          { name: "Leaf2", type: "Numeric" },
          {
            name: "Mid",
            type: "Consolidated",
            components: [{ name: "Leaf" }, { name: "Leaf2" }],
          },
          { name: "Top", type: "Consolidated", components: [{ name: "Mid" }] },
        ],
      });
    });
    afterAll(async () => {
      await h.call("tm1_delete_dimension", { dimensionName: DT, confirm: DT });
    });

    it("refuses String under a consolidation without creating the rest", async () => {
      const r = await h.call("tm1_bulk_upsert_elements", {
        dimensionName: DT,
        elements: [
          { name: "New", type: "Numeric" },
          { name: "Leaf", type: "String" },
        ],
      });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("'Leaf' cannot become String while under 'Mid'");
      const names = (await els()).map((e) => e.Name);
      expect(names).not.toContain("New");
      expect((await els()).find((e) => e.Name === "Leaf")?.Type).toBe(
        "Numeric",
      );
    });

    it("a dry run names the children a consolidation would lose, and writes nothing", async () => {
      const r = await h.ok("tm1_bulk_upsert_elements", {
        dimensionName: DT,
        dryRun: true,
        elements: [
          { name: "New", type: "Numeric" },
          {
            name: "Mid",
            type: "Consolidated",
            components: [{ name: "Leaf" }, { name: "New" }],
          },
        ],
      });
      expect(r.json.plan).toEqual({
        create: ["New"],
        update: ["Mid"],
        typeChanges: [],
        childrenReplaced: [{ name: "Mid", removed: ["Leaf2"], added: ["New"] }],
      });
      expect((await els()).map((e) => e.Name)).not.toContain("New");
    });

    it("refuses a consolidation losing its children unless allowed", async () => {
      const refused = await h.call("tm1_bulk_upsert_elements", {
        dimensionName: DT,
        elements: [{ name: "Mid", type: "Numeric" }],
      });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain(
        "'Mid' would become Numeric and lose its 2 children",
      );

      const allowed = await h.ok("tm1_bulk_upsert_elements", {
        dimensionName: DT,
        allowStructureLoss: true,
        elements: [{ name: "Mid", type: "Numeric" }],
      });
      expect(allowed.json.typeChanges).toEqual([
        { name: "Mid", from: "Consolidated", to: "Numeric" },
      ]);
      const mid = (await els()).find((e) => e.Name === "Mid");
      expect(mid?.Type).toBe("Numeric");
      expect(mid?.Components ?? []).toEqual([]);
    });
  });
});
