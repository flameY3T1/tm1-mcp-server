import { describe, it, expect } from "vitest";
import { contractCheckedHttp } from "../helpers/contract-http.js";
import { ElementService } from "../../src/tm1-client/services/element-service.js";
import { BatchService } from "../../src/tm1-client/services/batch-service.js";
import type { TM1HttpClient } from "../../src/tm1-client/http.js";
import type { CellService } from "../../src/tm1-client/services/cell-service.js";
import type { ElementCreate } from "../../src/types.js";
import { TM1Error, TM1ErrorCode } from "../../src/types.js";

// bulkUpsert creates with one atomic Elements POST (order kept, nothing
// created when one entry is refused; measured on 11.8 and 12.5) and batches
// the later passes. These pin its contract: pass barrier, typeChanges in
// element order, throw on the first hard failure.

type SubRequest = { id: string; method: string; url: string; body?: unknown };
type SubResponse = { id: string; status: number; body?: unknown };
type Created = { Name: string; Type: string };

interface FakeOpts {
  /** Elements the hierarchy already holds: name -> type. */
  existing?: Record<string, string>;
  /** Per-sub-request outcome. Return a status (+body) or undefined for 200. */
  onSub?: (r: SubRequest) => SubResponse | undefined;
  /** Fail every envelope. */
  throwOnBatch?: Error;
  /** Refuse an Elements POST with this error. */
  rejectCreate?: (list: Created[]) => TM1Error | undefined;
  /** The hierarchy's edges: [parent, component]. */
  edges?: Array<[string, string]>;
}

const exists = (name: string) =>
  new TM1Error({
    code: TM1ErrorCode.TM1_ERROR,
    httpStatus: 400,
    message: `An element with name "${name}" already exists. Failed to create element.`,
  });

function makeService(opts: FakeOpts = {}): {
  svc: ElementService;
  batches: SubRequest[][];
  posts: Created[][];
  perRequest: Array<{ method: string; path: string }>;
} {
  const batches: SubRequest[][] = [];
  const posts: Created[][] = [];
  const perRequest: Array<{ method: string; path: string }> = [];
  const store = new Map(Object.entries(opts.existing ?? {}));
  const http = contractCheckedHttp({
    async request<T>(method: string, path: string, body?: unknown): Promise<T> {
      if (path === "/api/v1/$batch") {
        if (opts.throwOnBatch) throw opts.throwOnBatch;
        const requests = (body as { requests: SubRequest[] }).requests;
        batches.push(requests);
        return {
          responses: requests.map(
            (r) => opts.onSub?.(r) ?? { id: r.id, status: 200, body: {} },
          ),
        } as T;
      }
      perRequest.push({ method, path });
      if (method === "POST" && Array.isArray(body)) {
        const list = body as Created[];
        posts.push(list);
        const refused = opts.rejectCreate?.(list);
        if (refused) throw refused;
        // TM1 compares names without case and spaces.
        const key = (n: string) => n.toLowerCase().replace(/ /g, "");
        const clash = list.find((e) =>
          [...store.keys()].some((k) => key(k) === key(e.Name)),
        );
        if (clash) throw exists(clash.Name);
        for (const e of list) store.set(e.Name, e.Type);
        return { value: [] } as T;
      }
      if (
        method === "GET" &&
        path.endsWith("/Edges?$select=ParentName,ComponentName")
      )
        return {
          value: (opts.edges ?? []).map(([ParentName, ComponentName]) => ({
            ParentName,
            ComponentName,
          })),
        } as T;
      if (method === "GET" && path.endsWith("/Elements?$select=Name,Type"))
        return {
          value: [...store].map(([Name, Type]) => ({ Name, Type })),
        } as T;
      if (method === "POST") {
        const e = body as Created;
        if (store.has(e.Name)) throw exists(e.Name);
        store.set(e.Name, e.Type);
      }
      if (method === "GET") {
        const name = /Elements\('([^']+)'\)/.exec(path)?.[1] ?? "";
        return { Type: store.get(name) ?? "Numeric" } as T;
      }
      return undefined as T;
    },
  } as unknown as TM1HttpClient);
  const cells = {} as unknown as CellService;
  const batch = new BatchService(http);
  return {
    svc: new ElementService(http, cells, batch),
    batches,
    posts,
    perRequest,
  };
}

const isComponentsPatch = (r: SubRequest): boolean =>
  r.method === "PATCH" &&
  !!(r.body as { Components?: unknown } | undefined)?.Components;

const WITH_CONSOL: ElementCreate[] = [
  { name: "L1", type: "Numeric" },
  { name: "C1", type: "Consolidated", components: [{ name: "L1", weight: 1 }] },
];

describe("ElementService.bulkUpsert — create and $batch path", () => {
  it("creates every element in ONE Elements POST, in list order", async () => {
    const { svc, posts, batches } = makeService();
    const elements: ElementCreate[] = Array.from({ length: 50 }, (_, i) => ({
      name: `L${i}`,
      type: "Numeric",
    }));

    await svc.bulkUpsert("Dim", "Dim", elements);

    expect(posts).toHaveLength(1);
    expect(posts[0].map((e) => e.Name)).toEqual(elements.map((e) => e.name));
    expect(posts[0][0]).toEqual({ Name: "L0", Type: "Numeric" });
    expect(batches.flat().some((r) => r.method === "POST")).toBe(false);
  });

  it("on 'already exists' reads names once and posts only the missing ones, in order", async () => {
    const { svc, posts, perRequest } = makeService({
      existing: { B: "Numeric" },
    });
    const { typeChanges } = await svc.bulkUpsert("Dim", "Dim", [
      { name: "A", type: "Numeric" },
      { name: "b", type: "Numeric" }, // TM1 names ignore case and spaces
      { name: "C", type: "Numeric" },
    ]);
    expect(posts.map((p) => p.map((e) => e.Name))).toEqual([
      ["A", "b", "C"],
      ["A", "C"],
    ]);
    expect(
      perRequest.filter((r) => r.method === "GET").map((r) => r.path),
    ).toEqual([
      "/api/v1/Dimensions('Dim')/Hierarchies('Dim')/Elements?$select=Name,Type",
    ]);
    expect(typeChanges).toEqual([]);
  });

  it("a create refused for another reason aborts before any batch", async () => {
    const { svc, batches } = makeService({
      rejectCreate: () =>
        new TM1Error({
          code: TM1ErrorCode.TM1_ERROR,
          message: "Invalid element name",
          httpStatus: 400,
        }),
    });
    await expect(svc.bulkUpsert("Dim", "Dim", WITH_CONSOL)).rejects.toThrow(
      "Invalid element name",
    );
    expect(batches).toHaveLength(0);
  });

  it("holds the pass barrier: the Components PATCH comes after the create", async () => {
    const { svc, batches, posts } = makeService();
    await svc.bulkUpsert("Dim", "Dim", [
      { name: "L1", type: "Numeric" },
      { name: "L2", type: "Numeric" },
      {
        name: "C1",
        type: "Consolidated",
        components: [{ name: "L1", weight: 1 }],
      },
      {
        name: "C2",
        type: "Consolidated",
        components: [{ name: "L2", weight: -1 }],
      },
    ]);
    expect(posts).toHaveLength(1);
    const flat = batches.flat();
    const firstComponents = flat.findIndex(isComponentsPatch);
    expect(firstComponents).toBeGreaterThanOrEqual(0);
    // Components arrive as OData refs with their weights.
    expect(
      (flat[firstComponents].body as { Components: unknown[] }).Components,
    ).toEqual([
      {
        "@odata.id": "Dimensions('Dim')/Hierarchies('Dim')/Elements('L1')",
        Weight: 1,
      },
    ]);
  });

  it("skips consolidations with no/empty components", async () => {
    const { svc, batches } = makeService();
    await svc.bulkUpsert("Dim", "Dim", [
      { name: "L1", type: "Numeric" },
      { name: "C_empty", type: "Consolidated", components: [] },
      { name: "C_none", type: "Consolidated" },
    ]);
    expect(batches.flat().filter(isComponentsPatch)).toHaveLength(0);
  });

  it("reports type changes in element order and patches only what differs", async () => {
    const { svc, batches } = makeService({
      existing: { E1: "String", E2: "Numeric", E3: "Numeric" },
    });

    const { typeChanges } = await svc.bulkUpsert("Dim", "Dim", [
      { name: "E1", type: "Numeric" },
      { name: "E2", type: "Numeric" },
      { name: "E3", type: "String" },
    ]);

    expect(typeChanges).toEqual([
      { name: "E1", from: "String", to: "Numeric" },
      { name: "E3", from: "Numeric", to: "String" },
    ]);
    // E2 is untouched — no pointless write, and no per-element type probe:
    // the only read is the parents check of E3, which turns String.
    const flat = batches.flat();
    expect(flat.filter((r) => r.method === "GET").map((r) => r.url)).toEqual([
      "Dimensions('Dim')/Hierarchies('Dim')/Elements('E3')?$select=Name&$expand=Parents($select=Name),Components($select=Name)",
    ]);
    expect(flat.filter((r) => r.method === "PATCH").map((r) => r.url)).toEqual([
      "Dimensions('Dim')/Hierarchies('Dim')/Elements('E1')",
      "Dimensions('Dim')/Hierarchies('Dim')/Elements('E3')",
    ]);
  });

  it("a repeated name counts as existing, with the type its first occurrence got", async () => {
    const { svc, posts, batches } = makeService();
    const { typeChanges } = await svc.bulkUpsert("Dim", "Dim", [
      { name: "DUP", type: "Numeric" },
      { name: "dup", type: "String" },
    ]);
    expect(posts).toEqual([[{ Name: "DUP", Type: "Numeric" }]]);
    expect(typeChanges).toEqual([
      { name: "dup", from: "Numeric", to: "String" },
    ]);
    const ids = batches.flat().map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("propagates a systemic failure of the name read instead of guessing", async () => {
    const http = contractCheckedHttp({
      async request<T>(method: string): Promise<T> {
        if (method === "POST") throw exists("E1");
        throw new TM1Error({
          code: TM1ErrorCode.AUTH_FAILED,
          httpStatus: 401,
          message: "Authentication failed",
        });
      },
    } as unknown as TM1HttpClient);
    const svc = new ElementService(
      http,
      {} as unknown as CellService,
      new BatchService(http),
    );
    await expect(
      svc.bulkUpsert("Dim", "Dim", [{ name: "E1", type: "String" }]),
    ).rejects.toMatchObject({ code: TM1ErrorCode.AUTH_FAILED });
  });

  // BatchService pulls the error text out of a sub-response whatever its body
  // shape; a Components refusal in an unfamiliar shape must still surface it.
  it("surfaces a sub-request error whose body shape is unfamiliar", async () => {
    const { svc } = makeService({
      onSub: (r) =>
        isComponentsPatch(r)
          ? { id: r.id, status: 400, body: { Message: "bad component ref" } }
          : undefined,
    });
    await expect(svc.bulkUpsert("Dim", "Dim", WITH_CONSOL)).rejects.toThrow(
      "bad component ref",
    );
  });

  it("rejects when a Components PATCH fails", async () => {
    const { svc } = makeService({
      onSub: (r) =>
        isComponentsPatch(r)
          ? {
              id: r.id,
              status: 400,
              body: { error: { message: "bad component ref" } },
            }
          : undefined,
    });
    await expect(
      svc.bulkUpsert("Dim", "Dim", WITH_CONSOL),
    ).rejects.toMatchObject({ message: "bad component ref" });
  });
});

// TM1 refuses these in the Components pass, after the consolidations ahead of
// the refused one were already rebuilt (measured on 11.8 and 12.5), so they
// are refused before anything is written.
describe("ElementService.bulkUpsert — components checked before writing", () => {
  const refused = async (
    elements: ElementCreate[],
    existing: Record<string, string> = {},
    edges: Array<[string, string]> = [],
  ) => {
    const { svc, posts, batches } = makeService({ existing, edges });
    const err = await svc.bulkUpsert("Dim", "Dim", elements).catch((e) => e);
    expect(err).toMatchObject({ code: TM1ErrorCode.VALIDATION_ERROR });
    expect(posts).toEqual([]);
    expect(batches).toEqual([]);
    return (err as TM1Error).message;
  };

  it("a component that exists nowhere", async () => {
    const msg = await refused(
      [
        {
          name: "C1",
          type: "Consolidated",
          components: [{ name: "L1", weight: 1 }],
        },
        {
          name: "C2",
          type: "Consolidated",
          components: [{ name: "Sepp", weight: 1 }],
        },
      ],
      { L1: "Numeric" },
    );
    expect(msg).toContain("'Sepp' (component of 'C2') does not exist");
  });

  it("ignores the components of a name whose last entry is Numeric", async () => {
    const { svc } = makeService({ existing: {} });
    await expect(
      svc.bulkUpsert("Dim", "Dim", [
        {
          name: "X",
          type: "Consolidated",
          components: [{ name: "Sepp", weight: 1 }],
        },
        { name: "X", type: "Numeric" },
      ]),
    ).resolves.toBeDefined();
  });

  it("a String component, from the list or the hierarchy", async () => {
    const msg = await refused(
      [
        { name: "S1", type: "String" },
        {
          name: "C1",
          type: "Consolidated",
          components: [
            { name: "S1", weight: 1 },
            { name: "S2", weight: 1 },
          ],
        },
      ],
      { S2: "String" },
    );
    expect(msg).toContain("'S1' (component of 'C1') is a String element");
    expect(msg).toContain("'S2' (component of 'C1') is a String element");
  });

  it("an element in its own subtree", async () => {
    const self = await refused([
      {
        name: "A",
        type: "Consolidated",
        components: [{ name: "a", weight: 1 }],
      },
    ]);
    expect(self).toContain("circular components: A > A");
    const cycle = await refused([
      {
        name: "A",
        type: "Consolidated",
        components: [{ name: "B", weight: 1 }],
      },
      {
        name: "B",
        type: "Consolidated",
        components: [{ name: "C", weight: 1 }],
      },
      {
        name: "C",
        type: "Consolidated",
        components: [{ name: "A", weight: 1 }],
      },
    ]);
    expect(cycle).toContain("circular components: A > B > C > A");
  });

  it("a cycle through edges already on the server", async () => {
    // Total > A exists; making A a consolidation over Total closes the loop.
    const msg = await refused(
      [
        {
          name: "A",
          type: "Consolidated",
          components: [{ name: "Total", weight: 1 }],
        },
      ],
      { A: "Numeric", B: "Numeric", Total: "Consolidated" },
      [
        ["Total", "A"],
        ["Total", "B"],
      ],
    );
    expect(msg).toContain("circular components: A > Total > A");
  });

  it(
    "reads a wide hierarchy's edges in linear time",
    { timeout: 3000 },
    async () => {
      // 60k children under one parent: copying the list per edge took 8 s,
      // a push takes 0.2 s.
      const n = 60_000;
      const leaves = Array.from({ length: n }, (_, i) => `L${i}`);
      const { svc } = makeService({
        existing: {
          A: "Numeric",
          Total: "Consolidated",
          ...Object.fromEntries(leaves.map((l) => [l, "Numeric"])),
        },
        edges: leaves.map((l) => ["Total", l] as [string, string]),
      });
      await expect(
        svc.bulkUpsert("Dim", "Dim", [
          {
            name: "A",
            type: "Consolidated",
            components: [{ name: "Total", weight: 1 }],
          },
        ]),
      ).resolves.toBeDefined();
    },
  );

  it("ignores server edges this call replaces", async () => {
    // Total's old child A is replaced by B, so A over Total is no cycle.
    const { svc } = makeService({
      existing: { A: "Numeric", B: "Numeric", Total: "Consolidated" },
      edges: [["Total", "A"]],
    });
    await expect(
      svc.bulkUpsert("Dim", "Dim", [
        {
          name: "Total",
          type: "Consolidated",
          components: [{ name: "B", weight: 1 }],
        },
        {
          name: "A",
          type: "Consolidated",
          components: [{ name: "Total", weight: 1 }],
        },
      ]),
    ).resolves.toBeDefined();
  });

  it("reads the hierarchy only for children outside the list, and reuses that read", async () => {
    const { svc, posts, perRequest } = makeService({
      existing: { Old: "Numeric" },
    });
    await svc.bulkUpsert("Dim", "Dim", [
      { name: "L1", type: "Numeric" },
      {
        name: "C1",
        type: "Consolidated",
        components: [
          { name: "L1", weight: 1 },
          { name: "Old", weight: 1 },
        ],
      },
    ]);
    // One read, then only the missing elements: no refused optimistic POST.
    expect(perRequest.map((r) => r.method)).toEqual(["GET", "POST"]);
    expect(posts.map((p) => p.map((e) => e.Name))).toEqual([["L1", "C1"]]);

    const plain = makeService();
    await plain.svc.bulkUpsert("Dim", "Dim", WITH_CONSOL);
    expect(plain.perRequest.map((r) => r.method)).toEqual(["POST"]);
  });
});

// What TM1 does on a type change (measured on 11.8 and 12.5): v12 refuses
// String under a consolidation, v11 builds that impossible state, and a
// consolidation with children turning Numeric/String loses them silently.
describe("ElementService.bulkUpsert — type changes checked before writing", () => {
  const shapes: Record<string, { parents: string[]; kids: string[] }> = {
    Leaf: { parents: ["Mid"], kids: [] },
    Mid: { parents: ["Top"], kids: ["Leaf", "Leaf2"] },
  };
  const onSub = (r: SubRequest): SubResponse | undefined => {
    const name = /Elements\('([^']+)'\)/.exec(r.url)?.[1] ?? "";
    if (r.method === "GET" && r.url.includes("$expand=Parents"))
      return {
        id: r.id,
        status: 200,
        body: {
          Parents: (shapes[name]?.parents ?? []).map((Name) => ({ Name })),
          Components: (shapes[name]?.kids ?? []).map((Name) => ({ Name })),
        },
      };
    if (r.method === "GET" && r.url.includes("/Components"))
      return {
        id: r.id,
        status: 200,
        body: {
          value: (shapes[name]?.kids ?? []).map((Name) => ({ Name })),
        },
      };
    return undefined;
  };
  const existing = {
    Leaf: "Numeric",
    Mid: "Consolidated",
    Top: "Consolidated",
  };
  const writes = (b: SubRequest[][]) =>
    b.flat().filter((r) => r.method !== "GET");

  it("refuses String under a consolidation, writing nothing", async () => {
    const { svc, posts, batches } = makeService({ existing, onSub });
    const err = await svc
      .bulkUpsert("Dim", "Dim", [
        { name: "New", type: "Numeric" },
        { name: "Leaf", type: "String" },
      ])
      .catch((e) => e);
    expect(err).toMatchObject({ code: TM1ErrorCode.VALIDATION_ERROR });
    expect((err as TM1Error).message).toContain(
      "'Leaf' cannot become String while under 'Mid'",
    );
    // Only the atomic POST that TM1 refused whole: New was not created.
    expect(posts).toHaveLength(1);
    expect(writes(batches)).toEqual([]);
  });

  it("refuses a consolidation losing its children unless allowed", async () => {
    const refused = makeService({ existing, onSub });
    const err = await refused.svc
      .bulkUpsert("Dim", "Dim", [{ name: "Mid", type: "Numeric" }])
      .catch((e) => e);
    expect((err as TM1Error).message).toContain(
      "'Mid' would become Numeric and lose its 2 children (Leaf, Leaf2)",
    );
    expect(writes(refused.batches)).toEqual([]);

    const allowed = makeService({ existing, onSub });
    const res = await allowed.svc.bulkUpsert(
      "Dim",
      "Dim",
      [{ name: "Mid", type: "Numeric" }],
      { allowStructureLoss: true },
    );
    expect(res.typeChanges).toEqual([
      { name: "Mid", from: "Consolidated", to: "Numeric" },
    ]);
    expect(writes(allowed.batches).map((r) => r.body)).toEqual([
      { Type: "Numeric" },
    ]);
  });

  it("a dry run returns the plan and writes nothing", async () => {
    const { svc, posts, batches, perRequest } = makeService({
      existing,
      onSub,
    });
    const res = await svc.bulkUpsert(
      "Dim",
      "Dim",
      [
        { name: "New", type: "Numeric" },
        {
          name: "Top",
          type: "Consolidated",
          components: [{ name: "New", weight: 1 }],
        },
      ],
      { dryRun: true },
    );
    expect(res.plan).toEqual({
      create: ["New"],
      update: ["Top"],
      typeChanges: [],
      childrenReplaced: [{ name: "Top", removed: [], added: ["New"] }],
    });
    expect(posts).toEqual([]);
    expect(writes(batches)).toEqual([]);
    expect(perRequest.every((r) => r.method === "GET")).toBe(true);
  });

  it("a dry run names the children an existing consolidation would lose", async () => {
    const { svc } = makeService({
      existing: { ...existing, Leaf2: "Numeric" },
      onSub,
    });
    const res = await svc.bulkUpsert(
      "Dim",
      "Dim",
      [
        {
          name: "Mid",
          type: "Consolidated",
          components: [{ name: "Leaf", weight: 1 }],
        },
      ],
      { dryRun: true },
    );
    expect(res.plan?.childrenReplaced).toEqual([
      { name: "Mid", removed: ["Leaf2"], added: [] },
    ]);
  });

  for (const status of [403, 500]) {
    it(`a check read that fails with ${status} refuses the change`, async () => {
      const { svc, posts, batches } = makeService({
        existing,
        onSub: (r) =>
          r.method === "GET"
            ? { id: r.id, status, body: { error: { message: "no read" } } }
            : undefined,
      });
      const err = await svc
        .bulkUpsert("Dim", "Dim", [
          { name: "New", type: "Numeric" },
          { name: "Mid", type: "Numeric" },
        ])
        .catch((e) => e);
      expect((err as TM1Error).message).toContain(
        "'Mid' could not be checked (no read)",
      );
      // Only the atomic POST that TM1 refused whole.
      expect(posts).toHaveLength(1);
      expect(writes(batches)).toEqual([]);
    });
  }

  it("a dry run fails when it cannot read the children it would replace", async () => {
    const { svc } = makeService({
      existing,
      onSub: (r) =>
        r.method === "GET" && r.url.includes("/Components")
          ? { id: r.id, status: 403, body: { error: { message: "no read" } } }
          : onSub(r),
    });
    await expect(
      svc.bulkUpsert(
        "Dim",
        "Dim",
        [
          {
            name: "Mid",
            type: "Consolidated",
            components: [{ name: "Leaf", weight: 1 }],
          },
        ],
        { dryRun: true },
      ),
    ).rejects.toThrow("no read");
  });
});

describe("ElementService.bulkUpsert — a repeated name ends as its last entry", () => {
  const TRIPLE: ElementCreate[] = [
    { name: "A", type: "Numeric" },
    { name: "a", type: "String" },
    { name: "A", type: "Numeric" },
  ];
  const typePatches = (b: SubRequest[][]) =>
    b
      .flat()
      .filter((r) => r.method === "PATCH" && "Type" in (r.body as object));

  it("for a new name: no type change, the dry run agrees", async () => {
    const write = makeService();
    expect(
      (await write.svc.bulkUpsert("Dim", "Dim", TRIPLE)).typeChanges,
    ).toEqual([]);
    expect(write.posts).toEqual([[{ Name: "A", Type: "Numeric" }]]);
    expect(typePatches(write.batches)).toEqual([]);
    const dry = makeService();
    const res = await dry.svc.bulkUpsert("Dim", "Dim", TRIPLE, {
      dryRun: true,
    });
    expect(res.plan?.typeChanges).toEqual([]);
  });

  it("for an existing name: no type change; a differing last entry wins", async () => {
    const same = makeService({ existing: { A: "Numeric" } });
    expect(
      (await same.svc.bulkUpsert("Dim", "Dim", TRIPLE)).typeChanges,
    ).toEqual([]);
    expect(typePatches(same.batches)).toEqual([]);

    const last = makeService({ existing: { A: "String" } });
    const { typeChanges } = await last.svc.bulkUpsert("Dim", "Dim", TRIPLE);
    expect(typeChanges).toEqual([{ name: "A", from: "String", to: "Numeric" }]);
    expect(typePatches(last.batches).map((r) => r.body)).toEqual([
      { Type: "Numeric" },
    ]);
  });

  it("sends one Components write per name, from its last entry with components", async () => {
    const { svc, batches } = makeService();
    await svc.bulkUpsert("Dim", "Dim", [
      { name: "L1", type: "Numeric" },
      { name: "L2", type: "Numeric" },
      {
        name: "C",
        type: "Consolidated",
        components: [{ name: "L1", weight: 1 }],
      },
      {
        name: "C",
        type: "Consolidated",
        components: [{ name: "L2", weight: 2 }],
      },
      { name: "C", type: "Consolidated" },
    ]);
    const flat = batches.flat();
    expect(flat.filter(isComponentsPatch).map((r) => r.body)).toEqual([
      {
        Components: [
          {
            "@odata.id": "Dimensions('Dim')/Hierarchies('Dim')/Elements('L2')",
            Weight: 2,
          },
        ],
      },
    ]);
    expect(
      flat.filter((r) => r.url.includes("/Edges(")).map((r) => r.url),
    ).toEqual([
      "Dimensions('Dim')/Hierarchies('Dim')/Edges(ParentName='C',ComponentName='L2')",
    ]);
  });
});

describe("ElementService.bulkUpsert — no $batch", () => {
  it("surfaces a refused envelope instead of re-driving the writes", async () => {
    const refused = new TM1Error({
      code: TM1ErrorCode.NOT_FOUND,
      message: "no $batch here",
      httpStatus: 404,
    });
    const { svc, perRequest } = makeService({ throwOnBatch: refused });
    await expect(svc.bulkUpsert("Dim", "Dim", WITH_CONSOL)).rejects.toBe(
      refused,
    );
    // Only the create went out; nothing was replayed per element.
    expect(perRequest).toHaveLength(1);
  });
});

// The weights, plus the one thing only a batch can get wrong: two edges under
// one element must not reuse an id. v12 rejects an envelope with duplicate ids
// outright.
describe("bulkUpsert batch path — consolidation weights", () => {
  const WEIGHTED: ElementCreate[] = [
    { name: "L1", type: "Numeric" },
    { name: "L2", type: "Numeric" },
    {
      name: "C1",
      type: "Consolidated",
      components: [
        { name: "L1", weight: -1 },
        { name: "L2", weight: 3 },
      ],
    },
  ];

  it("PATCHes each deviating Edge, with unique ids, after the Components pass", async () => {
    const { svc, batches } = makeService();
    await svc.bulkUpsert("Dim", "Dim", WEIGHTED);

    const edgeBatch = batches.find((reqs) =>
      reqs.some((r) => r.url.includes("/Edges(")),
    );
    expect(edgeBatch).toBeDefined();
    expect(edgeBatch).toHaveLength(2);
    expect(new Set(edgeBatch!.map((r) => r.id)).size).toBe(2);
    expect(edgeBatch!.map((r) => r.body)).toEqual([
      { Weight: -1 },
      { Weight: 3 },
    ]);

    // Order: the edge has to exist before its weight can be set.
    const componentsBatchIdx = batches.findIndex((reqs) =>
      reqs.some((r) => (r.body as { Components?: unknown })?.Components),
    );
    expect(batches.indexOf(edgeBatch!)).toBeGreaterThan(componentsBatchIdx);
  });

  it("a rejected weight fails the whole upsert", async () => {
    const { svc } = makeService({
      onSub: (r) =>
        r.url.includes("/Edges(")
          ? { id: r.id, status: 400, body: { error: { message: "nope" } } }
          : undefined,
    });
    await expect(svc.bulkUpsert("Dim", "Dim", WEIGHTED)).rejects.toThrow();
  });

  it("sends no weight batch when every weight is 1", async () => {
    const { svc, batches } = makeService();
    await svc.bulkUpsert("Dim", "Dim", [
      { name: "L1", type: "Numeric" },
      {
        name: "C1",
        type: "Consolidated",
        components: [{ name: "L1", weight: 1 }],
      },
    ]);
    expect(
      batches.some((reqs) => reqs.some((r) => r.url.includes("/Edges("))),
    ).toBe(false);
  });
});
