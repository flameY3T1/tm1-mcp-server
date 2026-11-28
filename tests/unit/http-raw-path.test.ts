import { describe, it, expect, vi, beforeEach } from "vitest";
import { stubContractCheckedFetch } from "../helpers/contract-fetch.js";
import type pino from "pino";
import { TM1HttpClient } from "../../src/tm1-client/http.js";
import { SessionManager } from "../../src/session-manager.js";
import { TM1Error } from "../../src/types.js";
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

// The raw and binary paths share exchange() with request(); these pin what
// they must keep doing differently: bytes and content type go out untouched.
describe("raw and binary requests", () => {
  let client: TM1HttpClient;

  beforeEach(() => {
    const cfg = { ...baseTestConfig, baseUrl: "https://tm1server:8010" };
    const sm = new SessionManager(cfg, mockLogger);
    vi.spyOn(sm, "ensureSession").mockResolvedValue("cookie");
    client = new TM1HttpClient(cfg, sm, mockLogger);
  });

  it("uploads the bytes as given, with the caller's content type", async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 204 }));
    stubContractCheckedFetch(fetchSpy);
    const bytes = new Uint8Array([0, 255, 10]);
    await client.requestBinary("PUT", "/api/v1/x", bytes, "text/csv");
    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(init.body).toBe(bytes);
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe(
      "text/csv",
    );
  });

  it("returns a text body as it came", async () => {
    stubContractCheckedFetch(
      vi.fn().mockResolvedValue(new Response("a;b\r\n1;2", { status: 200 })),
    );
    await expect(client.requestRaw("GET", "/api/v1/x")).resolves.toBe(
      "a;b\r\n1;2",
    );
  });

  it("reports TM1's message, not the whole JSON error body", async () => {
    stubContractCheckedFetch(
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify({ error: { code: "", message: "File not found" } }),
            { status: 404 },
          ),
        ),
    );
    const err = await client.requestRaw("GET", "/api/v1/x").catch((e) => e);
    expect(err).toBeInstanceOf(TM1Error);
    expect((err as TM1Error).message).toBe("File not found");
  });
});
