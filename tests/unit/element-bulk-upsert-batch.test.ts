import { describe, it, expect } from "vitest";
import { contractCheckedHttp } from "../helpers/contract-http.js";
import { ElementService } from "../../src/tm1-client/services/element-service.js";
import {
  BATCH_PROBE_ID,
  BatchService,
  BatchUnsupportedError,
} from "../../src/tm1-client/services/batch-service.js";
import type { TM1HttpClient } from "../../src/tm1-client/http.js";
import type { CellService } from "../../src/tm1-client/services/cell-service.js";
import type { ElementCreate } from "../../src/types.js";
import { TM1Error, TM1ErrorCode } from "../../src/types.js";

// bulkUpsert creates with one atomic Elements POST (order kept, nothing
// created when one entry is refused; measured on 11.8 and 12.5) and batches
// the later passes. These pin that path against the SAME contract the
// per-request path has (element-bulk-upsert.test.ts): pass barrier,
// typeChanges in element order, throw-on-any-hard-failure — plus the fallback.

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
        if (requests.length === 1 && requests[0].id === BATCH_PROBE_ID)
          return {
            responses: [{ id: BATCH_PROBE_ID, status: 200, body: {} }],
          } as T;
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
    // E2 is untouched — no pointless write, and no per-element type probe.
    const flat = batches.flat();
    expect(flat.some((r) => r.method === "GET")).toBe(false);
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

describe("ElementService.bulkUpsert — fallback to the per-request path", () => {
  it("falls back when the server has no $batch endpoint", async () => {
    const { svc, perRequest, posts } = makeService({
      throwOnBatch: new TM1Error({
        code: TM1ErrorCode.NOT_FOUND,
        message: "no $batch here",
        httpStatus: 404,
      }),
    });

    const { typeChanges } = await svc.bulkUpsert("Dim", "Dim", WITH_CONSOL);

    expect(typeChanges).toEqual([]);
    expect(posts).toHaveLength(1);
    // The per-request path finished the job: the Components PATCH went out
    // on its own.
    expect(perRequest.filter((c) => c.method === "PATCH")).toHaveLength(1);
  });

  it("does not re-probe $batch on a later bulkUpsert once it is known unsupported", async () => {
    let batchAttempts = 0;
    const http = contractCheckedHttp({
      async request<T>(_method: string, path: string): Promise<T> {
        if (path === "/api/v1/$batch") {
          batchAttempts++;
          throw new TM1Error({
            code: TM1ErrorCode.NOT_FOUND,
            message: "nope",
            httpStatus: 404,
          });
        }
        return undefined as T;
      },
    } as unknown as TM1HttpClient);
    const svc = new ElementService(
      http,
      {} as unknown as CellService,
      new BatchService(http),
    );

    await svc.bulkUpsert("Dim", "Dim", WITH_CONSOL);
    await svc.bulkUpsert("Dim", "Dim", WITH_CONSOL);
    expect(batchAttempts).toBe(1);
  });

  it("does NOT fall back on a systemic transport failure (no silent re-drive of writes)", async () => {
    const boom = new TM1Error({
      code: TM1ErrorCode.CONNECTION_FAILED,
      message: "socket died",
    });
    const { svc, perRequest } = makeService({ throwOnBatch: boom });
    await expect(svc.bulkUpsert("Dim", "Dim", WITH_CONSOL)).rejects.toBe(boom);
    // Only the create went out; nothing was replayed per element.
    expect(perRequest).toHaveLength(1);
  });

  it("does NOT fall back on a sub-request failure — that is a real element error", async () => {
    const { svc, perRequest } = makeService({
      onSub: (r) => ({
        id: r.id,
        status: 400,
        body: { error: { message: "Invalid element type" } },
      }),
    });
    await expect(
      svc.bulkUpsert("Dim", "Dim", WITH_CONSOL),
    ).rejects.toMatchObject({ message: "Invalid element type" });
    expect(perRequest).toHaveLength(1);
  });

  it("uses the per-request path when no BatchService is wired", async () => {
    const calls: string[] = [];
    const http = contractCheckedHttp({
      async request<T>(method: string, path: string): Promise<T> {
        calls.push(`${method} ${path}`);
        return undefined as T;
      },
    } as unknown as TM1HttpClient);
    const svc = new ElementService(http, {} as unknown as CellService);
    await svc.bulkUpsert("Dim", "Dim", [{ name: "L1", type: "Numeric" }]);
    expect(calls.some((c) => c.includes("$batch"))).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("BatchUnsupportedError never escapes bulkUpsert", async () => {
    const { svc } = makeService({
      throwOnBatch: new BatchUnsupportedError("synthetic"),
    });
    // A BatchUnsupportedError thrown by the transport stub is not a TM1Error, so
    // it propagates out of BatchService untouched — bulkUpsert must still treat
    // it as "no batch" and complete via the fallback.
    await expect(svc.bulkUpsert("Dim", "Dim", WITH_CONSOL)).resolves.toEqual({
      typeChanges: [],
    });
  });
});

// Same weight contract as the per-request path, plus the one thing only the
// batch path can get wrong: two edges under one element must not reuse an id.
// v12 rejects an envelope with duplicate ids outright.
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
