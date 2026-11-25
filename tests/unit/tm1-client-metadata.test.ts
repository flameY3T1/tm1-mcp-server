import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { stubContractCheckedFetch } from "../helpers/contract-fetch.js";
import type pino from "pino";
import type { FnSpy } from "../helpers/spy-types.js";
import { TM1Client } from "../../src/tm1-client.js";
import { SessionManager } from "../../src/session-manager.js";
import type { TM1Config } from "../../src/config.js";
import {
  answerHierarchy,
  type PoolElement,
} from "../helpers/hierarchy-fake.js";
import { baseTestConfig } from "../helpers/tm1-config.js";

// ── Helpers ──────────────────────────────────────────────────────────────────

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

function mockResponse(body: unknown): Response {
  const bodyText = JSON.stringify(body);
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    headers: new Headers(),
    text: vi.fn().mockResolvedValue(bodyText),
    json: vi.fn().mockResolvedValue(body),
  } as unknown as Response;
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("TM1Client – Metadata Methods", () => {
  let fetchSpy: FnSpy;
  let client: TM1Client;

  beforeEach(() => {
    fetchSpy = vi.fn();
    stubContractCheckedFetch(fetchSpy);

    const config = makeConfig();
    const sessionManager = new SessionManager(config, mockLogger);
    vi.spyOn(sessionManager, "ensureSession").mockResolvedValue("session123");
    vi.spyOn(sessionManager, "authenticate").mockResolvedValue("session123");
    vi.spyOn(sessionManager, "startKeepAlive").mockImplementation(() => {});
    vi.spyOn(sessionManager, "stopKeepAlive").mockImplementation(() => {});

    client = new TM1Client(config, sessionManager, mockLogger);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // ── getCubes() ─────────────────────────────────────────────────────────────

  describe("getCubes()", () => {
    it("should return cubes with name and dimension names", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          value: [
            {
              Name: "SalesCube",
              Dimensions: [
                { Name: "Region" },
                { Name: "Product" },
                { Name: "Time" },
              ],
            },
            {
              Name: "PlanCube",
              Dimensions: [{ Name: "Account" }, { Name: "Time" }],
            },
          ],
        }),
      );

      const cubes = await client.cubes.list();

      expect(cubes).toEqual([
        { name: "SalesCube", dimensions: ["Region", "Product", "Time"] },
        { name: "PlanCube", dimensions: ["Account", "Time"] },
      ]);

      const [url] = fetchSpy.mock.calls[0];
      // Light path pins $select=Name so TM1 doesn't ship every cube's Rules blob.
      expect(url).toContain(
        "/api/v1/Cubes?$select=Name&$expand=Dimensions($select=Name)",
      );
      expect(String(url)).toContain("$select=Name");
    });

    it("should return empty array when no cubes exist", async () => {
      fetchSpy.mockResolvedValueOnce(mockResponse({ value: [] }));

      const cubes = await client.cubes.list();
      expect(cubes).toEqual([]);
    });

    it("should still request Rules when includeRules=true (hasRules derivation)", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          value: [
            {
              Name: "SalesCube",
              Rules: "SKIPCHECK;\nFEEDERS;",
              Dimensions: [{ Name: "Region" }],
            },
            { Name: "PlanCube", Rules: "", Dimensions: [{ Name: "Time" }] },
          ],
        }),
      );

      const cubes = await client.cubes.list({ includeRules: true });

      expect(cubes).toEqual([
        { name: "SalesCube", dimensions: ["Region"], hasRules: true },
        { name: "PlanCube", dimensions: ["Time"], hasRules: false },
      ]);

      const [url] = fetchSpy.mock.calls[0];
      expect(url).toContain(
        "/api/v1/Cubes?$select=Name,Rules&$expand=Dimensions($select=Name)",
      );
    });
  });

  // ── getDimensions() ────────────────────────────────────────────────────────

  describe("getDimensions()", () => {
    it("should return dimensions with name and hierarchy names", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          value: [
            {
              Name: "Region",
              Hierarchies: [{ Name: "Region" }, { Name: "Country" }],
            },
            { Name: "Time", Hierarchies: [{ Name: "Time" }] },
          ],
        }),
      );

      const dims = await client.dimensions.list();

      expect(dims).toEqual([
        { name: "Region", hierarchies: ["Region", "Country"] },
        { name: "Time", hierarchies: ["Time"] },
      ]);

      const [url] = fetchSpy.mock.calls[0];
      expect(url).toContain(
        "/api/v1/Dimensions?$expand=Hierarchies($select=Name)",
      );
    });

    it("should return empty array when no dimensions exist", async () => {
      fetchSpy.mockResolvedValueOnce(mockResponse({ value: [] }));

      const dims = await client.dimensions.list();
      expect(dims).toEqual([]);
    });

    it("should include elementCounts when includeElementCount=true", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          value: [
            {
              Name: "Region",
              Hierarchies: [
                { Name: "Region", "Elements@odata.count": 12 },
                { Name: "Country", "Elements@odata.count": 195 },
              ],
            },
            {
              Name: "Time",
              Hierarchies: [{ Name: "Time", "Elements@odata.count": 24 }],
            },
          ],
        }),
      );

      const dims = await client.dimensions.list({ includeElementCount: true });

      expect(dims).toEqual([
        {
          name: "Region",
          hierarchies: ["Region", "Country"],
          elementCounts: { Region: 12, Country: 195 },
        },
        {
          name: "Time",
          hierarchies: ["Time"],
          elementCounts: { Time: 24 },
        },
      ]);

      const [url] = fetchSpy.mock.calls[0];
      expect(url).toContain("$expand=Elements($count=true;$top=0)");
    });

    it("should default missing Elements@odata.count to 0", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          value: [{ Name: "Empty", Hierarchies: [{ Name: "Empty" }] }],
        }),
      );

      const dims = await client.dimensions.list({ includeElementCount: true });
      expect(dims[0].elementCounts).toEqual({ Empty: 0 });
    });
  });

  // ── getHierarchy() ─────────────────────────────────────────────────────────

  describe("getHierarchy()", () => {
    beforeEach(() => {
      // get() fetches /Edges alongside the element expand (real weight join).
      // Serve an empty edge list as the fallback response so each test only
      // needs to mock the main hierarchy response via mockResolvedValueOnce.
      fetchSpy.mockResolvedValue(mockResponse({ value: [] }));
    });

    it("reads edge weights off the elements themselves (P&L -1 weights)", async () => {
      // Element carries an `Edges` navigation with its OUTGOING edges, so the
      // weights arrive with the page. Reading the hierarchy's whole Edges
      // collection instead cost 21.6 MB on a 171k-element dimension against
      // 309 KB for this shape — and a second round trip.
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          Name: "Account",
          Elements: [
            {
              Name: "Profit",
              Type: "Consolidated",
              Level: 1,
              Parents: [],
              Edges: [
                { ComponentName: "Revenue", Weight: 1 },
                { ComponentName: "Costs", Weight: -1 },
              ],
            },
            {
              Name: "Revenue",
              Type: "Numeric",
              Level: 0,
              Parents: [{ Name: "Profit" }],
              Edges: [],
            },
            {
              Name: "Costs",
              Type: "Numeric",
              Level: 0,
              Parents: [{ Name: "Profit" }],
              Edges: [],
            },
          ],
        }),
      );

      const hierarchy = await client.hierarchies.get("Account", "Account");

      expect(hierarchy.elements[0].children).toEqual([
        { name: "Revenue", weight: 1 },
        { name: "Costs", weight: -1 },
      ]);

      // One request, and the expand asks for both navigations.
      expect(fetchSpy).toHaveBeenCalledOnce();
      const url = String(fetchSpy.mock.calls[0][0]);
      expect(url).toContain("Edges($select=ComponentName,Weight)");
      expect(url).toContain("Parents($select=Name)");
    });

    it("falls back to the TM1 default weight 1 for edges missing from the lookup", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          Name: "Region",
          Elements: [
            { Name: "Europe", Type: "Consolidated", Level: 1, Parents: [] },
            {
              Name: "Germany",
              Type: "Numeric",
              Level: 0,
              Parents: [{ Name: "Europe" }],
            },
          ],
        }),
      );
      // Edges endpoint answers, but without a row for this parent/child pair.
      fetchSpy.mockResolvedValueOnce(mockResponse({ value: [] }));

      const hierarchy = await client.hierarchies.get("Region", "Region");

      expect(hierarchy.elements[0].children).toEqual([
        { name: "Germany", weight: 1 },
      ]);
    });

    it("skips the Edges request entirely when no kept parent/child pair exists (leaf-only query)", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          Name: "Region",
          Elements: [
            // level=0 narrow query: parents reference elements outside the result.
            {
              Name: "Germany",
              Type: "Numeric",
              Level: 0,
              Parents: [{ Name: "Europe" }],
            },
            {
              Name: "France",
              Type: "Numeric",
              Level: 0,
              Parents: [{ Name: "Europe" }],
            },
          ],
        }),
      );

      const hierarchy = await client.hierarchies.get("Region", "Region", {
        level: 0,
      });

      expect(hierarchy.elements.map((e) => e.children)).toEqual([[], []]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0][0])).not.toContain("/Edges");
    });

    it("should return hierarchy with elements, parents and children", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          Name: "Region",
          Elements: [
            {
              Name: "Europe",
              Type: "Consolidated",
              Level: 1,
              Parents: [],
              Children: [
                { Name: "Germany", Weight: 1 },
                { Name: "France", Weight: 1 },
              ],
            },
            {
              Name: "Germany",
              Type: "Numeric",
              Level: 0,
              Parents: [{ Name: "Europe" }],
              Children: [],
            },
            {
              Name: "France",
              Type: "Numeric",
              Level: 0,
              Parents: [{ Name: "Europe" }],
              Children: [],
            },
          ],
        }),
      );

      const hierarchy = await client.hierarchies.get("Region", "Region");

      expect(hierarchy.name).toBe("Region");
      expect(hierarchy.dimensionName).toBe("Region");
      expect(hierarchy.elements).toHaveLength(3);

      const europe = hierarchy.elements[0];
      expect(europe.name).toBe("Europe");
      expect(europe.type).toBe("Consolidated");
      expect(europe.level).toBe(1);
      expect(europe.parents).toEqual([]);
      expect(europe.children).toEqual([
        { name: "Germany", weight: 1 },
        { name: "France", weight: 1 },
      ]);

      const germany = hierarchy.elements[1];
      expect(germany.parents).toEqual(["Europe"]);
      expect(germany.children).toEqual([]);
    });

    it("should handle elements without Parents/Children arrays", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          Name: "Measures",
          Elements: [{ Name: "Amount", Type: "Numeric", Level: 0 }],
        }),
      );

      const hierarchy = await client.hierarchies.get("Measures", "Measures");

      expect(hierarchy.elements[0].parents).toEqual([]);
      expect(hierarchy.elements[0].children).toEqual([]);
    });

    it("should encode special characters in dimension/hierarchy names", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({ Name: "My Dim", Elements: [] }),
      );

      await client.hierarchies.get("My Dim", "My Hier");

      const [url] = fetchSpy.mock.calls[0];
      expect(url).toContain("Dimensions('My%20Dim')");
      expect(url).toContain("Hierarchies('My%20Hier')");
    });

    it("should push nameContains to OData $filter as contains()", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({ Name: "Region", Elements: [] }),
      );
      await client.hierarchies.get("Region", "Region", { nameContains: "DE" });
      const [url] = fetchSpy.mock.calls[0];
      expect(decodeURIComponent(url as string)).toContain(
        "contains(Name, 'DE')",
      );
    });

    it("should push nameStartsWith to OData $filter as startswith()", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({ Name: "Region", Elements: [] }),
      );
      await client.hierarchies.get("Region", "Region", {
        nameStartsWith: "FY24_",
      });
      const [url] = fetchSpy.mock.calls[0];
      expect(decodeURIComponent(url as string)).toContain(
        "startswith(Name, 'FY24_')",
      );
    });

    it("should escape single quotes in OData name filters", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({ Name: "Region", Elements: [] }),
      );
      await client.hierarchies.get("Region", "Region", {
        nameContains: "Foo's",
      });
      const [url] = fetchSpy.mock.calls[0];
      expect(decodeURIComponent(url as string)).toContain(
        "contains(Name, 'Foo''s')",
      );
    });

    it("should apply nameRegex client-side and prune dangling parents", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          Name: "Region",
          Elements: [
            { Name: "Europe", Type: "Consolidated", Level: 1, Parents: [] },
            {
              Name: "DE_Bayern",
              Type: "Numeric",
              Level: 0,
              Parents: [{ Name: "Europe" }],
            },
            {
              Name: "FR_Paris",
              Type: "Numeric",
              Level: 0,
              Parents: [{ Name: "Europe" }],
            },
          ],
        }),
      );
      const hierarchy = await client.hierarchies.get("Region", "Region", {
        nameRegex: "^DE_",
      });
      expect(hierarchy.elements).toHaveLength(1);
      expect(hierarchy.elements[0].name).toBe("DE_Bayern");
      expect(hierarchy.elements[0].parents).toEqual([]);
    });

    it("should not push nameRegex to OData (client-side only)", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({ Name: "Region", Elements: [] }),
      );
      await client.hierarchies.get("Region", "Region", { nameRegex: "^X" });
      const [url] = fetchSpy.mock.calls[0];
      expect(decodeURIComponent(url as string)).not.toContain("$filter");
    });

    it("should move $top client-side when nameRegex set", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          Name: "Region",
          Elements: [
            { Name: "DE_1", Type: "Numeric", Level: 0 },
            { Name: "DE_2", Type: "Numeric", Level: 0 },
            { Name: "DE_3", Type: "Numeric", Level: 0 },
            { Name: "FR_1", Type: "Numeric", Level: 0 },
          ],
        }),
      );
      const hierarchy = await client.hierarchies.get("Region", "Region", {
        nameRegex: "^DE_",
        topN: 2,
      });
      const [url] = fetchSpy.mock.calls[0];
      expect(decodeURIComponent(url as string)).not.toContain("$top");
      expect(hierarchy.elements).toHaveLength(2);
      expect(hierarchy.elements.map((e) => e.name)).toEqual(["DE_1", "DE_2"]);
    });

    it("should throw VALIDATION_ERROR on invalid nameRegex", async () => {
      await expect(
        client.hierarchies.get("Region", "Region", { nameRegex: "[unclosed" }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    });

    it("should combine server-side name filter with level filter via AND", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({ Name: "Region", Elements: [] }),
      );
      await client.hierarchies.get("Region", "Region", {
        nameStartsWith: "DE_",
        levelMax: 1,
      });
      const [url] = fetchSpy.mock.calls[0];
      const decoded = decodeURIComponent(url as string);
      expect(decoded).toContain("Level le 1");
      expect(decoded).toContain("startswith(Name, 'DE_')");
      expect(decoded).toContain(" and ");
    });
  });

  // ── getConsolidatedNames() ─────────────────────────────────────────────────

  describe("getConsolidatedNames()", () => {
    it("lets the server filter to Type eq 3, without expanding Parents", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({ value: [{ Name: "Total" }] }),
      );

      const names = await client.hierarchies.getConsolidatedNames(
        "Region",
        "Region",
      );

      expect(names).toEqual(["Total"]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const decoded = decodeURIComponent(fetchSpy.mock.calls[0][0] as string);
      expect(decoded).toContain(
        "Dimensions('Region')/Hierarchies('Region')/Elements",
      );
      expect(decoded).toContain("$select=Name&$filter=Type eq 3");
      expect(decoded).not.toContain("$expand");
    });

    it("should encode special characters and tolerate a missing value array", async () => {
      fetchSpy.mockResolvedValueOnce(mockResponse({}));

      const elements = await client.hierarchies.getConsolidatedNames(
        "My Dim",
        "My Hier",
      );

      expect(elements).toEqual([]);
      const [url] = fetchSpy.mock.calls[0];
      expect(url).toContain("Dimensions('My%20Dim')");
      expect(url).toContain("Hierarchies('My%20Hier')");
    });
  });

  // ── getDescendants() ───────────────────────────────────────────────────────

  describe("getDescendants()", () => {
    // Serves the pool for both the nested-element request and the
    // full-hierarchy fallback; an unknown element answers 404 like TM1.
    const serve = (pool: PoolElement[]) =>
      fetchSpy.mockImplementation((url: string) => {
        const body = answerHierarchy(pool, url);
        if (body === undefined) {
          return Promise.resolve({
            ok: false,
            status: 404,
            statusText: "Not Found",
            headers: new Headers(),
            text: vi
              .fn()
              .mockResolvedValue(
                JSON.stringify({ error: { message: "not found" } }),
              ),
          } as unknown as Response);
        }
        return Promise.resolve(mockResponse(body));
      });

    const sampleHierarchy = {
      Name: "Region",
      Elements: [
        { Name: "Total", Type: "Consolidated", Level: 3, Parents: [] },
        {
          Name: "Europe",
          Type: "Consolidated",
          Level: 2,
          Parents: [{ Name: "Total" }],
        },
        {
          Name: "DACH",
          Type: "Consolidated",
          Level: 1,
          Parents: [{ Name: "Europe" }],
        },
        { Name: "DE", Type: "Numeric", Level: 0, Parents: [{ Name: "DACH" }] },
        { Name: "AT", Type: "Numeric", Level: 0, Parents: [{ Name: "DACH" }] },
        {
          Name: "FR",
          Type: "Numeric",
          Level: 0,
          Parents: [{ Name: "Europe" }],
        },
      ],
    };

    it("should return all descendants of a consolidation", async () => {
      serve(sampleHierarchy.Elements);
      const result = await client.hierarchies.getDescendants(
        "Region",
        "Region",
        "Europe",
      );
      const names = result.descendants.map((d) => d.name).sort();
      expect(names).toEqual(["AT", "DACH", "DE", "FR"]);
    });

    it("should respect depth limit", async () => {
      serve(sampleHierarchy.Elements);
      const result = await client.hierarchies.getDescendants(
        "Region",
        "Region",
        "Europe",
        { depth: 1 },
      );
      expect(result.descendants.map((d) => d.name).sort()).toEqual([
        "DACH",
        "FR",
      ]);
    });

    it("should filter to leaves only when leavesOnly=true", async () => {
      serve(sampleHierarchy.Elements);
      const result = await client.hierarchies.getDescendants(
        "Region",
        "Region",
        "Europe",
        { leavesOnly: true },
      );
      expect(result.descendants.map((d) => d.name).sort()).toEqual([
        "AT",
        "DE",
        "FR",
      ]);
    });

    it("should return empty descendants for leaf element", async () => {
      serve(sampleHierarchy.Elements);
      const result = await client.hierarchies.getDescendants(
        "Region",
        "Region",
        "DE",
      );
      expect(result.descendants).toEqual([]);
    });

    it("should throw NOT_FOUND for unknown element", async () => {
      serve(sampleHierarchy.Elements);
      await expect(
        client.hierarchies.getDescendants("Region", "Region", "Mars"),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });
  });

  describe("subtree requests (T5)", () => {
    // A chain Top > N1 > ... > N24 > Leaf: deeper than one nested request.
    const chain: PoolElement[] = [
      { Name: "Top", Type: "Consolidated", Level: 25, Parents: [] },
      ...Array.from({ length: 24 }, (_, i) => ({
        Name: `N${i + 1}`,
        Type: "Consolidated",
        Level: 24 - i,
        Parents: [{ Name: i === 0 ? "Top" : `N${i}` }],
      })),
      { Name: "Leaf", Type: "Numeric", Level: 0, Parents: [{ Name: "N24" }] },
    ];
    const serveChain = () =>
      fetchSpy.mockImplementation((url: string) =>
        Promise.resolve(mockResponse(answerHierarchy(chain, url))),
      );
    const urls = () =>
      fetchSpy.mock.calls.map(([u]) => decodeURIComponent(String(u)));

    it("asks for the element's subtree, not the whole hierarchy", async () => {
      serveChain();
      const r = await client.hierarchies.getDescendants("D", "D", "N20");
      expect(r.descendants.map((d) => d.name)).toEqual([
        "N21",
        "N22",
        "N23",
        "N24",
        "Leaf",
      ]);
      expect(urls()).toHaveLength(1);
      expect(urls()[0]).toContain("/Elements('N20')?");
      expect(urls()[0]).not.toContain("$expand=Elements");
    });

    it("falls back to the full load when the subtree is deeper than one request reaches", async () => {
      serveChain();
      const r = await client.hierarchies.getDescendants("D", "D", "Top");
      expect(r.descendants).toHaveLength(25);
      expect(r.descendants.at(-1)).toMatchObject({ name: "Leaf", depth: 25 });
      expect(urls()[1]).toContain("$expand=Elements");
    });

    it("walks ancestors upward and falls back past the nesting limit", async () => {
      serveChain();
      const near = await client.hierarchies.getAncestors("D", "D", "N3");
      expect(near.paths).toEqual([["N3", "N2", "N1", "Top"]]);
      expect(urls()).toHaveLength(1);

      fetchSpy.mockClear();
      serveChain();
      const far = await client.hierarchies.getAncestors("D", "D", "Leaf");
      expect(far.paths[0]).toHaveLength(26);
      expect(urls()[1]).toContain("$expand=Elements");
    });
  });

  // ── getAncestors() ─────────────────────────────────────────────────────────

  describe("getAncestors()", () => {
    // Serves the pool for both the nested-element request and the
    // full-hierarchy fallback; an unknown element answers 404 like TM1.
    const serve = (pool: PoolElement[]) =>
      fetchSpy.mockImplementation((url: string) => {
        const body = answerHierarchy(pool, url);
        if (body === undefined) {
          return Promise.resolve({
            ok: false,
            status: 404,
            statusText: "Not Found",
            headers: new Headers(),
            text: vi
              .fn()
              .mockResolvedValue(
                JSON.stringify({ error: { message: "not found" } }),
              ),
          } as unknown as Response);
        }
        return Promise.resolve(mockResponse(body));
      });

    it("should walk single-parent path to root", async () => {
      serve([
        { Name: "Total", Type: "Consolidated", Level: 2, Parents: [] },
        {
          Name: "Europe",
          Type: "Consolidated",
          Level: 1,
          Parents: [{ Name: "Total" }],
        },
        {
          Name: "DE",
          Type: "Numeric",
          Level: 0,
          Parents: [{ Name: "Europe" }],
        },
      ]);
      const result = await client.hierarchies.getAncestors(
        "Region",
        "Region",
        "DE",
      );
      expect(result.ancestors.map((a) => a.name)).toEqual(["Europe", "Total"]);
      expect(result.paths).toEqual([["DE", "Europe", "Total"]]);
    });

    it("should return all distinct paths for multi-parent element", async () => {
      serve([
        { Name: "Total", Type: "Consolidated", Level: 2, Parents: [] },
        {
          Name: "ByGeo",
          Type: "Consolidated",
          Level: 1,
          Parents: [{ Name: "Total" }],
        },
        {
          Name: "ByCurrency",
          Type: "Consolidated",
          Level: 1,
          Parents: [{ Name: "Total" }],
        },
        // DE rolls up under both ByGeo and ByCurrency (alternate consolidations)
        {
          Name: "DE",
          Type: "Numeric",
          Level: 0,
          Parents: [{ Name: "ByGeo" }, { Name: "ByCurrency" }],
        },
      ]);
      const result = await client.hierarchies.getAncestors(
        "Region",
        "Region",
        "DE",
      );
      expect(result.ancestors.map((a) => a.name).sort()).toEqual([
        "ByCurrency",
        "ByGeo",
        "Total",
      ]);
      expect(result.paths).toHaveLength(2);
      expect(result.paths).toContainEqual(["DE", "ByGeo", "Total"]);
      expect(result.paths).toContainEqual(["DE", "ByCurrency", "Total"]);
    });

    it("should return empty ancestors for root element", async () => {
      serve([{ Name: "Total", Type: "Consolidated", Level: 0, Parents: [] }]);
      const result = await client.hierarchies.getAncestors(
        "Region",
        "Region",
        "Total",
      );
      expect(result.ancestors).toEqual([]);
      expect(result.paths).toEqual([["Total"]]);
    });

    it("should throw NOT_FOUND for unknown element", async () => {
      serve([]);
      await expect(
        client.hierarchies.getAncestors("Region", "Region", "Ghost"),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });
  });

  // ── getProcesses() ─────────────────────────────────────────────────────────

  describe("getProcesses()", () => {
    it("should return processes with mapped parameters", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          value: [
            {
              Name: "ImportData",
              Parameters: [
                {
                  Name: "pFilePath",
                  Type: "String",
                  Value: "/data/input.csv",
                  Prompt: "File path",
                },
                { Name: "pYear", Type: "Numeric", Value: 2024 },
              ],
            },
            {
              Name: "ExportReport",
              Parameters: [],
            },
          ],
        }),
      );

      const processes = await client.processes.list();

      expect(processes).toEqual([
        {
          name: "ImportData",
          parameters: [
            {
              name: "pFilePath",
              type: "String",
              defaultValue: "/data/input.csv",
              prompt: "File path",
            },
            { name: "pYear", type: "Numeric", defaultValue: 2024 },
          ],
        },
        {
          name: "ExportReport",
          parameters: [],
        },
      ]);

      const [url] = fetchSpy.mock.calls[0];
      expect(url).toContain("/api/v1/Processes?$select=Name,Parameters");
    });

    it("should map Type 'Numeric' / 'String' from TM1 v11 API", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          value: [
            {
              Name: "TestProc",
              Parameters: [
                { Name: "numParam", Type: "Numeric", Value: 42 },
                { Name: "strParam", Type: "String", Value: "hello" },
              ],
            },
          ],
        }),
      );

      const processes = await client.processes.list();
      expect(processes[0].parameters[0].type).toBe("Numeric");
      expect(processes[0].parameters[1].type).toBe("String");
    });

    it("should return empty array when no processes exist", async () => {
      fetchSpy.mockResolvedValueOnce(mockResponse({ value: [] }));

      const processes = await client.processes.list();
      expect(processes).toEqual([]);
    });
  });

  // ── getChores() ────────────────────────────────────────────────────────────

  describe("getChores()", () => {
    it("should return chores with tasks mapped to processes", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          value: [
            {
              Name: "NightlyImport",
              Active: true,
              StartTime: "2024-01-01T02:00:00",
              DSTSensitive: false,
              Frequency: "P1D",
              Tasks: [
                {
                  Process: { Name: "ImportData" },
                  Parameters: [
                    { Name: "pFilePath", Value: "/data/nightly.csv" },
                    { Name: "pYear", Value: 2024 },
                  ],
                },
                {
                  Process: { Name: "RunCalc" },
                  Parameters: [],
                },
              ],
            },
          ],
        }),
      );

      const chores = await client.chores.list();

      expect(chores).toEqual([
        {
          name: "NightlyImport",
          active: true,
          startTime: "2024-01-01T02:00:00",
          frequency: "P1D",
          processes: [
            {
              name: "ImportData",
              parameters: { pFilePath: "/data/nightly.csv", pYear: 2024 },
            },
            { name: "RunCalc", parameters: {} },
          ],
        },
      ]);

      const [url] = fetchSpy.mock.calls[0];
      expect(url).toContain("/api/v1/Chores?$expand=Tasks");
    });

    it("should return empty array when no chores exist", async () => {
      fetchSpy.mockResolvedValueOnce(mockResponse({ value: [] }));

      const chores = await client.chores.list();
      expect(chores).toEqual([]);
    });

    it("should handle chore with no tasks", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          value: [
            {
              Name: "EmptyChore",
              Active: false,
              StartTime: "2024-06-01T00:00:00",
              DSTSensitive: true,
              Frequency: "P7D",
              Tasks: [],
            },
          ],
        }),
      );

      const chores = await client.chores.list();
      expect(chores[0].processes).toEqual([]);
      expect(chores[0].active).toBe(false);
    });
  });
});
