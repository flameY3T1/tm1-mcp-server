import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { stubContractCheckedFetch } from "../helpers/contract-fetch.js";
import type pino from "pino";
import type { FnSpy } from "../helpers/spy-types.js";
import { TM1Client } from "../../src/tm1-client.js";
import { SessionManager } from "../../src/session-manager.js";
import type { TM1Config } from "../../src/config.js";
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

function mockResponse(body: unknown, status = 200): Response {
  const bodyText = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    headers: new Headers(),
    text: vi.fn().mockResolvedValue(bodyText),
    json: vi.fn().mockResolvedValue(body),
  } as unknown as Response;
}

function mock204Response(): Response {
  return {
    ok: true,
    status: 204,
    statusText: "No Content",
    headers: new Headers(),
    text: vi.fn().mockResolvedValue(""),
    json: vi.fn().mockRejectedValue(new Error("No content")),
  } as unknown as Response;
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("TM1Client – Process Execution Methods", () => {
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

  // ── executeProcess() ─────────────────────────────────────────────────────

  describe("executeProcess()", () => {
    it("should POST tm1.ExecuteWithReturn and report success on CompletedSuccessfully", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          ProcessExecuteStatusCode: "CompletedSuccessfully",
          ErrorLogFile: null,
        }),
      );

      const result = await client.processes.execute("ImportData");

      expect(result).toEqual({
        success: true,
        outcome: "succeeded",
        processErrorStatus: "CompletedSuccessfully",
        errorLogFile: undefined,
      });

      const [url, opts] = fetchSpy.mock.calls[0];
      expect(url).toContain(
        "/api/v1/Processes('ImportData')/tm1.ExecuteWithReturn",
      );
      expect(opts.method).toBe("POST");
    });

    // ErrorLogFile is a NavigationProperty on ProcessExecuteResult, so TM1 omits
    // it entirely unless it is expanded — measured on 11.8.02900.8 and 12.5.9,
    // where the unexpanded response carries ProcessExecuteStatusCode and nothing
    // else. Without this the errorLogFile field is dead on every result, so the
    // expand is asserted, not merely present.
    it("expands ErrorLogFile — without it the filename is never serialized", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          ProcessExecuteStatusCode: "Aborted",
          ErrorLogFile: {
            Filename: "TM1ProcessError_20260819171009_79128800_ImportData.log",
          },
        }),
      );

      const result = await client.processes.execute("ImportData");

      expect(result.errorLogFile).toBe(
        "TM1ProcessError_20260819171009_79128800_ImportData.log",
      );
      const [url] = fetchSpy.mock.calls[0];
      expect(url).toContain("$expand=ErrorLogFile");
    });

    it("reports HasMinorErrors as committed-with-errors, with status + error log (HTTP 200)", async () => {
      // ExecuteWithReturn answers HTTP 200 even for partial failures — the
      // real outcome is only visible in ProcessExecuteStatusCode. The old
      // tm1.Execute path reported these runs as success. `success: false`
      // stays (fail-closed), but the outcome records that the run's writes
      // were committed, so a caller does not re-run it blindly.
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          ProcessExecuteStatusCode: "HasMinorErrors",
          ErrorLogFile: { Filename: "TM1ProcessError_20260718_ImportData.log" },
        }),
      );

      const result = await client.processes.execute("ImportData");

      expect(result.success).toBe(false);
      expect(result.outcome).toBe("completed_with_errors");
      expect(result.processErrorStatus).toBe("HasMinorErrors");
      expect(result.errorLogFile).toBe(
        "TM1ProcessError_20260718_ImportData.log",
      );
    });

    it("reports failure on an aborted run (HTTP 200 + Aborted status)", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          ProcessExecuteStatusCode: "Aborted",
          ErrorLogFile: { Filename: "TM1ProcessError_20260718_Broken.log" },
        }),
      );

      const result = await client.processes.execute("Broken");

      expect(result.success).toBe(false);
      expect(result.outcome).toBe("rolled_back");
      expect(result.processErrorStatus).toBe("Aborted");
      expect(result.errorLogFile).toBe("TM1ProcessError_20260718_Broken.log");
    });

    it("reports a 200 empty body as indeterminate, not as success (T-4)", async () => {
      // A body with no ProcessExecuteStatusCode used to default to
      // "CompletedSuccessfully" — an unverified run reported as a clean one.
      // A live server always sends the field (tests/live/process.live.test.ts),
      // so reaching this branch means we genuinely do not know the outcome.
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers(),
        text: vi.fn().mockResolvedValue(""),
      });

      const result = await client.processes.execute("RunCalc");

      expect(result.success).toBe(false);
      expect(result.outcome).toBe("indeterminate");
    });

    it("should send parameters in the request body", async () => {
      fetchSpy.mockResolvedValueOnce(mock204Response());

      await client.processes.execute("ImportData", {
        pFilePath: "/data/input.csv",
        pYear: 2024,
      });

      const [, opts] = fetchSpy.mock.calls[0];
      const body = JSON.parse(opts.body);
      expect(body.Parameters).toEqual([
        { Name: "pFilePath", Value: "/data/input.csv" },
        { Name: "pYear", Value: 2024 },
      ]);
    });

    it("should send empty body when no parameters provided", async () => {
      fetchSpy.mockResolvedValueOnce(mock204Response());

      await client.processes.execute("SimpleProcess");

      const [, opts] = fetchSpy.mock.calls[0];
      const body = JSON.parse(opts.body);
      expect(body.Parameters).toBeUndefined();
    });

    it("should send empty body when params is an empty object", async () => {
      fetchSpy.mockResolvedValueOnce(mock204Response());

      await client.processes.execute("SimpleProcess", {});

      const [, opts] = fetchSpy.mock.calls[0];
      const body = JSON.parse(opts.body);
      expect(body.Parameters).toBeUndefined();
    });

    it("should return failure when TM1 returns an error", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse(
          {
            error: {
              message: "Process aborted with error in Prolog",
            },
          },
          400,
        ),
      );

      const result = await client.processes.execute("BrokenProcess");

      expect(result.success).toBe(false);
      expect(result.processErrorStatus).toContain(
        "Process aborted with error in Prolog",
      );
    });

    it("should return failure when process is not found (404)", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse(
          { error: { message: "Process 'NonExistent' not found" } },
          404,
        ),
      );

      const result = await client.processes.execute("NonExistent");

      expect(result.success).toBe(false);
      expect(result.processErrorStatus).toContain("not found");
    });

    it("propagates a systemic transport failure instead of reporting success:false (M1)", async () => {
      // A network drop maps to CONNECTION_FAILED. Unlike a TI runtime error, this
      // must throw: the process may still be running server-side, so a
      // {success:false} would invite the agent to re-run it (duplicate execution).
      fetchSpy.mockRejectedValueOnce(new Error("ECONNREFUSED 10.0.0.1:8010"));

      await expect(
        client.processes.execute("LongRunningLoad"),
      ).rejects.toThrow();
    });

    it("should encode special characters in process name", async () => {
      fetchSpy.mockResolvedValueOnce(mock204Response());

      await client.processes.execute("My Process");

      const [url] = fetchSpy.mock.calls[0];
      expect(url).toContain("Processes('My%20Process')");
    });
  });

  // ── getProcessParameters() ───────────────────────────────────────────────

  describe("exists()", () => {
    it("returns true on 200 and probes with $select=Name (not a full list)", async () => {
      fetchSpy.mockResolvedValueOnce(mockResponse({ Name: "ImportData" }));
      expect(await client.processes.exists("ImportData")).toBe(true);
      const [url] = fetchSpy.mock.calls[0];
      expect(url).toContain("/api/v1/Processes('ImportData')?$select=Name");
    });

    it("returns false when the process is not found (404)", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({ error: { message: "not found" } }, 404),
      );
      expect(await client.processes.exists("Nope")).toBe(false);
    });

    it("rethrows a non-NOT_FOUND error instead of reporting absent", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({ error: { message: "forbidden" } }, 403),
      );
      await expect(client.processes.exists("Secret")).rejects.toThrow();
    });
  });

  describe("getProcessParameters()", () => {
    it("should return parameters with correct type mapping", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          value: [
            {
              Name: "pFilePath",
              Type: "String",
              Value: "/data/input.csv",
              Prompt: "Enter file path",
            },
            { Name: "pYear", Type: "Numeric", Value: 2024 },
          ],
        }),
      );

      const params = await client.processes.getParameters("ImportData");

      expect(params).toEqual([
        {
          name: "pFilePath",
          type: "String",
          defaultValue: "/data/input.csv",
          prompt: "Enter file path",
        },
        { name: "pYear", type: "Numeric", defaultValue: 2024 },
      ]);

      const [url] = fetchSpy.mock.calls[0];
      expect(url).toContain("/api/v1/Processes('ImportData')/Parameters");
    });

    it("should return empty array when process has no parameters", async () => {
      fetchSpy.mockResolvedValueOnce(mockResponse({ value: [] }));

      const params = await client.processes.getParameters("NoParamProcess");
      expect(params).toEqual([]);
    });

    it("should map Type 'Numeric' / 'String' from TM1 v11 API", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          value: [
            { Name: "numParam", Type: "Numeric", Value: 0 },
            { Name: "strParam", Type: "String", Value: "" },
          ],
        }),
      );

      const params = await client.processes.getParameters("TestProc");
      expect(params[0].type).toBe("Numeric");
      expect(params[1].type).toBe("String");
    });

    it("should omit prompt when not present in API response", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          value: [{ Name: "pParam", Type: "String", Value: "default" }],
        }),
      );

      const params = await client.processes.getParameters("TestProc");
      expect(params[0]).not.toHaveProperty("prompt");
    });

    it("should encode special characters in process name", async () => {
      fetchSpy.mockResolvedValueOnce(mockResponse({ value: [] }));

      await client.processes.getParameters("My Process");

      const [url] = fetchSpy.mock.calls[0];
      expect(url).toContain("Processes('My%20Process')");
    });
  });

  // ── saveData() ────────────────────────────────────────────────────────────

  describe("saveData()", () => {
    it("should run SaveDataAll as unbound process when no cube is given", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({ ProcessExecuteStatusCode: "CompletedSuccessfully" }),
      );

      const result = await client.processes.saveData();

      expect(result).toEqual({
        success: true,
        outcome: "succeeded",
        processErrorStatus: "CompletedSuccessfully",
        errorLogFile: undefined,
      });

      const [url, opts] = fetchSpy.mock.calls[0];
      expect(url).toContain("/api/v1/ExecuteProcessWithReturn");
      // Same navigation-property rule as execute(): no expand, no filename.
      expect(url).toContain("$expand=ErrorLogFile");
      expect(opts.method).toBe("POST");
      const body = JSON.parse(opts.body);
      expect(body.Process.PrologProcedure).toBe("SaveDataAll;");
      expect(body.Process.DataSource).toEqual({ Type: "None" });
    });

    it("should run CubeSaveData for a single cube and escape quotes", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({ ProcessExecuteStatusCode: "CompletedSuccessfully" }),
      );

      await client.processes.saveData("Bob's Cube");

      const [, opts] = fetchSpy.mock.calls[0];
      const body = JSON.parse(opts.body);
      expect(body.Process.PrologProcedure).toBe("CubeSaveData('Bob''s Cube');");
    });

    it("should report failure status and error log file", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          ProcessExecuteStatusCode: "CompletedWithMessages",
          ErrorLogFile: { Filename: "TM1ProcessError_x.log" },
        }),
      );

      const result = await client.processes.saveData();

      expect(result.success).toBe(false);
      expect(result.processErrorStatus).toBe("CompletedWithMessages");
      expect(result.errorLogFile).toBe("TM1ProcessError_x.log");
    });
  });

  // Regression: TM1 v11 ignores the parameter `Type` field and classifies a
  // parameter from the JSON type of `Value`. Encoding must coerce `Value` to
  // the declared `type` (and emit the correct OData enum: String=1, Numeric=2),
  // otherwise a Numeric param whose default arrives as a string is stored as
  // String. Verified against a live PATCH+read roundtrip.
  describe("update() – parameter encoding", () => {
    it("encodes Numeric as Type 2 and coerces a string default to a number", async () => {
      fetchSpy.mockResolvedValueOnce(mock204Response());

      await client.processes.update("Proc", {
        parameters: [{ name: "pNum", type: "Numeric", defaultValue: "0" }],
      });

      const [url, opts] = fetchSpy.mock.calls[0];
      expect(url).toContain("/api/v1/Processes('Proc')");
      expect(opts.method).toBe("PATCH");
      const body = JSON.parse(opts.body);
      expect(body.Parameters[0]).toEqual({ Name: "pNum", Type: 2, Value: 0 });
      expect(typeof body.Parameters[0].Value).toBe("number");
    });

    it("encodes String as Type 1 and coerces a number default to a string", async () => {
      fetchSpy.mockResolvedValueOnce(mock204Response());

      await client.processes.update("Proc", {
        parameters: [{ name: "pStr", type: "String", defaultValue: 0 }],
      });

      const [, opts] = fetchSpy.mock.calls[0];
      const body = JSON.parse(opts.body);
      expect(body.Parameters[0]).toEqual({ Name: "pStr", Type: 1, Value: "0" });
      expect(typeof body.Parameters[0].Value).toBe("string");
    });

    it("falls back to 0 for a Numeric default that is not a finite number", async () => {
      fetchSpy.mockResolvedValueOnce(mock204Response());

      await client.processes.update("Proc", {
        parameters: [{ name: "pNum", type: "Numeric", defaultValue: "abc" }],
      });

      const [, opts] = fetchSpy.mock.calls[0];
      const body = JSON.parse(opts.body);
      expect(body.Parameters[0].Value).toBe(0);
    });

    it("includes Prompt only when present", async () => {
      fetchSpy.mockResolvedValueOnce(mock204Response());

      await client.processes.update("Proc", {
        parameters: [
          { name: "pNum", type: "Numeric", defaultValue: 1, prompt: "Year" },
          { name: "pStr", type: "String", defaultValue: "" },
        ],
      });

      const [, opts] = fetchSpy.mock.calls[0];
      const body = JSON.parse(opts.body);
      expect(body.Parameters[0].Prompt).toBe("Year");
      expect(body.Parameters[1]).not.toHaveProperty("Prompt");
    });
  });

  describe("update() – reserved variable names", () => {
    it("names NVALUE/SVALUE/VALUE_IS_STRING instead of sending them", async () => {
      await expect(
        client.processes.update("Proc", {
          variables: [
            { name: "v1", type: "String", position: 1 },
            { name: "NVALUE", type: "Numeric", position: 0 },
            { name: "VALUE_IS_STRING", type: "Numeric", position: 0 },
          ],
        }),
      ).rejects.toThrow(/NVALUE, VALUE_IS_STRING are reserved/);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("lets other casings through, as TM1 does", async () => {
      fetchSpy.mockResolvedValueOnce(mock204Response());
      await client.processes.update("Proc", {
        variables: [{ name: "nvalue", type: "Numeric", position: 1 }],
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe("Code ($value blob transport)", () => {
    it("getCodeBlob GETs Code/$value and returns raw text", async () => {
      const blob = "#region Prolog\r\nsX=1;\r\n#endregion";
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: new Headers({ "content-type": "text/plain" }),
        text: vi.fn().mockResolvedValue(blob),
        json: vi.fn().mockRejectedValue(new Error("not json")),
      });

      const result = await client.processes.getCodeBlob("My.Proc");

      expect(result).toBe(blob);
      const calledUrl = fetchSpy.mock.calls[0][0] as string;
      expect(calledUrl).toContain("/Processes('My.Proc')/Code/$value");
    });

    it("update with a blob PATCHes { Code } to the process entity", async () => {
      fetchSpy.mockResolvedValueOnce(mock204Response());
      const blob = "#region Prolog\r\nsX=1;\r\n#endregion";

      await client.processes.update("My.Proc", { code: blob });

      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toContain("/Processes('My.Proc')");
      expect((init.method as string).toUpperCase()).toBe("PATCH");
      expect(JSON.parse(init.body as string)).toEqual({ Code: blob });
    });

    it("update writes every part in ONE PATCH, which TM1 applies whole", async () => {
      fetchSpy.mockResolvedValueOnce(mock204Response());

      await client.processes.update("My.Proc", {
        code: { prolog: "x=1;" },
        parameters: [],
        variables: [{ name: "vA", type: "String", position: 2 }],
        variablesUIData: ["u1", "u2"],
        dataSource: { type: "None" },
        uiData: "ui",
        hasSecurityAccess: true,
      });

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect((init.method as string).toUpperCase()).toBe("PATCH");
      expect(Object.keys(JSON.parse(init.body as string)).sort()).toEqual([
        "DataSource",
        "HasSecurityAccess",
        "Parameters",
        "PrologProcedure",
        "UIData",
        "Variables",
        "VariablesUIData",
      ]);
    });
  });

  describe("TM1Client – getAllCode security access", () => {
    it("fetches only the requested tabs and leaves the others empty", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({ value: [{ Name: "proc.a", DataProcedure: "d" }] }),
      );

      const rows = await client.processes.getAllCode(false, undefined, [
        "data",
      ]);

      const url = decodeURIComponent(String(fetchSpy.mock.calls[0][0]));
      expect(url).toContain("$select=Name,DataProcedure,HasSecurityAccess");
      expect(rows[0]).toMatchObject({ data: "d", prolog: "", epilog: "" });
    });

    it("selects HasSecurityAccess and maps it onto each row", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          value: [
            {
              Name: "proc.elevated",
              PrologProcedure: "p",
              MetadataProcedure: "m",
              DataProcedure: "d",
              EpilogProcedure: "e",
              HasSecurityAccess: true,
            },
            {
              Name: "proc.normal",
              PrologProcedure: "",
              MetadataProcedure: "",
              DataProcedure: "",
              EpilogProcedure: "",
              HasSecurityAccess: false,
            },
          ],
        }),
      );

      const rows = await client.processes.getAllCode(false);

      const url = String(fetchSpy.mock.calls[0][0]);
      expect(url).toContain("HasSecurityAccess");
      expect(rows[0]).toMatchObject({
        name: "proc.elevated",
        hasSecurityAccess: true,
      });
      expect(rows[1]).toMatchObject({
        name: "proc.normal",
        hasSecurityAccess: false,
      });
    });

    it("defaults missing HasSecurityAccess to false", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          value: [
            {
              Name: "proc.legacy",
              PrologProcedure: "",
              MetadataProcedure: "",
              DataProcedure: "",
              EpilogProcedure: "",
            },
          ],
        }),
      );
      const rows = await client.processes.getAllCode(false);
      expect(rows[0].hasSecurityAccess).toBe(false);
    });

    it("pushes $top/$orderby/$count server-side and returns items+total when top is set", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          "@odata.count": 7,
          value: [
            {
              Name: "proc.a",
              PrologProcedure: "p",
              MetadataProcedure: "",
              DataProcedure: "",
              EpilogProcedure: "",
            },
          ],
        }),
      );

      const result = await client.processes.getAllCode(false, 1);

      const url = String(fetchSpy.mock.calls[0][0]);
      expect(url).toContain("$top=1");
      expect(url).toContain("$orderby=Name");
      expect(url).toContain("$count=true");
      expect(url).toContain("startswith(Name");
      expect(result.items).toHaveLength(1);
      expect(result.total).toBe(7);
    });

    it("returns undefined total when @odata.count is absent (caller decides honesty)", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          value: [
            {
              Name: "proc.a",
              PrologProcedure: "",
              MetadataProcedure: "",
              DataProcedure: "",
              EpilogProcedure: "",
            },
          ],
        }),
      );
      const result = await client.processes.getAllCode(false, 5);
      expect(result.total).toBeUndefined();
    });
  });
});
