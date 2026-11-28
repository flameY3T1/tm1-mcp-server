import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { stubContractCheckedFetch } from "../helpers/contract-fetch.js";
import type pino from "pino";
import type { FnSpy } from "../helpers/spy-types.js";
import { TM1Client } from "../../src/tm1-client.js";
import { SessionManager } from "../../src/session-manager.js";
import { TM1Error, TM1ErrorCode } from "../../src/types.js";
import type { TM1Config } from "../../src/config.js";
import { baseTestConfig } from "../helpers/tm1-config.js";

const mockLogger = {
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  fatal: vi.fn(),
  trace: vi.fn(),
  child: vi.fn().mockReturnThis(),
  level: "silent",
  flush: vi.fn(),
} as unknown as pino.Logger;

function makeConfig(): TM1Config {
  return {
    ...baseTestConfig,
    baseUrl: "https://tm1server:8010",
    user: "admin",
    password: "secret",
    ssl: { rejectUnauthorized: true },
    keepAliveIntervalMs: 60000,
    requestTimeoutMs: 5000,
    logLevel: "info",
  };
}

function ok(body?: unknown): Response {
  const bodyText = body !== undefined ? JSON.stringify(body) : "";
  return {
    ok: true,
    status: body === undefined ? 204 : 200,
    statusText: "OK",
    headers: new Headers(),
    text: vi.fn().mockResolvedValue(bodyText),
    json: vi.fn().mockResolvedValue(body),
  } as unknown as Response;
}

function notFound(): Response {
  return {
    ok: false,
    status: 404,
    statusText: "Not Found",
    headers: new Headers(),
    text: vi
      .fn()
      .mockResolvedValue(JSON.stringify({ error: { message: "Not found" } })),
  } as unknown as Response;
}

describe("DimensionService.resolveDefaultMember", () => {
  let fetchSpy: FnSpy;
  let client: TM1Client;

  beforeEach(() => {
    fetchSpy = vi.fn();
    stubContractCheckedFetch(fetchSpy);
    const config = makeConfig();
    const sm = new SessionManager(config, mockLogger);
    vi.spyOn(sm, "ensureSession").mockResolvedValue("s");
    vi.spyOn(sm, "authenticate").mockResolvedValue("s");
    vi.spyOn(sm, "startKeepAlive").mockImplementation(() => {});
    vi.spyOn(sm, "stopKeepAlive").mockImplementation(() => {});
    client = new TM1Client(config, sm, mockLogger);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // Wire shape measured on 11.8 and 12: DefaultMember always answers (TM1's
  // own pick when unset), its TM1 level sits on Element; what is stored lives
  // in }HierarchyProperties (v11) or Hierarchy.DefaultMemberName (v12).
  const member = (name: string, level: number) =>
    ok({
      Name: name,
      Element: {
        "@odata.etag": 'W/"e"',
        "@odata.id": "Elements('x')",
        Level: level,
      },
    });
  const storedCell = (value: string) =>
    ok({ ID: "cs1", Cells: [{ Value: value }] });
  const route = (routes: Array<[RegExp, () => Response]>) =>
    fetchSpy.mockImplementation((url: string) => {
      const hit = routes.find(([re]) => re.test(decodeURIComponent(url)));
      return Promise.resolve(hit ? hit[1]() : ok(undefined));
    });

  it("source=defined only when the stored default is the member in effect", async () => {
    route([
      [/DefaultMember\?/, () => member("All Periods", 4)],
      [/ExecuteMDX/, () => storedCell("all periods")],
    ]);

    const res = await client.dimensions.resolveDefaultMember("Period");

    expect(res).toEqual({
      dimension: "Period",
      hierarchy: "Period",
      resolved: { name: "All Periods", level: 4 },
      source: "defined",
      confidence: "high",
    });
    const mdx = JSON.parse(
      fetchSpy.mock.calls.find((c) => String(c[0]).includes("ExecuteMDX"))![1]
        .body as string,
    ).MDX as string;
    expect(mdx).toContain("[}Dimensions].[Period]");
    expect(mdx).toContain("[}Hierarchies].[hierarchy0]");
  });

  it("v11 alternate hierarchy reads the 'Dim:Hier' cell, MDX-escaped", async () => {
    route([
      [/DefaultMember\?/, () => member("Top", 1)],
      [/ExecuteMDX/, () => storedCell("Top")],
    ]);

    await client.dimensions.resolveDefaultMember("Re]gion", "Alt");

    const mdx = JSON.parse(
      fetchSpy.mock.calls.find((c) => String(c[0]).includes("ExecuteMDX"))![1]
        .body as string,
    ).MDX as string;
    expect(mdx).toContain("[}Dimensions].[Re]]gion:Alt]");
  });

  it("unset default: TM1's pick keeps its name but is labelled first_root, not defined", async () => {
    route([
      [/DefaultMember\?/, () => member("b_root", 1)],
      [/ExecuteMDX/, () => storedCell("")],
      [
        /Elements\?.*not Parents\/any\(\)/,
        () =>
          ok({
            "@odata.count": 2,
            value: [
              { Name: "b_root", Level: 1 },
              { Name: "a_root", Level: 1 },
            ],
          }),
      ],
    ]);

    const res = await client.dimensions.resolveDefaultMember("Product");

    expect(res.resolved).toEqual({ name: "b_root", level: 1 });
    expect(res.source).toBe("first_root");
    expect(res.confidence).toBe("medium");
    expect(res.alternatives?.roots).toEqual([
      { name: "b_root", level: 1 },
      { name: "a_root", level: 1 },
    ]);
    expect(res.warning).toMatch(/first of 2 parentless roots/);
    const rootsUrl = decodeURIComponent(
      String(
        fetchSpy.mock.calls.find((c) => String(c[0]).includes("Parents"))![0],
      ),
    );
    expect(rootsUrl).toContain("$orderby=Level desc,Index");
  });

  it("unset default on a stray leaf while consolidations exist: low", async () => {
    route([
      [/DefaultMember\?/, () => member("orphan", 0)],
      [/ExecuteMDX/, () => storedCell("")],
      [
        /Elements\?.*not Parents\/any\(\)/,
        () =>
          ok({
            "@odata.count": 2,
            value: [
              { Name: "Total", Level: 1 },
              { Name: "orphan", Level: 0 },
            ],
          }),
      ],
    ]);

    const res = await client.dimensions.resolveDefaultMember("Region");

    expect(res.resolved).toEqual({ name: "orphan", level: 0 });
    expect(res.source).toBe("first_root");
    expect(res.confidence).toBe("low");
    expect(res.alternatives?.roots[0]).toEqual({ name: "Total", level: 1 });
    expect(res.warning).toMatch(/leaf 'orphan'.*consolidated roots exist/);
  });

  it("unset default in a flat hierarchy: index_1, low, may be intended", async () => {
    route([
      [/DefaultMember\?/, () => member("Actual", 0)],
      [/ExecuteMDX/, () => storedCell("")],
      [
        /Elements\?.*not Parents\/any\(\)/,
        () =>
          ok({
            "@odata.count": 2,
            value: [
              { Name: "Actual", Level: 0 },
              { Name: "Budget", Level: 0 },
            ],
          }),
      ],
    ]);

    const res = await client.dimensions.resolveDefaultMember("Version");

    expect(res.source).toBe("index_1");
    expect(res.confidence).toBe("low");
    expect(res.alternatives?.indexOne).toBe("Actual");
    expect(res.warning).toMatch(/flat hierarchy.*can be intended/);
  });

  it("stale stored default (element gone) is reported, not trusted", async () => {
    route([
      [/DefaultMember\?/, () => member("Total", 2)],
      [/ExecuteMDX/, () => storedCell("Deleted")],
      [
        /Elements\?.*not Parents\/any\(\)/,
        () => ok({ "@odata.count": 1, value: [{ Name: "Total", Level: 2 }] }),
      ],
    ]);

    const res = await client.dimensions.resolveDefaultMember("Region");

    expect(res.source).toBe("single_root");
    expect(res.confidence).toBe("medium");
    expect(res.warning).toMatch(
      /Stored default member 'Deleted' is not in effect/,
    );
  });

  it("a denied }HierarchyProperties read degrades to derived, not an error", async () => {
    route([
      [/DefaultMember\?/, () => member("Total", 2)],
      [
        /ExecuteMDX/,
        () =>
          ({
            ok: false,
            status: 400,
            statusText: "Bad Request",
            headers: new Headers(),
            text: vi.fn().mockResolvedValue(
              JSON.stringify({
                error: { code: "278", message: "ObjectSecurityNoReadRights" },
              }),
            ),
          }) as unknown as Response,
      ],
      [
        /Elements\?.*not Parents\/any\(\)/,
        () => ok({ "@odata.count": 1, value: [{ Name: "Total", Level: 2 }] }),
      ],
    ]);

    const res = await client.dimensions.resolveDefaultMember("Region");

    expect(res.source).toBe("single_root");
    expect(res.resolved).toEqual({ name: "Total", level: 2 });
  });

  it("v12 reads the stored name from Hierarchy.DefaultMemberName", async () => {
    const config = { ...makeConfig(), version: 12 as const };
    const sm = new SessionManager(config, mockLogger);
    vi.spyOn(sm, "ensureSession").mockResolvedValue("s");
    const v12 = new TM1Client(config, sm, mockLogger);
    route([
      [/DefaultMember\?/, () => member("a_root", 1)],
      [
        /\?\$select=DefaultMemberName/,
        () => ok({ DefaultMemberName: "a_root" }),
      ],
    ]);

    const res = await v12.dimensions.resolveDefaultMember("Product");

    expect(res.source).toBe("defined");
    expect(
      fetchSpy.mock.calls.some((c) => String(c[0]).includes("ExecuteMDX")),
    ).toBe(false);
  });

  it("Tier 1: defaults hierarchyName to dimensionName when omitted", async () => {
    route([
      [/DefaultMember\?/, () => member("Total", 1)],
      [/ExecuteMDX/, () => storedCell("Total")],
    ]);

    await client.dimensions.resolveDefaultMember("Region");

    const url = fetchSpy.mock.calls[0][0];
    expect(url).toContain(
      "Dimensions('Region')/Hierarchies('Region')/DefaultMember",
    );
  });

  it("Tier 1: respects explicit hierarchyName parameter", async () => {
    route([
      [/DefaultMember\?/, () => member("Top", 1)],
      [/ExecuteMDX/, () => storedCell("Top")],
    ]);

    await client.dimensions.resolveDefaultMember("Region", "Reporting");

    const url = fetchSpy.mock.calls[0][0];
    expect(url).toContain("Hierarchies('Reporting')/DefaultMember");
  });

  it("Tier 2 (single root): falls through 404 DefaultMember, returns unique parentless root, medium confidence (derived, not maintained)", async () => {
    fetchSpy.mockResolvedValueOnce(notFound());
    fetchSpy.mockResolvedValueOnce(
      ok({
        value: [
          { Name: "Total", Level: 3, Parents: [] },
          { Name: "Europe", Level: 2, Parents: [{ Name: "Total" }] },
          { Name: "Germany", Level: 0, Parents: [{ Name: "Europe" }] },
        ],
      }),
    );

    const res = await client.dimensions.resolveDefaultMember("Region");

    expect(res.source).toBe("single_root");
    // D6: a server-derived fallback must NOT claim tier-1 (high) confidence;
    // high is reserved for the explicitly maintained DefaultMember attribute.
    expect(res.confidence).toBe("medium");
    expect(res.resolved).toEqual({ name: "Total", level: 3 });
    expect(res.warning).toMatch(/not maintained/);
  });

  it("Tier 2 (single root): also falls through 204 empty DefaultMember", async () => {
    fetchSpy.mockResolvedValueOnce(ok(undefined));
    fetchSpy.mockResolvedValueOnce(
      ok({
        value: [
          { Name: "All", Level: 5, Parents: [] },
          { Name: "Sub", Level: 0, Parents: [{ Name: "All" }] },
        ],
      }),
    );

    const res = await client.dimensions.resolveDefaultMember("Period");

    expect(res.source).toBe("single_root");
    expect(res.resolved.name).toBe("All");
  });

  it("Tier 2 (multiple roots): returns first_root with medium confidence and full alternatives", async () => {
    fetchSpy.mockResolvedValueOnce(notFound());
    fetchSpy.mockResolvedValueOnce(
      ok({
        value: [
          { Name: "Discontinued", Level: 2, Parents: [] },
          { Name: "Active Products", Level: 3, Parents: [] },
          { Name: "ProdA", Level: 0, Parents: [{ Name: "Active Products" }] },
        ],
      }),
    );

    const res = await client.dimensions.resolveDefaultMember("Product");

    expect(res.source).toBe("first_root");
    expect(res.confidence).toBe("medium");
    expect(res.resolved).toEqual({ name: "Active Products", level: 3 });
    expect(res.alternatives?.roots).toEqual([
      { name: "Active Products", level: 3 },
      { name: "Discontinued", level: 2 },
    ]);
    expect(res.alternatives?.indexOne).toBe("Discontinued");
    expect(res.warning).toMatch(/2 parentless roots/);
  });

  it("Tier 3 (no roots, flat dim): falls back to insertion-order index 1 with low confidence", async () => {
    fetchSpy.mockResolvedValueOnce(notFound());
    fetchSpy.mockResolvedValueOnce(
      ok({
        value: [
          { Name: "Jan", Level: 0, Parents: [{ Name: "Q1" }] },
          { Name: "Feb", Level: 0, Parents: [{ Name: "Q1" }] },
        ],
      }),
    );

    const res = await client.dimensions.resolveDefaultMember("Month");

    expect(res.source).toBe("index_1");
    expect(res.confidence).toBe("low");
    expect(res.resolved.name).toBe("Jan");
    expect(res.alternatives?.indexOne).toBe("Jan");
    expect(res.warning).toMatch(/cyclic/);
  });

  it("throws NOT_FOUND when hierarchy returns no elements after fallback", async () => {
    fetchSpy.mockResolvedValueOnce(notFound());
    fetchSpy.mockResolvedValueOnce(ok({ value: [] }));

    await expect(
      client.dimensions.resolveDefaultMember("Empty"),
    ).rejects.toMatchObject({ code: TM1ErrorCode.NOT_FOUND });
  });

  it("propagates non-404 errors from DefaultMember fetch", async () => {
    fetchSpy.mockResolvedValueOnce({
      ok: false,
      status: 500,
      statusText: "Server Error",
      headers: new Headers(),
      text: vi.fn().mockResolvedValue(""),
    });

    await expect(
      client.dimensions.resolveDefaultMember("Region"),
    ).rejects.toBeInstanceOf(TM1Error);
  });

  it("encodes special characters in dimension and hierarchy names", async () => {
    route([
      [/DefaultMember\?/, () => member("X", 1)],
      [/ExecuteMDX/, () => storedCell("X")],
    ]);

    await client.dimensions.resolveDefaultMember("My Dim", "My Hier");

    const url = fetchSpy.mock.calls[0][0];
    expect(url).toContain("Dimensions('My%20Dim')");
    expect(url).toContain("Hierarchies('My%20Hier')");
  });
});
