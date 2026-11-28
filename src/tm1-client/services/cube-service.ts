// Cube domain service. Owns the OData calls under /api/v1/Cubes(...) — listing,
// creating, deleting, rules, clear, unload. Held as `TM1Client.cubes` and
// reachable from there so call sites read like `client.cubes.list()` rather
// than `client.getCubes()`. The flat `getCubes/...` methods on TM1Client remain
// as deprecated wrappers during the migration period (Phase 1 of the
// god-class split — see docs/ARCHITECTURE.md).
import { TM1Error, TM1ErrorCode } from "../../types.js";
import type { Cube, CubeRules, RuleSyntaxError } from "../../types.js";
import type { RequestOptions, TM1HttpClient } from "../http.js";
import {
  filterClause,
  nameFilterPredicates,
  pageClauses,
  readCount,
  type NameFilterOpts,
  type Paged,
  type PageOpts,
  odataKey,
} from "./odata-page.js";
import { classifyExecution } from "./process-status.js";

export interface AllRulesOpts {
  /** Include control cubes (`}`-prefixed). Default false. */
  includeControl?: boolean;
  /** Also expand each cube's ordered dimension names into `CubeRules.dimensions`. */
  withDimensions?: boolean;
}

export interface CubeListOpts extends NameFilterOpts {
  includeRules?: boolean;
  /** Set to slice server-side. Only legal when every active filter is in NameFilterOpts. */
  page?: PageOpts;
}

export class CubeService {
  constructor(private readonly http: TM1HttpClient) {}

  /**
   * List all cubes with their dimension names.
   * GET /api/v1/Cubes?$expand=Dimensions($select=Name)
   *
   * opts.includeRules adds Rules text to the OData $select so we can derive
   * hasRules per cube in a single round-trip (no N+1).
   */
  async list(opts?: { includeRules?: boolean }): Promise<Cube[]>;
  /**
   * Paged variant: with `page` set the slice happens server-side
   * (`$orderby=Name&$top&$skip&$count=true`) and the return carries the
   * post-`$filter` total so the caller can build an honest `Page<T>`.
   * `total` is undefined if the server omitted `@odata.count` — fall back to
   * an unpaged fetch then.
   */
  async list(opts: CubeListOpts & { page: PageOpts }): Promise<Paged<Cube>>;
  async list(opts: CubeListOpts = {}): Promise<Cube[] | Paged<Cube>> {
    // Without a top-level $select TM1 returns every cube property — including
    // the full Rules text — even on the light path. Pin $select=Name so
    // list_cubes (and the other name/dimension-only callers) don't drag every
    // cube's Rules blob over the wire. Only the includeRules path opts Rules in.
    const select = opts.includeRules ? "Name,Rules" : "Name";
    // Filters are only emitted on the paged path. Unpaged callers still get the
    // whole collection and filter in-process, so their behaviour is unchanged.
    const filter =
      opts.page === undefined ? "" : filterClause(nameFilterPredicates(opts));
    const path =
      `/api/v1/Cubes?$select=${select}&$expand=Dimensions($select=Name)` +
      `${filter}${pageClauses(opts.page)}`;
    const response = await this.http.request<{
      "@odata.count"?: number;
      value: Array<{
        Name: string;
        Rules?: string;
        Dimensions: Array<{ Name: string }>;
      }>;
    }>("GET", path);
    const items = response.value.map((c) => {
      const cube: Cube = {
        name: c.Name,
        dimensions: c.Dimensions.map((d) => d.Name),
      };
      if (opts.includeRules) {
        cube.hasRules = !!(c.Rules && c.Rules.trim().length > 0);
      }
      return cube;
    });
    return opts.page === undefined
      ? items
      : { items, total: readCount(response) };
  }

  /**
   * Return ordered dimension-name list of a cube.
   * GET /api/v1/Cubes('{name}')?$expand=Dimensions($select=Name)
   */
  async getDimensionNames(cubeName: string): Promise<string[]> {
    const path = `/api/v1/Cubes('${odataKey(cubeName)}')?$expand=Dimensions($select=Name)`;
    const response = await this.http.request<{
      Name: string;
      Dimensions: Array<{ Name: string }>;
    }>("GET", path);
    return response.Dimensions.map((d) => d.Name);
  }

  /**
   * Cheap existence probe: a single GET with $select=Name (404 → false)
   * instead of list(), which pulls every cube plus its dimensions just to
   * check one name. Rethrows anything that isn't NOT_FOUND — in particular a
   * denial, which is "you may not look", not "it is not there".
   *
   * Structural on purpose. The alternative — reading existence out of the
   * error sentence of a failed query — is wrong on any server whose version
   * or locale words that sentence differently, and TM1 does both.
   * GET /api/v1/Cubes('{name}')?$select=Name
   */
  async exists(cubeName: string): Promise<boolean> {
    try {
      await this.http.request<{ Name: string }>(
        "GET",
        `/api/v1/Cubes('${odataKey(cubeName)}')?$select=Name`,
      );
      return true;
    } catch (e) {
      if (e instanceof TM1Error && e.code === TM1ErrorCode.NOT_FOUND)
        return false;
      throw e;
    }
  }

  /**
   * Create a new cube with the given dimensions (in order).
   * POST /api/v1/Cubes
   */
  async create(name: string, dimensionNames: string[]): Promise<void> {
    await this.http.request<void>("POST", "/api/v1/Cubes", {
      Name: name,
      Dimensions: dimensionNames.map((d) => ({
        "@odata.id": `Dimensions('${odataKey(d)}')`,
      })),
    });
  }

  /**
   * Delete a cube.
   * DELETE /api/v1/Cubes('{name}')
   */
  async delete(name: string): Promise<void> {
    await this.http.request<void>(
      "DELETE",
      `/api/v1/Cubes('${odataKey(name)}')`,
    );
  }

  /**
   * Get the rules text for a cube.
   * GET /api/v1/Cubes('{name}')/Rules
   */
  async getRules(cubeName: string): Promise<CubeRules> {
    const path = `/api/v1/Cubes('${odataKey(cubeName)}')/Rules`;
    // TM1 returns 404/204 both for "cube missing" and "cube has no rules";
    // an empty 200 body (response undefined) also means "no rules". For any
    // of those, probe `/Cubes('X')?$select=Name` to disambiguate so callers
    // get a clear NOT_FOUND for typos instead of a silently-empty rulesText.
    const empty = async (): Promise<CubeRules> => {
      try {
        await this.http.request<{ Name: string }>(
          "GET",
          `/api/v1/Cubes('${odataKey(cubeName)}')?$select=Name`,
        );
      } catch (probeErr) {
        if (probeErr instanceof TM1Error && probeErr.httpStatus === 404) {
          throw new TM1Error({
            code: TM1ErrorCode.NOT_FOUND,
            message: `Cube '${cubeName}' does not exist.`,
            httpStatus: 404,
            endpoint: `/api/v1/Cubes('${cubeName}')`,
          });
        }
        throw probeErr;
      }
      return { cubeName, rulesText: "", skipCheck: false };
    };

    try {
      // TM1 11.8 returns rules text in the "value" field (not "Text")
      const response = await this.http.request<
        | {
            value?: string;
            Text?: string;
          }
        | undefined
        | null
      >("GET", path);
      const rulesText = response?.value ?? response?.Text ?? "";
      if (rulesText === "") return empty();
      return {
        cubeName,
        rulesText,
        skipCheck: rulesText.toUpperCase().includes("SKIPCHECK"),
      };
    } catch (err) {
      if (err instanceof TM1Error && err.httpStatus === 404) {
        return empty();
      }
      throw err;
    }
  }

  /**
   * Bulk-fetch rules for every cube in a single round trip.
   * GET /api/v1/Cubes?$select=Name,Rules
   * Control cubes (Name starts with `}`) excluded unless includeControl=true.
   *
   * With `top` set the cap is pushed server-side ($top + $orderby=Name for
   * stable ordering + $count=true) and the return carries the server-side
   * total matching the filter so callers can report truncation honestly.
   *
   * `withDimensions` adds `$expand=Dimensions($select=Name)` to the same
   * request. A caller that needs a cube's dimension order per rule — the
   * feeder audit does — would otherwise issue one getDimensionNames() per
   * rule-bearing cube. Opt-in, because the callers that only read rules text
   * should not pay for the expansion.
   */
  async getAllRules(includeControl?: boolean): Promise<CubeRules[]>;
  async getAllRules(
    includeControl: boolean,
    top: number,
  ): Promise<{
    items: CubeRules[];
    /** Server-side total ($count=true); undefined when the server omitted @odata.count. */
    total: number | undefined;
  }>;
  async getAllRules(opts: AllRulesOpts): Promise<CubeRules[]>;
  async getAllRules(
    arg: boolean | AllRulesOpts = false,
    top?: number,
  ): Promise<CubeRules[] | { items: CubeRules[]; total: number | undefined }> {
    const opts: AllRulesOpts =
      typeof arg === "object" ? arg : { includeControl: arg };
    const filter = opts.includeControl
      ? ""
      : "&$filter=not startswith(Name,'}')";
    const expand = opts.withDimensions
      ? "&$expand=Dimensions($select=Name)"
      : "";
    const cap =
      top !== undefined ? `&$orderby=Name&$top=${top}&$count=true` : "";
    const path = `/api/v1/Cubes?$select=Name,Rules${expand}${filter}${cap}`;
    const response = await this.http.request<{
      "@odata.count"?: number;
      value: Array<{
        Name: string;
        Rules?: string | null;
        Dimensions?: Array<{ Name: string }>;
      }>;
    }>("GET", path);
    const items = response.value.map((c) => {
      const rulesText = c.Rules ?? "";
      return {
        cubeName: c.Name,
        rulesText,
        skipCheck: rulesText.toUpperCase().includes("SKIPCHECK"),
        ...(c.Dimensions
          ? { dimensions: c.Dimensions.map((d) => d.Name) }
          : {}),
      };
    });
    if (top !== undefined) {
      return { items, total: response["@odata.count"] };
    }
    return items;
  }

  /**
   * Create or replace the rules for a cube.
   * TM1 11.8 sets rules by PATCHing the Cube entity ({Rules: "...text..."}).
   * PATCH/POST on /Cubes('{name}')/Rules returns 400 "not supported".
   *
   * There is no skipcheck switch to pass: SKIPCHECK is a line inside the rules
   * text, so it travels in `rulesText` like every other statement.
   */
  async updateRules(cubeName: string, rulesText: string): Promise<void> {
    const cubePath = `/api/v1/Cubes('${odataKey(cubeName)}')`;
    await this.http.request<void>("PATCH", cubePath, { Rules: rulesText });
  }

  /**
   * Validate cube rule syntax without applying. Empty array = valid.
   * POST /api/v1/Cubes('{name}')/tm1.CheckRules with { Rules: "..." }
   */
  async checkRule(
    cubeName: string,
    ruleText: string,
  ): Promise<RuleSyntaxError[]> {
    const path = `/api/v1/Cubes('${odataKey(cubeName)}')/tm1.CheckRules`;
    const response = await this.http.request<{
      value?: Array<{ Message: string; LineNumber?: number }>;
    }>("POST", path, { Rules: ruleText });
    return (response.value ?? []).map((e) => ({
      message: e.Message,
      ...(e.LineNumber !== undefined ? { lineNumber: e.LineNumber } : {}),
    }));
  }

  /**
   * Clear every cell in a cube.
   *
   * The clear runs an ephemeral TI with CubeClearData(). tm1.Clear is not an
   * alternative on either build: 11.8 and 12.5 both answer "'tm1.Clear'
   * resource can not be resolved on type 'Cube'" for a cube that exists, and
   * neither declares a clear action anywhere in $metadata — Cube carries only
   * Lock and Unlock. CubeClearData() is the only route measured to work, and
   * it takes a cube name and nothing else, so there is no region to scope.
   */
  async clear(
    cubeName: string,
    opts?: Pick<RequestOptions, "timeoutMs">,
  ): Promise<void> {
    await this.clearViaTI(cubeName, opts);
  }

  /**
   * Unload a cube from memory. Forces TM1 to discard the in-memory fed-cell
   * index and reload from disk on next access. Required for feeder corrections
   * to take effect — the fed-cell index is cumulative, so changes to existing
   * feeders only become visible after an unload.
   * POST /api/v1/Cubes('{cube}')/tm1.Unload
   */
  async unload(cubeName: string): Promise<void> {
    await this.http.request<void>(
      "POST",
      `/api/v1/Cubes('${odataKey(cubeName)}')/tm1.Unload`,
    );
  }

  // 11.x fallback: deploy ephemeral TI with CubeClearData(), execute, delete.
  private async clearViaTI(
    cubeName: string,
    opts?: Pick<RequestOptions, "timeoutMs">,
  ): Promise<void> {
    // Cap the sanitized cube name so the temp process name stays under TM1's
    // ~256-char process-name limit (prefix + timestamp suffix add ~25 chars).
    const safeName = cubeName.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 200);
    const procName = `}TempClear_${safeName}_${Date.now()}`;
    const safeCube = cubeName.replace(/'/g, "''");
    const prologCode = `CubeClearData('${safeCube}');`;

    await this.http.request<void>("POST", "/api/v1/Processes", {
      Name: procName,
      HasSecurityAccess: false,
      PrologProcedure: prologCode,
      MetadataProcedure: "",
      DataProcedure: "",
      EpilogProcedure: "",
      DataSource: { Type: "None" },
    });

    let timedOut = false;
    try {
      const result = await this.http
        .request<{
          ProcessExecuteStatusCode?: string;
        }>(
          "POST",
          `/api/v1/Processes('${odataKey(procName)}')/tm1.ExecuteWithReturn`,
          {},
          opts,
        )
        .catch((err: unknown) => {
          // A client-side timeout does not stop the TI — but deleting the
          // process does, when it is still waiting on a lock (measured on
          // 12.5: the cube kept its data). So on a timeout the process is left
          // in place to finish; 11.8 held the DELETE until the TI was done
          // anyway. Reporting a bare timeout would tell the model the cube
          // still holds its data — the one reading this must not give.
          if (
            err instanceof TM1Error &&
            err.code === TM1ErrorCode.LOCK_TIMEOUT
          ) {
            timedOut = true;
            throw new TM1Error({
              code: TM1ErrorCode.LOCK_TIMEOUT,
              message: `Cube clear for '${cubeName}' did not answer within the request timeout, but the clear keeps running on the server — expect the cube to end up empty. Do not retry; check it with tm1_get_cube_stats once the server is idle. The temporary process '${procName}' was left in place so the clear can finish; delete it afterwards with tm1_delete_process.`,
              endpoint: err.endpoint,
              hint: "Pass a larger timeoutMs for big cubes or a busy server so the call waits for the clear to finish.",
            });
          }
          throw err;
        });
      // ExecuteWithReturn returns HTTP 200 even when the process aborts; the real
      // outcome is in ProcessExecuteStatusCode. Without this check an aborted
      // clear (e.g. lock, security) would be reported as a successful clear.
      //
      // This shares `classifyExecution` with ProcessService rather than
      // re-deriving `status !== "CompletedSuccessfully"`, because the three
      // groups mean three different things for a caller holding a cube:
      //
      //   committed  — the CubeClearData DID commit (measured: the committed
      //                statuses leave writes in place). Raising here would tell
      //                the model the cube still holds its data when it does
      //                not — the exact false reading this split exists to
      //                prevent — so the clear stands and the status goes to the
      //                log instead. Only reachable if TM1 attaches messages to
      //                a one-line CubeClearData prolog; not observed live.
      //   rolled back — nothing was cleared; the cube is untouched.
      //   indeterminate — no status code, or one this build cannot place
      //                (T-4). Unverified, and for a destructive operation that
      //                has to surface. A live v11/v12 server always sends the
      //                field (see tests/live/process.live.test.ts), so this is
      //                the defensive branch, not the normal path.
      const verdict = classifyExecution(
        result?.ProcessExecuteStatusCode,
        undefined,
      );
      if (verdict.outcome === "completed_with_errors") {
        this.http.logger.warn(
          { cube: cubeName, status: verdict.processErrorStatus },
          "Cube clear via TI committed but TM1 reported a non-clean status; the cube IS cleared",
        );
      } else if (verdict.outcome !== "succeeded") {
        throw new TM1Error({
          code: TM1ErrorCode.TM1_ERROR,
          message:
            verdict.outcome === "rolled_back"
              ? `Cube clear via TI was rolled back for cube '${cubeName}' (status: ${verdict.processErrorStatus}). Nothing was cleared — the cube is unchanged.`
              : `Cube clear via TI could not be confirmed for cube '${cubeName}': ${verdict.processErrorStatus} The clear may or may not have run — check the cube before retrying.`,
          endpoint: `/api/v1/Processes('${odataKey(procName)}')/tm1.ExecuteWithReturn`,
        });
      }
    } finally {
      try {
        if (!timedOut)
          await this.http.request<void>(
            "DELETE",
            `/api/v1/Processes('${odataKey(procName)}')`,
          );
      } catch (cleanupErr) {
        this.http.logger.warn(
          { proc: procName, err: String(cleanupErr) },
          "Failed to delete ephemeral clearCube TI process — manual cleanup needed",
        );
      }
    }
  }
}
