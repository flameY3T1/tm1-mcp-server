import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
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

// v12's answer to a burst, as measured on 2026-11-28: no Retry-After, no body.
const throttled = () => new Response(null, { status: 429 });
const ok = () =>
  new Response(JSON.stringify({ value: "12.5.0" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

describe("HTTP 429 from TM1", () => {
  let client: TM1HttpClient;

  beforeEach(() => {
    vi.useFakeTimers();
    const cfg = {
      ...baseTestConfig,
      baseUrl: "https://tm1server:8010",
      requestTimeoutMs: 60000,
    };
    const sm = new SessionManager(cfg, mockLogger);
    vi.spyOn(sm, "ensureSession").mockResolvedValue("cookie");
    client = new TM1HttpClient(cfg, sm, mockLogger);
  });
  afterEach(() => vi.useRealTimers());

  it("waits and sends the request again", async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(throttled())
      .mockResolvedValueOnce(throttled())
      .mockResolvedValueOnce(ok());
    stubContractCheckedFetch(fetchSpy);
    const p = client.request("GET", "/api/v1/Configuration/ProductVersion");
    await vi.runAllTimersAsync();
    await expect(p).resolves.toEqual({ value: "12.5.0" });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  // A 429-answered write is not applied (300 parallel POSTs: exactly the 201s
  // existed afterwards), so writes are retried too.
  it("retries a write as well", async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(throttled())
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    stubContractCheckedFetch(fetchSpy);
    const p = client.request("PATCH", "/api/v1/Processes('x')", {
      PrologProcedure: "",
    });
    await vi.runAllTimersAsync();
    await p;
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("gives up after five retries with a hint that says what happened", async () => {
    const fetchSpy = vi.fn().mockImplementation(async () => throttled());
    stubContractCheckedFetch(fetchSpy);
    const p = client
      .request("GET", "/api/v1/Configuration/ProductVersion")
      .catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    const err = await p;
    expect(fetchSpy).toHaveBeenCalledTimes(6);
    expect(err).toBeInstanceOf(TM1Error);
    expect((err as TM1Error).httpStatus).toBe(429);
    expect((err as TM1Error).hint).toContain("not applied");
  });
});
