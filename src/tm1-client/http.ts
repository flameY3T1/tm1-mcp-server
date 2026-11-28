// HTTP transport layer for TM1Client. Owns request/response, retry, auth-retry,
// and TM1-specific error classification. Domain methods live in tm1-client.ts.
import type pino from "pino";
import type { TM1Config } from "../config.js";
import type { SessionManager } from "../session-manager.js";
import {
  createConnectionProfile,
  type ConnectionProfile,
} from "./connection/profile.js";
import { TM1Error, TM1ErrorCode } from "../types.js";
import { NAME, VERSION } from "../version.js";
import { getTm1Dispatcher, tm1Fetch } from "./dispatcher.js";
import { tm1Events } from "../lib/tm1-events.js";
import { maskSecretValues } from "../lib/mask-secrets.js";

const MAX_NETWORK_RETRIES = 3;
const BACKOFF_BASE_MS = 1000;
// v12 is free again within milliseconds of a 429, so short waits suffice:
// 250 ms doubling, five times, about 8 s in all.
const MAX_THROTTLE_RETRIES = 5;
const THROTTLE_BASE_MS = 250;
const USER_AGENT = `${NAME}/${VERSION}`;
// Polling an asynchronous request: first look after 10 ms, then doubling up to
// one a second. A fast query costs one or two extra round trips, a slow one
// ~1/s.
const POLL_START_MS = 10;
const POLL_MAX_MS = 1000;
// How long the cancel of a timed-out request may itself take.
const CANCEL_TIMEOUT_MS = 5000;
const ASYNC_ROOT = "/api/v1/_async";

// R2-22: any successful mutating HTTP call invalidates the callgraph
// reference-index cache. Cheap (Map.clear()) and rebuild is lazy on next
// read — over-invalidation on non-graph-affecting calls (write_cells,
// upload_file, CheckRules) costs at most one rebuild. The alternative —
// per-service hooks across 17 mutation methods — risks drift as new
// mutating methods are added.
function isSafeHttpMethod(method: string): boolean {
  return method === "GET" || method === "HEAD";
}

// Per-call overrides for the global config defaults. timeoutMs is how long TM1
// may stay SILENT, not a cap on the whole call: it bounds the wait for the
// response headers (a TI run or an MDX set evaluation happens entirely there)
// and then every gap between two body chunks. A result that keeps streaming
// never times out, however large — measured on 11.8, a 455 MB cellset takes
// 15 s of body after 70 ms to the headers. signal forwards an MCP-side
// AbortSignal (R2-03) so `notifications/cancelled` from a client terminates
// the in-flight fetch.
export interface RequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  // Disable the safe-method network-retry loop for this call. Use for
  // deterministically-slow endpoints (e.g. the transaction log) where a
  // timeout means "too much data", not a transient blip — retrying just
  // multiplies the wait. Default: retries enabled for safe methods.
  retry?: boolean;
  // Run the request as an asynchronous operation (`Prefer: respond-async`) and
  // cancel it on the server when it times out or the caller aborts. Without
  // this a request TM1 has received runs to its end whatever the client does —
  // a timed-out MDX kept a thread busy for 30 minutes and blocked a process
  // behind it. For reads with real server-side work only: it costs two extra
  // round trips (poll, release).
  cancellable?: boolean;
}

// Link an external AbortSignal (e.g. from RequestHandlerExtra.signal) to a
// locally-owned timeout AbortController. Returns an unsubscribe function the
// caller must invoke in `finally` to avoid leaking the listener after the
// request resolves. If the external signal is already aborted, propagates the
// reason immediately.
function linkAbortSignals(
  local: AbortController,
  external?: AbortSignal,
): () => void {
  if (!external) return () => undefined;
  if (external.aborted) {
    local.abort(external.reason);
    return () => undefined;
  }
  const onAbort = (): void => local.abort(external.reason);
  external.addEventListener("abort", onAbort, { once: true });
  return () => external.removeEventListener("abort", onAbort);
}

export class TM1HttpClient {
  // config is private: it carries credentials (TM1Config.password), so it must
  // not be reachable as `client.config` from the service layer or leak into the
  // compiled .d.ts public surface. Services get only what they need —
  // `version` (numeric getter) for version-conditional paths and `logger`
  // for structured logs.
  private readonly config: TM1Config;
  public readonly logger: pino.Logger;
  protected readonly sessionManager: SessionManager;
  // v11↔v12 URL-rerooting seam. v11: identity (paths unchanged). v12: rewrites
  // `/api/v1/...` to the database-rooted `/{instance}/api/v1/Databases('{db}')/...`.
  private readonly profile: ConnectionProfile;

  constructor(
    config: TM1Config,
    sessionManager: SessionManager,
    logger: pino.Logger,
  ) {
    this.config = config;
    this.sessionManager = sessionManager;
    this.logger = logger;
    this.profile = createConnectionProfile(config);
  }

  /**
   * TM1 major version (11 | 12) — the single numeric source of truth for
   * version-conditional service code. Branch on this, never on the display
   * string (`tm1Version`): a v12 connection can carry a "11.x"-looking
   * TM1_VERSION string, but `version` is always authoritative.
   */
  get version(): 11 | 12 {
    return this.config.version;
  }

  /**
   * TM1 server version STRING (e.g. "11.8.…") — DISPLAY ONLY (server_info
   * output, log fields, user-facing error messages). Do NOT branch on this;
   * use the numeric `version` getter instead.
   */
  get tm1Version(): string {
    return this.config.tm1Version;
  }

  /**
   * Make an authenticated HTTP request to the TM1 REST API.
   *
   * - Ensures an active session via SessionManager
   * - On 401: re-authenticates once and retries
   * - On network error for safe methods (GET/HEAD): retries up to 3 times with exponential backoff (1s, 2s, 4s)
   * - On network error for non-safe methods (POST/PUT/PATCH/DELETE): does NOT retry — these are not idempotent
   *   and a retry could spawn duplicate side-effects (e.g. parallel TI runs on tm1.Execute)
   * - On other HTTP errors: classifies and throws TM1Error
   */
  /** @internal — for Service-layer use; not part of the public consumer API. */
  public async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    opts?: RequestOptions,
  ): Promise<T> {
    if (opts?.cancellable) {
      return this.requestCancellable<T>(method, path, body, opts);
    }
    return this.exchange<T>(method, path, body, opts, (r) =>
      this.handleResponse<T>(r, path),
    );
  }

  /**
   * The request as an asynchronous operation, measured on 11.8 and v12
   * (2026-11-17): `Prefer: respond-async` answers 202 with
   * `Location: _async('<id>')` at once. GET on that handle is 202 while TM1
   * works and then ALWAYS 200 — the real status is in the `asyncresult` header,
   * the body is the one a plain request returns. DELETE cancels a running
   * operation and frees a finished one, which otherwise stays on the server.
   *
   * 11.8 stops the work within milliseconds of the DELETE. v12 accepts it and
   * may still run a scan to its end, so a cancel there is never reported as
   * "stopped".
   */
  private async requestCancellable<T>(
    method: string,
    path: string,
    body: unknown,
    opts: RequestOptions,
  ): Promise<T> {
    const timeoutMs = opts.timeoutMs ?? this.config.requestTimeoutMs;
    const started = Date.now();
    const start = await this.exchange<{ handle: string } | { value: T }>(
      method,
      path,
      body,
      opts,
      async (r) => {
        // Location is relative to the request: `_async('<id>')` after
        // ExecuteMDX, `../../_async('<id>')` after a view's tm1.Execute. The
        // handle itself always sits directly under the API root.
        const id = /_async\('[^']*'\)$/.exec(r.headers.get("location") ?? "");
        // A server that ignores the preference answers the request itself.
        return r.status === 202 && id
          ? { handle: `${ASYNC_ROOT}${id[0].slice("_async".length)}` }
          : { value: await this.handleResponse<T>(r, path) };
      },
      { Prefer: "respond-async" },
    );
    if ("value" in start) return start.value;

    const { handle } = start;
    const release = (): Promise<number> =>
      this.exchange<number>(
        "DELETE",
        handle,
        undefined,
        { timeoutMs: CANCEL_TIMEOUT_MS },
        (r) => Promise.resolve(r.status),
      ).catch(() => 0);
    const timedOut = async (): Promise<TM1Error> => {
      const cancelled = (await release()) === 204;
      const listTool =
        this.version === 12 ? "tm1_list_jobs" : "tm1_list_threads";
      return new TM1Error({
        code: TM1ErrorCode.LOCK_TIMEOUT,
        message: `Request to ${path} timed out after ${timeoutMs}ms`,
        endpoint: path,
        cancelled,
        hint: !cancelled
          ? `The cancel was not confirmed, so the query may still be running on the server — check ${listTool} and cancel it there before retrying.`
          : this.version === 12
            ? `TM1 accepted the cancel, but v12 can run a scan to its end before it stops — check ${listTool} before retrying, and narrow the query (filters, fewer members).`
            : "The query was cancelled on the server. Narrow it (filters, fewer members) before retrying.",
      });
    };

    for (
      let delay = POLL_START_MS;
      ;
      delay = Math.min(delay * 2, POLL_MAX_MS)
    ) {
      let step: { pending: true } | { value: T };
      try {
        step = await this.exchange<{ pending: true } | { value: T }>(
          "GET",
          handle,
          undefined,
          {
            // A poll that hangs must not start the budget over. The floor
            // keeps room for the gaps in the body of a finished result.
            timeoutMs: Math.min(
              timeoutMs,
              Math.max(timeoutMs - (Date.now() - started), CANCEL_TIMEOUT_MS),
            ),
            ...(opts.signal ? { signal: opts.signal } : {}),
          },
          async (r) => {
            if (r.status === 202) return { pending: true };
            const asyncResult = r.headers.get("asyncresult");
            if (asyncResult === null) {
              // This answer is about the handle, not about the operation:
              // judged against the original path it read as "view not found".
              throw new TM1Error({
                code: TM1ErrorCode.TM1_ERROR,
                message: `TM1 lost the asynchronous operation for ${path} (HTTP ${r.status} on its handle); the result is unknown`,
                httpStatus: r.status,
                endpoint: handle,
              });
            }
            const status = parseInt(asyncResult, 10) || r.status;
            return { value: await this.handleResponse<T>(r, path, status) };
          },
        );
      } catch (err) {
        // The caller aborted, the poll failed, or the result is an error:
        // either way the operation is of no further use to anyone.
        // LOCK_TIMEOUT only ever comes from our own deadline: a poll that hung
        // owes the caller the cancel outcome like a budget that ran out.
        if (err instanceof TM1Error && err.code === TM1ErrorCode.LOCK_TIMEOUT) {
          throw await timedOut();
        }
        void release();
        throw err;
      }
      if ("value" in step) {
        void release();
        return step.value;
      }
      if (Date.now() - started >= timeoutMs) throw await timedOut();
      await sleep(delay);
    }
  }

  private async exchange<T>(
    method: string,
    path: string,
    body: unknown,
    opts: RequestOptions | undefined,
    readBody: (response: Response) => Promise<T>,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    const url = `${this.config.baseUrl}${this.profile.resolveApiPath(path)}`;
    const isSafeMethod = isSafeHttpMethod(method);
    // Releasing an asynchronous handle changes nothing in the model.
    const isMutation = !isSafeMethod && !path.startsWith(ASYNC_ROOT);
    const allowRetry = opts?.retry !== false;
    const maxAttempts = isSafeMethod && allowRetry ? MAX_NETWORK_RETRIES : 0;
    let lastError: unknown;

    for (let attempt = 0; attempt <= maxAttempts; attempt++) {
      if (attempt > 0) {
        const delayMs = BACKOFF_BASE_MS * Math.pow(2, attempt - 1);
        this.logger.warn(
          { attempt, delayMs, endpoint: path },
          "Retrying after network error",
        );
        await sleep(delayMs);
      }

      try {
        const cookie = await this.sessionManager.ensureSession();
        // 401 and 429 are decided on the status alone; every other body is
        // read here, while the request's deadline and cancel signal still apply.
        let throttled = 0;
        const read = async (
          r: Response,
        ): Promise<{ value: T } | { throttle: number } | undefined> => {
          if (r.status === 401) return undefined;
          if (r.status === 429 && throttled < MAX_THROTTLE_RETRIES) {
            await r.body?.cancel();
            return { throttle: retryAfterMs(r.headers.get("retry-after")) };
          }
          return { value: await readBody(r) };
        };
        // v12 answers bursts with 429 and does not apply the request (measured
        // 2026-11-28, writes included), so any method may be sent again.
        const send = async (c: string): Promise<{ value: T } | undefined> => {
          for (;;) {
            const res = await this.executeRequest(
              url,
              method,
              c,
              body,
              opts?.timeoutMs,
              opts?.signal,
              read,
              extraHeaders,
            );
            if (res === undefined || "value" in res) return res;
            const delayMs =
              res.throttle ||
              THROTTLE_BASE_MS * 2 ** throttled +
                Math.random() * THROTTLE_BASE_MS;
            throttled++;
            this.logger.warn(
              { attempt: throttled, delayMs, endpoint: path },
              "TM1 throttled the request (HTTP 429), retrying",
            );
            await sleep(delayMs);
          }
        };
        const first = await send(cookie);

        if (first === undefined) {
          this.logger.warn(
            { endpoint: path },
            "Received 401, re-authenticating",
          );
          // Pass the cookie that got the 401 so a concurrent request that
          // already rotated the session short-circuits to the fresh cookie
          // instead of forcing another logout+login (staggered-401 churn).
          const newCookie = await this.sessionManager.authenticate(cookie);
          const retried = await send(newCookie);

          if (retried === undefined) {
            throw new TM1Error({
              code: TM1ErrorCode.AUTH_FAILED,
              message: "Authentication failed after re-authentication attempt",
              httpStatus: 401,
              endpoint: path,
            });
          }

          if (isMutation) {
            tm1Events.emit("mutation", { method, path });
          }
          return retried.value;
        }

        if (isMutation) {
          tm1Events.emit("mutation", { method, path });
        }
        return first.value;
      } catch (error) {
        if (error instanceof TM1Error) {
          throw error;
        }

        if (isTimeoutError(error)) {
          const ms = opts?.timeoutMs ?? this.config.requestTimeoutMs;
          const [listTool, cancelTool] =
            this.version === 12
              ? ["tm1_list_jobs", "tm1_cancel_job"]
              : ["tm1_list_threads", "tm1_cancel_thread"];
          throw new TM1Error({
            code: TM1ErrorCode.LOCK_TIMEOUT,
            message: `Request to ${path} timed out after ${ms}ms`,
            endpoint: path,
            hint: isSafeMethod
              ? `Query timed out — result set may be too large. Add filters or reduce scope. If a lock is suspected, use ${listTool} to diagnose.`
              : `Request timed out — TM1 server may be waiting on a lock held by another session. Use ${listTool} to diagnose and ${cancelTool} to stop the blocking operation.`,
          });
        }

        if (opts?.signal?.aborted) {
          throw error;
        }

        if (this.isNetworkError(error)) {
          lastError = error;
          this.logger.error(
            { err: error, attempt, endpoint: path },
            "Network error during request",
          );
          continue;
        }

        throw new TM1Error({
          code: TM1ErrorCode.CONNECTION_FAILED,
          message: error instanceof Error ? error.message : String(error),
          endpoint: path,
        });
      }
    }

    throw new TM1Error({
      code: TM1ErrorCode.CONNECTION_FAILED,
      message: isSafeMethod
        ? `Request failed after ${MAX_NETWORK_RETRIES} retries: ${lastError instanceof Error ? lastError.message : String(lastError)}`
        : `Request failed (no retry for ${method}): ${lastError instanceof Error ? lastError.message : String(lastError)}`,
      endpoint: path,
    });
  }

  /**
   * Make an authenticated HTTP request that returns raw text (not JSON).
   * Used for file content downloads where the response is CSV/TXT/etc.
   * Re-auths once on 401 like request().
   */
  /** @internal — for Service-layer use; not part of the public consumer API. */
  public async requestRaw(
    method: string,
    path: string,
    opts?: RequestOptions,
  ): Promise<string> {
    return this.fetchRaw(method, path, opts, (r) => r.text());
  }

  /**
   * Same request as requestRaw, but hands back the bytes instead of a string.
   *
   * requestRaw decodes the body as UTF-8, which silently destroys anything
   * that is not text — a spreadsheet read that way comes back as replacement
   * characters. Callers that may face binary content use this and decide how
   * to present it.
   */
  /** @internal — for Service-layer use; not part of the public consumer API. */
  public async requestRawBytes(
    method: string,
    path: string,
    opts?: RequestOptions,
  ): Promise<Buffer> {
    return this.fetchRaw(method, path, opts, async (r) =>
      Buffer.from(await r.arrayBuffer()),
    );
  }

  private async fetchRaw<T>(
    method: string,
    path: string,
    opts: RequestOptions | undefined,
    onOk: (r: Response) => Promise<T>,
  ): Promise<T> {
    const url = `${this.config.baseUrl}${this.profile.resolveApiPath(path)}`;
    const effectiveTimeout = opts?.timeoutMs ?? this.config.requestTimeoutMs;
    const cookie = await this.sessionManager.ensureSession();

    const headers: Record<string, string> = {
      Cookie: this.sessionManager.cookieHeader(cookie),
      Accept: "*/*",
      "User-Agent": USER_AGENT,
      "TM1-SessionContext": USER_AGENT,
      "TM1-Session-Context": USER_AGENT,
    };

    const response = await this.withReauth(
      (c) => {
        const hdrs = {
          ...headers,
          Cookie: this.sessionManager.cookieHeader(c),
        };
        return this.sendOnce(
          url,
          method,
          hdrs,
          undefined,
          effectiveTimeout,
          opts?.signal,
          rawReader(onOk),
        );
      },
      cookie,
      path,
      effectiveTimeout,
    );

    if (!response.ok) {
      throw this.classifyHttpError(
        response.status,
        path,
        response.errorBody || undefined,
      );
    }
    if (!isSafeHttpMethod(method)) {
      tm1Events.emit("mutation", { method, path });
    }
    return response.value;
  }

  /**
   * Make an authenticated HTTP request with a binary body (Buffer/Uint8Array).
   * Used for blob/file uploads where the body is raw bytes (not JSON).
   * Sends Content-Type: application/octet-stream by default.
   * Re-auths once on 401 like request(). No network-error retries (non-safe methods).
   */
  /** @internal — for Service-layer use; not part of the public consumer API. */
  public async requestBinary(
    method: string,
    path: string,
    body: Uint8Array,
    contentType: string = "application/octet-stream",
    opts?: RequestOptions,
  ): Promise<void> {
    const url = `${this.config.baseUrl}${this.profile.resolveApiPath(path)}`;
    const effectiveTimeout = opts?.timeoutMs ?? this.config.requestTimeoutMs;
    const cookie = await this.sessionManager.ensureSession();

    const response = await this.withReauth(
      (c) =>
        this.sendOnce(
          url,
          method,
          {
            Cookie: this.sessionManager.cookieHeader(c),
            Accept: "application/json,*/*",
            "Content-Type": contentType,
            "User-Agent": USER_AGENT,
            "TM1-SessionContext": USER_AGENT,
            "TM1-Session-Context": USER_AGENT,
          },
          body,
          effectiveTimeout,
          opts?.signal,
          rawReader(() => Promise.resolve(undefined)),
        ),
      cookie,
      path,
      effectiveTimeout,
    );

    if (!response.ok) {
      throw this.classifyHttpError(
        response.status,
        path,
        response.errorBody || undefined,
      );
    }
    if (!isSafeHttpMethod(method)) {
      tm1Events.emit("mutation", { method, path });
    }
  }

  /**
   * Low-level single fetch with timeout + AbortSignal wiring.
   * Does NOT handle 401, retries, or error classification — callers own that.
   *
   * `read` consumes the response INSIDE the deadline. fetch() resolves once the
   * headers are in; a body read after this method returned had no timeout and
   * no cancel, and the dispatcher's own bodyTimeout is off on purpose —
   * measured: every request path hung on a server that stalled mid-body.
   *
   * The timer restarts at the headers and at every body chunk, so it measures
   * silence (see RequestOptions.timeoutMs).
   */
  private async sendOnce<R>(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string | Uint8Array | undefined,
    timeoutMs: number,
    externalSignal: AbortSignal | undefined,
    read: (response: Response) => Promise<R>,
  ): Promise<R> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () =>
        controller.abort(new DOMException("Request timed out", "TimeoutError")),
      timeoutMs,
    );
    const unlink = linkAbortSignals(controller, externalSignal);
    let watched: Response | undefined;
    try {
      const response = await tm1Fetch(url, {
        method,
        headers,
        body,
        signal: controller.signal,
        dispatcher: getTm1Dispatcher(this.config),
      } as unknown as RequestInit);
      timeout.refresh();
      watched = watchBody(response, () => timeout.refresh());
      return await read(watched);
    } catch (err) {
      // A read cut off by our deadline or the caller's cancel can surface as a
      // transport error. Report the cause we know, or a GET would be retried
      // as a network blip.
      if (controller.signal.aborted && !(err instanceof TM1Error)) {
        throw controller.signal.reason;
      }
      throw err;
    } finally {
      clearTimeout(timeout);
      unlink();
      // A body the reader left alone (a 401 before the re-auth, the answer to
      // an upload) holds its connection once the deadline is gone — measured
      // against undici with a 1 MB body. Not awaited: a hanging body must not
      // delay the re-auth.
      if (watched && !watched.bodyUsed) {
        void watched.body?.cancel().catch(() => undefined);
      }
    }
  }

  /**
   * Wraps a send function with cookie-refresh-on-401 and timeout→LOCK_TIMEOUT mapping.
   * Used by requestRaw and requestBinary (which have no network-retry loop).
   * On 401: calls sessionManager.authenticate() and retries once with the new cookie.
   * The caller is responsible for obtaining the initial cookie via ensureSession().
   */
  private async withReauth<T>(
    send: (cookie: string) => Promise<RawOutcome<T>>,
    initialCookie: string,
    path: string,
    effectiveTimeout: number,
  ): Promise<RawOutcome<T>> {
    let response: RawOutcome<T>;
    try {
      response = await send(initialCookie);
    } catch (err) {
      if (isTimeoutError(err)) {
        throw new TM1Error({
          code: TM1ErrorCode.LOCK_TIMEOUT,
          message: `Request to ${path} timed out after ${effectiveTimeout}ms`,
          endpoint: path,
        });
      }
      throw err;
    }
    if (response.status === 401) {
      const newCookie = await this.sessionManager.authenticate(initialCookie);
      try {
        response = await send(newCookie);
      } catch (err) {
        if (isTimeoutError(err)) {
          throw new TM1Error({
            code: TM1ErrorCode.LOCK_TIMEOUT,
            message: `Request to ${path} timed out after ${effectiveTimeout}ms`,
            endpoint: path,
          });
        }
        throw err;
      }
    }
    return response;
  }

  private async executeRequest<R>(
    url: string,
    method: string,
    cookie: string,
    body: unknown,
    timeoutMs: number | undefined,
    externalSignal: AbortSignal | undefined,
    read: (response: Response) => Promise<R>,
    extraHeaders?: Record<string, string>,
  ): Promise<R> {
    const headers: Record<string, string> = {
      Cookie: this.sessionManager.cookieHeader(cookie),
      Accept: "application/json",
      "Accept-Encoding": "gzip, deflate",
      "User-Agent": USER_AGENT,
      "TM1-SessionContext": USER_AGENT,
      "TM1-Session-Context": USER_AGENT,
      ...extraHeaders,
    };

    const isWriteMethod =
      method === "POST" || method === "PUT" || method === "PATCH";
    if (body !== undefined || isWriteMethod) {
      headers["Content-Type"] = "application/json";
    }

    const serializedBody: string | undefined =
      body !== undefined
        ? JSON.stringify(body)
        : isWriteMethod
          ? ""
          : undefined;

    return this.sendOnce(
      url,
      method,
      headers,
      serializedBody,
      timeoutMs ?? this.config.requestTimeoutMs,
      externalSignal,
      read,
    );
  }

  private async handleResponse<T>(
    response: Response,
    endpoint: string,
    // The status to judge by. An asynchronous result arrives as HTTP 200
    // whatever happened; its real status is in a header.
    status: number = response.status,
  ): Promise<T> {
    if (status >= 200 && status < 300) {
      const text = await response.text();
      if (status === 204 || !text) {
        return undefined as T;
      }
      this.logger.debug({ endpoint, status }, "Request successful");
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new TM1Error({
          code: TM1ErrorCode.TM1_ERROR,
          message:
            `TM1 returned a non-JSON response body (status ${status}) for ${endpoint}. ` +
            `This usually means a proxy or gateway returned HTML/text instead of the TM1 REST API.`,
          httpStatus: status,
          endpoint,
        });
      }
    }

    let details: string | undefined;
    let errorBody: string;
    try {
      errorBody = await response.text();
      if (errorBody) {
        const parsed: unknown = JSON.parse(errorBody);
        details = odataErrorText(parsed) ?? errorBody;
      }
    } catch {
      /* ignore parse errors */
    }

    const error = this.classifyHttpError(status, endpoint, details);
    this.logger.error({ endpoint, status, code: error.code }, error.message);
    throw error;
  }

  private classifyHttpError(
    status: number,
    endpoint: string,
    details?: string,
  ): TM1Error {
    return classifyHttpError(status, endpoint, details);
  }

  private isNetworkError(error: unknown): boolean {
    return isNetworkErrorImpl(error);
  }
}

/**
 * Map an HTTP status + TM1 error text onto a TM1Error. Module-level (not just a
 * TM1HttpClient method) because `$batch` sub-responses arrive as plain
 * {status, body} records inside a 200 envelope — BatchService has to classify
 * them itself, and must do it identically to a standalone request rather than
 * with a drifting copy of these rules.
 */
export function classifyHttpError(
  status: number,
  endpoint: string,
  rawDetails?: string,
): TM1Error {
  // S4/S5: sanitize ONCE, here, where the server's own text enters our error
  // model. Everything downstream reads the TM1Error this builds — the
  // logger.error() in handleResponse and the MCP error envelope alike — so
  // masking here covers both exits with no chance of one being forgotten.
  //
  // This is the gap key-based redaction cannot close: pino's `redact` masks a
  // field NAMED password, but a TM1 failure such as
  // "[ODBC Driver] login failed for PWD=hunter2" is a plain message string, and
  // it went to the log and back to the client verbatim.
  const details =
    rawDetails === undefined ? undefined : maskSecretValues(rawDetails);
  {
    // TM1 signals object-level security denial via the error MESSAGE, often
    // with HTTP 400 (not 403) — e.g. reading a control cube as a non-admin
    // returns 400 {"error":{"code":"65","message":"ObjectSecurityNoReadRights"}}.
    // Classify by message so the caller gets PERMISSION_DENIED + its actionable
    // hint instead of a generic TM1_ERROR. Verified live with a cube-only user.
    // Only TM1's own tokens count: free English prose such as "not authorized"
    // never matched on a localized server and could come from a TI or ODBC
    // message that has nothing to do with object security.
    if (
      details &&
      /No(Read|Write|Admin)Rights|ObjectSecurity|SecurityAccess/i.test(details)
    ) {
      return new TM1Error({
        code: TM1ErrorCode.PERMISSION_DENIED,
        message: details,
        httpStatus: status,
        endpoint,
        details,
      });
    }
    switch (status) {
      case 401:
        return new TM1Error({
          code: TM1ErrorCode.AUTH_FAILED,
          message: details ?? "Authentication failed",
          httpStatus: status,
          endpoint,
          details,
        });
      case 403:
        return new TM1Error({
          code: TM1ErrorCode.PERMISSION_DENIED,
          message: details ?? "Permission denied",
          httpStatus: status,
          endpoint,
          details,
        });
      case 404:
        return new TM1Error({
          code: TM1ErrorCode.NOT_FOUND,
          message: details ?? "Resource not found",
          httpStatus: status,
          endpoint,
          details,
        });
      case 409:
        return new TM1Error({
          code: TM1ErrorCode.CONFLICT,
          message: details ?? "Resource conflict",
          httpStatus: status,
          endpoint,
          details,
        });
      case 429:
        return new TM1Error({
          code: TM1ErrorCode.TM1_ERROR,
          message: details ?? "TM1 throttled the request (HTTP 429)",
          httpStatus: status,
          endpoint,
          details,
          hint: `TM1 limits how many requests it takes at once and refused this one after ${MAX_THROTTLE_RETRIES} retries; the refused request was not applied. Make fewer calls in parallel, or retry shortly.`,
        });
      default:
        return new TM1Error({
          code: TM1ErrorCode.TM1_ERROR,
          message: details ?? `TM1 API error (HTTP ${status})`,
          httpStatus: status,
          endpoint,
          details,
        });
    }
  }
}

/**
 * Is this a transient transport failure worth retrying (as opposed to our own
 * timeout, a caller cancellation, or an application-level error)?
 */
function isNetworkErrorImpl(error: unknown): boolean {
  {
    // TimeoutError is our own request timeout — handled separately as LOCK_TIMEOUT,
    // never treated as a retryable network blip.
    if (error instanceof DOMException && error.name === "TimeoutError") {
      return false;
    }
    // AbortError is never a retryable network blip. Our own request timeout
    // aborts with name "TimeoutError" (handled above → LOCK_TIMEOUT). A plain
    // "AbortError" can only come from a caller-supplied signal (cancellation),
    // which must propagate immediately — retrying a cancelled request 3× is a
    // bug. The request loop also guards opts.signal.aborted before reaching
    // here; this is the defensive backstop for any other abort source. Match on
    // name (not just DOMException) since some fetch impls throw a plain Error.
    if (error instanceof Error && error.name === "AbortError") {
      return false;
    }

    // Primary, robust path: undici surfaces the OS-level failure on the wrapped
    // cause's `.code` (e.g. ECONNREFUSED, ENOTFOUND, ETIMEDOUT, ECONNRESET). Some
    // raw socket errors expose `.code` directly. Classifying by code is stable
    // across Node/undici versions and locale, unlike message-substring matching.
    const causeCode = errorCodeOf((error as { cause?: unknown }).cause);
    if (causeCode !== undefined && NETWORK_ERROR_CODES.has(causeCode)) {
      return true;
    }
    const directCode = errorCodeOf(error);
    if (directCode !== undefined && NETWORK_ERROR_CODES.has(directCode)) {
      return true;
    }

    // Fallback: undici wraps every fetch-level network failure in
    // `TypeError: fetch failed`. This catches wrappers whose cause carries no
    // recognised code (or no cause at all). A TypeError with neither that
    // message nor a cause is a local programming error (a bad property access,
    // a body that will not serialize): retrying it only adds 7 s of backoff.
    if (
      error instanceof TypeError &&
      (error.message === "fetch failed" ||
        (error as { cause?: unknown }).cause !== undefined)
    ) {
      return true;
    }

    // Last-resort backstop: an error that stringified a network failure into its
    // message without exposing a code or cause (rare, but the old code matched
    // it — kept so nothing is silently dropped). Not the primary classifier.
    if (error instanceof Error) {
      const msg = error.message.toLowerCase();
      return (
        msg.includes("fetch failed") ||
        msg.includes("econnrefused") ||
        msg.includes("enotfound") ||
        msg.includes("etimedout") ||
        msg.includes("network")
      );
    }
    return false;
  }
}

/**
 * OS/undici-level error codes that indicate a transient network failure worth
 * retrying (connection refused, DNS failure, timeout, socket reset, etc.).
 * undici exposes these on `err.cause.code`; raw sockets on `err.code`.
 */
const NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED", // connection actively refused (server down / wrong port)
  "ENOTFOUND", // DNS: host not found
  "EAI_AGAIN", // DNS: temporary resolution failure
  "ETIMEDOUT", // OS-level connect/read timeout
  "ECONNRESET", // socket reset by peer
  "ECONNABORTED", // connection aborted mid-flight
  "EPIPE", // broken pipe writing to a closed socket
  "EHOSTUNREACH", // host unreachable
  "ENETUNREACH", // network unreachable
  "ENETDOWN", // network is down
  "UND_ERR_CONNECT_TIMEOUT", // undici connect timeout
  "UND_ERR_SOCKET", // undici socket error (e.g. other side closed)
]);

/**
 * Read a string `.code` off an unknown error-ish value, narrowing safely under
 * strict TS (`cause`/`error` are `unknown`). Returns undefined if absent or not
 * a string.
 */
function errorCodeOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const code = (value as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Pull the message out of an OData error body. TM1 writes it two ways —
 * `error.message` as a plain string, or `error.message.value` — so both are
 * read, and anything else yields undefined so the caller can fall back to the
 * raw body. Returning only strings matters: the previous chained-optional
 * version could hand a whole object to a `string` field when `message` was an
 * object without `value`.
 */
function odataErrorText(parsed: unknown): string | undefined {
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const err = (parsed as { error?: unknown }).error;
  if (typeof err !== "object" || err === null) return undefined;
  const message = (err as { message?: unknown }).message;
  if (typeof message === "string") return message;
  if (typeof message === "object" && message !== null) {
    const value = (message as { value?: unknown }).value;
    if (typeof value === "string") return value;
  }
  return undefined;
}

// Report every body chunk as it passes. Answers without a body stream (204,
// 304, unit-test doubles) are handed through untouched.
function watchBody(response: Response, onChunk: () => void): Response {
  if (!response.body) return response;
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        onChunk();
        controller.enqueue(chunk);
      },
    }),
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** What a raw/binary request read from its response inside the deadline. */
type RawOutcome<T> =
  | { ok: true; status: number; value: T }
  | { ok: false; status: number; errorBody?: string };

// 401 is left unread for the re-auth; an error body is best-effort.
function rawReader<T>(onOk: (r: Response) => Promise<T>) {
  return async (r: Response): Promise<RawOutcome<T>> => {
    if (r.ok) return { ok: true, status: r.status, value: await onOk(r) };
    if (r.status === 401) return { ok: false, status: 401 };
    let errorBody = "";
    try {
      errorBody = await r.text();
    } catch {
      /* ignore */
    }
    return { ok: false, status: r.status, errorBody };
  };
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "TimeoutError";
}

// shortcut: only the delay-seconds form of Retry-After; v12 sends no header
// at all. Add the HTTP-date form if a server is seen to use it. 0 = none.
function retryAfterMs(header: string | null): number {
  const s = Number(header);
  return header !== null && Number.isFinite(s) && s >= 0
    ? Math.min(s * 1000, 10_000)
    : 0;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
