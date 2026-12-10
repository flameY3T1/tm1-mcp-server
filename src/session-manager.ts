import type { TM1Config } from "./config.js";
import { createLogger } from "./logger.js";
import {
  createConnectionProfile,
  type ConnectionProfile,
} from "./tm1-client/connection/profile.js";
import { getTm1Dispatcher, tm1Fetch } from "./tm1-client/dispatcher.js";
import { NAME, VERSION } from "./version.js";
import { TM1Error, TM1ErrorCode } from "./types.js";
import type pino from "pino";

const USER_AGENT = `${NAME}/${VERSION}`;

export class TimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(label: string, timeoutMs: number) {
    super(`${label} request timed out after ${timeoutMs}ms`);
    this.name = "TimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

async function withTimeout<T>(
  ms: number,
  label: string,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fn(controller.signal);
  } catch (err) {
    // Only this timer aborts the controller, so an aborted signal IS the
    // timeout, however the interrupted fetch or body read reports it.
    if (controller.signal.aborted) {
      throw new TimeoutError(label, ms);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Consume the body to release the connection — inside withTimeout, so a body
// that stalls after the headers cannot outlive the deadline.
async function drained(response: Response): Promise<Response> {
  await response.text();
  return response;
}

export class SessionManager {
  private sessionCookie: string | null = null;
  /**
   * Called after every successful login, first or re-auth. Must not await TM1:
   * it runs inside the shared in-flight login.
   */
  onLogin: (() => void) | undefined;
  // A PAW gateway (…/api/v0/tm1/<db>) names the session TM1SessionId_<db>
  // and authenticates later requests by its own paSession cookie. Then the
  // session token is the whole "name=value; …" list the login set, sent back
  // verbatim; a direct TM1 keeps the bare TM1SessionId value.
  private gatewayCookies = false;
  private authInFlight: Promise<string> | null = null;
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  // Set once TM1 rejects the configured credentials (401/403 on login).
  // Credentials come from env and cannot change without a restart, so every
  // later attempt would be rejected the same way — and each one counts
  // against MaximumLoginAttempts. Latching here keeps one failed login from
  // becoming dozens (fan-out tools, the 401 retry, the keep-alive timer)
  // and locking the account.
  private rejectedLogin: TM1Error | null = null;
  private readonly config: TM1Config;
  private readonly logger: pino.Logger;
  private readonly profile: ConnectionProfile;

  constructor(config: TM1Config, logger?: pino.Logger) {
    this.config = config;
    this.logger = logger ?? createLogger(config);
    this.profile = createConnectionProfile(config);
  }

  /**
   * Authenticate against TM1. The auth scheme (Basic / CAMNamespace /
   * CAMPassport for v11, or the configured v12 auth mode) is selected by
   * config — see ConnectionProfile.buildLoginRequest in
   * tm1-client/connection/profile.ts.
   *
   * Concurrent callers share a single in-flight login. The HTTP transport
   * re-authenticates directly from its 401 handler (http.ts), so two requests
   * whose sessions expire at the same time both land here; without this dedup
   * each opens a fresh TM1 session and the second login's cookie clobbers the
   * first, leaving the first request retrying with a now-stale cookie (the
   * "thundering herd on session expiry" race). All re-auth paths — ensureSession,
   * keepAlive, and the transport 401 retry — funnel through this guard.
   *
   * `staleCookie` (optional): the cookie the caller was using when it decided to
   * re-auth. If another caller has ALREADY rotated the session since then
   * (current cookie ≠ stale, and non-null), this returns the fresh cookie
   * without a logout+login. Without this, a delayed 401 carrying an
   * already-replaced cookie would tear down the healthy session that concurrent
   * requests are using — the "staggered-401 re-auth churn" cascade.
   */
  async authenticate(staleCookie?: string): Promise<string> {
    if (this.rejectedLogin) {
      throw this.rejectedLogin;
    }
    if (
      staleCookie !== undefined &&
      this.sessionCookie !== null &&
      this.sessionCookie !== staleCookie
    ) {
      return this.sessionCookie;
    }
    this.authInFlight ??= this.doAuthenticate().finally(() => {
      this.authInFlight = null;
    });
    return this.authInFlight;
  }

  /**
   * Perform the actual login round-trip. The request (URL, method, headers,
   * body) comes from the connection profile — v11 GETs
   * /api/v1/Configuration/ProductVersion, v12 POSTs /{instance}/auth/v1/session.
   * Extracts TM1SessionId cookie from the response.
   */
  private async doAuthenticate(): Promise<string> {
    // Close any existing session before opening a new one — prevents
    // orphaned sessions accumulating on the TM1 server across re-auths.
    if (this.sessionCookie) {
      try {
        await this.endSession();
      } catch (err) {
        this.logger.warn(
          { err },
          "Failed to logout existing session before re-auth",
        );
      }
    }

    const loginReq = await this.profile.buildLoginRequest();

    this.logger.info(
      { endpoint: loginReq.url, authMode: this.authMode() },
      "Authenticating with TM1",
    );

    const response = await withTimeout(
      this.config.requestTimeoutMs,
      "Authentication",
      (signal) =>
        tm1Fetch(loginReq.url, {
          method: loginReq.method,
          headers: {
            ...loginReq.headers,
            Accept: "application/json",
            "User-Agent": USER_AGENT,
            "TM1-SessionContext": USER_AGENT,
            "TM1-Session-Context": USER_AGENT,
          },
          body: loginReq.body,
          signal,
          dispatcher: getTm1Dispatcher(this.config),
        } as unknown as RequestInit).then(drained),
    );

    if (response.status === 401 || response.status === 403) {
      this.rejectedLogin = new TM1Error({
        code: TM1ErrorCode.AUTH_FAILED,
        message:
          `Authentication failed with status ${response.status}: ${response.statusText}. ` +
          "No further login attempts are made, so the account is not locked out; " +
          "fix the credentials and restart the MCP server.",
        httpStatus: response.status,
        endpoint: loginReq.url,
      });
      this.logger.error(
        { endpoint: loginReq.url, status: response.status },
        "Authentication rejected; login attempts stopped until restart",
      );
      this.stopKeepAlive();
      throw this.rejectedLogin;
    }

    if (!response.ok) {
      this.logger.error(
        { endpoint: loginReq.url, status: response.status },
        "Authentication failed",
      );
      throw new Error(
        `Authentication failed with status ${response.status}: ${response.statusText}`,
      );
    }

    const cookie = this.extractSessionCookie(response);
    if (!cookie) {
      throw new Error(
        "Authentication succeeded but no TM1SessionId cookie found in response",
      );
    }

    this.sessionCookie = cookie;
    this.logger.info("Authentication successful, session established");
    this.onLogin?.();
    return cookie;
  }

  /**
   * Send a keep-alive request to maintain the active session.
   * GET /api/v1/ActiveSession with the session cookie.
   * On 401, triggers re-authentication.
   */
  async keepAlive(): Promise<void> {
    if (!this.sessionCookie) {
      this.logger.warn("No active session for keep-alive, re-authenticating");
      await this.authenticate();
      return;
    }

    const url = `${this.config.baseUrl}${this.profile.resolveApiPath("/api/v1/ActiveSession")}`;
    this.logger.debug({ endpoint: url }, "Sending keep-alive");

    // Snapshot the cookie this keep-alive is probing. If a concurrent request
    // rotates the session mid-flight, we must not tear down the fresh cookie on
    // our (now-stale) 401 — authenticate(usedCookie) handles that.
    const usedCookie = this.sessionCookie;

    let response: Response;
    try {
      response = await withTimeout(
        this.config.requestTimeoutMs,
        "Keep-alive",
        (signal) =>
          tm1Fetch(url, {
            method: "GET",
            headers: {
              Cookie: this.cookieHeader(usedCookie),
              "User-Agent": USER_AGENT,
              "TM1-SessionContext": USER_AGENT,
              "TM1-Session-Context": USER_AGENT,
            },
            signal,
            dispatcher: getTm1Dispatcher(this.config),
          } as unknown as RequestInit).then(drained),
      );
    } catch (err) {
      if (err instanceof TimeoutError) {
        // Clear the cookie so the next real request re-authenticates up front
        // (via ensureSession) instead of serving the possibly-dead session and
        // eating a 401 round-trip under load. A keep-alive timeout is a strong
        // signal the session is no longer healthy.
        this.logger.error(
          "Keep-alive request timed out; clearing session to force re-auth",
        );
        // A request may have logged in again meanwhile; keep that session.
        if (this.sessionCookie === usedCookie) this.sessionCookie = null;
        return;
      }
      throw err;
    }

    if (response.status === 401) {
      this.logger.warn("Session expired during keep-alive, re-authenticating");
      // Pass the probed cookie so a race that already rotated the session is a
      // no-op here instead of a redundant logout+login (staggered-401 churn).
      await this.authenticate(usedCookie ?? undefined);
      return;
    }

    if (!response.ok) {
      this.logger.error(
        { endpoint: url, status: response.status },
        "Keep-alive request failed",
      );
      throw new Error(
        `Keep-alive failed with status ${response.status}: ${response.statusText}`,
      );
    }

    this.logger.debug("Keep-alive successful");
  }

  /**
   * Ensure an active session exists. If no session cookie is present,
   * authenticate first. Returns the session cookie.
   */
  async ensureSession(): Promise<string> {
    if (this.sessionCookie) {
      return this.sessionCookie;
    }
    // authenticate() dedupes concurrent logins internally (see its doc), so
    // first-auth races and 401 re-auth races share the same in-flight promise.
    return this.authenticate();
  }

  /**
   * Start periodic keep-alive requests at the configured interval.
   */
  startKeepAlive(): void {
    if (this.keepAliveTimer) {
      this.logger.debug("Keep-alive already running");
      return;
    }

    this.logger.info(
      { intervalMs: this.config.keepAliveIntervalMs },
      "Starting keep-alive timer",
    );

    this.keepAliveTimer = setInterval(() => {
      this.keepAlive().catch((err) => {
        this.logger.error({ err }, "Keep-alive error");
      });
    }, this.config.keepAliveIntervalMs);

    // Don't block Node.js from exiting
    if (this.keepAliveTimer.unref) {
      this.keepAliveTimer.unref();
    }
  }

  /**
   * Stop the periodic keep-alive timer.
   */
  stopKeepAlive(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
      this.logger.info("Keep-alive timer stopped");
    }
  }

  /**
   * Check whether a session cookie is currently held.
   */
  isSessionActive(): boolean {
    return this.sessionCookie !== null;
  }

  /**
   * Logout from TM1 by deleting the active session.
   * DELETE /api/v1/ActiveSession
   */
  async logout(): Promise<void> {
    // Shutdown can land while the startup login is still in flight; wait for it
    // so the session it opens is deleted too.
    if (this.authInFlight) await this.authInFlight.catch(() => undefined);
    await this.endSession();
  }

  /**
   * End the held session; no-op without one. Used by logout() and re-auth.
   * POST /api/v1/ActiveSession/tm1.Close — the only call that ends a session.
   * `DELETE /api/v1/ActiveSession` answers 400 "DELETE not supported on this
   * resource!" on 11.8 and 12.5 and leaves the session open.
   */
  private async endSession(): Promise<void> {
    const cookie = this.sessionCookie;
    if (!cookie) {
      return;
    }

    const url = `${this.config.baseUrl}${this.profile.resolveApiPath("/api/v1/ActiveSession/tm1.Close")}`;
    this.logger.info("Logging out from TM1");

    try {
      // Bound the logout request — authenticate() calls endSession() first, so a
      // hung request (slow/unreachable server) would otherwise block re-auth
      // indefinitely. On timeout we still clear the cookie below.
      const response = await withTimeout(
        this.config.requestTimeoutMs,
        "Logout",
        (signal) =>
          tm1Fetch(url, {
            method: "POST",
            body: "{}",
            headers: {
              "Content-Type": "application/json",
              Cookie: this.cookieHeader(cookie),
              "User-Agent": USER_AGENT,
              "TM1-SessionContext": USER_AGENT,
              "TM1-Session-Context": USER_AGENT,
            },
            dispatcher: getTm1Dispatcher(this.config),
            signal,
          } as unknown as RequestInit).then(drained),
      );

      this.sessionCookie = null;
      // A 401 means the session was already gone, which is the goal.
      if (response.ok || response.status === 401) {
        this.logger.info("Logged out from TM1");
      } else {
        this.logger.warn(
          { status: response.status },
          "TM1 refused the logout; the session stays open until it times out",
        );
      }
    } catch (error) {
      this.logger.error({ err: error }, "Error during logout");
      this.sessionCookie = null;
    }
  }

  /** Human-readable auth mode for logging (never logs the credential itself). */
  private authMode(): string {
    if (this.config.version === 12)
      return `v12:${this.config.authMode ?? "s2s"}`;
    if (this.config.camPassport) return "CAMPassport";
    if (this.config.namespace) return "CAMNamespace";
    return "Basic";
  }

  /** The Cookie request header for a session token from ensureSession/authenticate. */
  cookieHeader(cookie: string): string {
    return this.gatewayCookies ? cookie : `TM1SessionId=${cookie}`;
  }

  /**
   * Extract the session from the login's Set-Cookie headers: the bare
   * TM1SessionId value, or — behind a PAW gateway, which sets
   * TM1SessionId_<db> — every cookie the login set (see gatewayCookies).
   */
  private extractSessionCookie(response: Response): string | null {
    const pairs = response.headers
      .getSetCookie()
      .map((c) => c.split(";")[0]?.trim() ?? "")
      .filter((p) => p.includes("="));
    const direct = pairs.find((p) => p.startsWith("TM1SessionId="));
    if (direct) {
      this.gatewayCookies = false;
      return direct.slice("TM1SessionId=".length) || null;
    }
    // PA SaaS sets only paSession; it carries the session on its own.
    if (
      pairs.some(
        (p) => p.startsWith("TM1SessionId_") || p.startsWith("paSession="),
      )
    ) {
      this.gatewayCookies = true;
      return pairs.join("; ");
    }
    return null;
  }
}
