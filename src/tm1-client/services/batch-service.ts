// Batch domain service. Owns the one OData endpoint that is not tied to a TM1
// object type: POST /api/v1/$batch. It folds many independent REST calls into a
// single HTTP round-trip and hands each sub-response back to the caller
// separately.
//
// Verified live (TM1 v11 11.8.02900.8 and v12 / PA Engine 12.5.9):
//   - Only the OData 4.01 **JSON** batch format is accepted. A multipart/mixed
//     body is rejected with 400 "No acceptable mime type specified. $batch
//     produces application/json responses!".
//   - The batch is NOT atomic. `atomicityGroup` is refused outright: 400
//     "$batch implementation DOES NOT support atomicity groups, hence the
//     'atomicityGroup' property MUST NOT be defined".
//   - Continue-on-error is the DEFAULT: with [ok, fail, ok] all three run and
//     both successes are committed; a leading failure does not stop the rest.
//   - The envelope is HTTP 200 even when sub-requests fail; each entry carries
//     its own `status` and error `body`.
//
// That combination is what makes this safe for the bulk paths: partial success
// is the server's native behaviour, so per-item success/failure reporting is
// preserved rather than collapsed into one all-or-nothing result.
//
// Scope: exactly one consumer today — `ElementService.bulkUpsert`
// (`element-service.ts`), which folds the per-element writes of
// tm1_bulk_upsert_elements into one round-trip. It stays a service of its own
// because `$batch` is the one endpoint bound to no TM1 object type, so it
// belongs to no other service by the rule in docs/ARCHITECTURE.md.
//
// There is no fallback for a server without `$batch`: both supported versions
// have it (measured on 11.8 and 12.5), so a refused envelope surfaces as the
// TM1 error it is.
//
// See docs/ARCHITECTURE.md for the layering.
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { classifyHttpError, odataErrorText } from "../http.js";
import type { TM1HttpClient } from "../http.js";

const BATCH_PATH = "/api/v1/$batch";

// Sub-requests per HTTP round-trip. TM1 accepts far larger batches (5000
// element creates succeeded live) but processes them SEQUENTIALLY server-side,
// so a huge batch just builds one very long request: 5000 creates took ~47s,
// well past a normal 30s request timeout, and a timeout mid-batch leaves an
// unknown amount committed. Chunking keeps each round-trip bounded and gives
// natural progress boundaries, while still collapsing ~200 calls into one.
export const BATCH_MAX_REQUESTS = 200;

// Serialized bytes per HTTP round-trip. The request COUNT alone does not bound
// the payload: 200 sub-requests carrying long element names, MDX, or a
// Components list are easily megabytes, and the request counter is still
// happily under its cap when the body hits a hard limit somewhere on the way.
// The limit that bites first is almost never TM1's — it is whatever sits in
// front of it: nginx caps request bodies at 1 MiB by default
// (`client_max_body_size 1m`), and that is the smallest default in the usual
// deployment shapes. A body over the limit comes back 400/413 and fails the
// whole chunk. Budget 1_000_000 bytes: just under that 1 MiB floor, leaving ~48 KB of
// headroom for request headers, the auth cookie and the envelope itself. Big
// enough that ordinary bulk work (a 200-element create batch is ~25 KB) never
// notices it, small enough to keep the pathological payload off the wire.
export const BATCH_MAX_PAYLOAD_BYTES = 1_000_000;

// A batch performs N operations in one HTTP call, so the per-call default
// timeout is the wrong budget for it. Scale with the chunk size instead.
const BATCH_TIMEOUT_BASE_MS = 30_000;
const BATCH_TIMEOUT_PER_REQUEST_MS = 200;

export interface BatchRequest {
  /** Caller-chosen correlation id. Must be unique within one execute() call. */
  id: string;
  method: "GET" | "POST" | "PATCH" | "DELETE";
  /** Same `/api/v1/...` form the other services use; rerooted for v12 by the profile. */
  path: string;
  body?: unknown;
}

export type BatchSubResult =
  | { id: string; status: number; ok: true; body: unknown }
  | { id: string; status: number; ok: false; error: TM1Error };

interface RawSubResponse {
  id?: unknown;
  status?: unknown;
  body?: unknown;
}

/**
 * Pull TM1's human-readable error text out of a sub-response body.
 *
 * Mirrors `handleResponse`'s extraction in http.ts — INCLUDING its final
 * raw-body fallback. That fallback is load-bearing, not cosmetic: callers
 * classify by message text (e.g. `isAlreadyExists` substring-matches
 * "already exists"), so returning `undefined` for a body that does not nest
 * under `error.message` would downgrade a recognisable error into a generic
 * "TM1 API error (HTTP 400)" and break bulk upsert's idempotency.
 */
function extractErrorDetails(body: unknown): string | undefined {
  if (body === null || body === undefined) return undefined;
  if (typeof body === "string") return body || undefined;
  if (typeof body !== "object") return String(body);
  const text = odataErrorText(body);
  if (text !== undefined) return text;
  // Unrecognised shape — hand back the raw body text, as http.ts does.
  try {
    return JSON.stringify(body) || undefined;
  } catch {
    return undefined;
  }
}

function toRelativeUrl(path: string): string {
  return path.replace(/^\/api\/v1\//, "");
}

/**
 * One sub-request already in its wire shape, plus what it costs on the wire.
 *
 * Built once per `execute()` call and carried through chunking into the
 * payload, so the same object is never serialized twice for measuring and then
 * again for sending.
 */
interface PreparedSubRequest {
  /** The caller's request, kept for id/endpoint correlation of the response. */
  readonly request: BatchRequest;
  /** Exactly the object that goes into the `requests` array. */
  readonly sub: Record<string, unknown>;
  /** UTF-8 byte cost of `sub` inside the envelope, incl. its separating comma. */
  readonly bytes: number;
}

function prepare(request: BatchRequest): PreparedSubRequest {
  const sub: Record<string, unknown> = {
    id: request.id,
    method: request.method,
    // Sub-request URLs are relative to the batch endpoint's service root.
    // Callers pass the same absolute `/api/v1/...` path they would give
    // http.request(), so strip that prefix here — for v12 the profile
    // reroots the `$batch` URL itself, and the relative sub-URL rides along.
    url: toRelativeUrl(request.path),
    ...(request.body === undefined
      ? {}
      : {
          headers: { "Content-Type": "application/json" },
          body: request.body,
        }),
  };
  // Measure what actually goes on the wire — the whole sub-object, not just
  // the raw body — and in BYTES: an element name in umlauts or CJK costs two
  // to three times its `String.length`.
  return {
    request,
    sub,
    bytes: Buffer.byteLength(JSON.stringify(sub), "utf8") + 1,
  };
}

/**
 * Split prepared sub-requests into chunks bounded by BOTH caps: a chunk closes
 * when one more sub-request would push it past the request count OR past the
 * serialized byte budget.
 *
 * A sub-request larger than the entire budget still goes out — alone, in its
 * own chunk. Dropping it would silently lose a write, and refusing to place it
 * would spin forever; the `chunk.length > 0` guard is what buys both.
 */
function chunkRequests(prepared: PreparedSubRequest[]): PreparedSubRequest[][] {
  const chunks: PreparedSubRequest[][] = [];
  let chunk: PreparedSubRequest[] = [];
  let bytes = 0;
  for (const item of prepared) {
    if (
      chunk.length > 0 &&
      (chunk.length >= BATCH_MAX_REQUESTS ||
        bytes + item.bytes > BATCH_MAX_PAYLOAD_BYTES)
    ) {
      chunks.push(chunk);
      chunk = [];
      bytes = 0;
    }
    chunk.push(item);
    bytes += item.bytes;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

export class BatchService {
  constructor(private readonly http: TM1HttpClient) {}

  /**
   * Run `requests` in as few round-trips as possible and return one result per
   * request, in the order given.
   *
   * A failing sub-request is DATA, not an exception: it comes back as
   * `{ok:false, error}` so the caller can report partial success. Only a
   * whole-envelope failure throws, as the TM1Error the envelope got.
   *
   * POST /api/v1/$batch
   */
  async execute(requests: BatchRequest[]): Promise<BatchSubResult[]> {
    if (requests.length === 0) return [];

    const results: BatchSubResult[] = [];
    // Chunks stay SERIAL. These are mutations: overlapping envelopes would make
    // "how much committed before the failure" unanswerable, and TM1 processes a
    // batch sequentially server-side anyway, so there is nothing to win.
    for (const chunk of chunkRequests(requests.map(prepare))) {
      results.push(...(await this.executeChunk(chunk)));
    }
    return results;
  }

  private async executeChunk(
    chunk: PreparedSubRequest[],
  ): Promise<BatchSubResult[]> {
    // Sub-objects were built (and measured) once during chunking.
    const payload = { requests: chunk.map((c) => c.sub) };

    const envelope = await this.http.request<unknown>(
      "POST",
      BATCH_PATH,
      payload,
      {
        timeoutMs:
          BATCH_TIMEOUT_BASE_MS + chunk.length * BATCH_TIMEOUT_PER_REQUEST_MS,
      },
    );
    const responses = (envelope as { responses?: unknown } | null)?.responses;
    if (!Array.isArray(responses)) {
      // 200 but not an OData batch envelope — a proxy or a look-alike endpoint.
      throw new TM1Error({
        code: TM1ErrorCode.TM1_ERROR,
        message: `TM1 $batch returned a 200 response without a "responses" array`,
        endpoint: BATCH_PATH,
      });
    }

    // OData does not promise response order, so correlate by id.
    const byId = new Map<string, RawSubResponse>();
    for (const raw of responses as RawSubResponse[]) {
      if (raw && raw.id !== undefined) byId.set(String(raw.id), raw);
    }

    return chunk.map(({ request: req }): BatchSubResult => {
      const raw = byId.get(req.id);
      if (!raw) {
        return {
          id: req.id,
          status: 0,
          ok: false,
          error: new TM1Error({
            code: TM1ErrorCode.TM1_ERROR,
            message: `TM1 $batch returned no response for request id "${req.id}"`,
            endpoint: req.path,
          }),
        };
      }
      const status = typeof raw.status === "number" ? raw.status : 0;
      if (status >= 200 && status < 300) {
        return { id: req.id, status, ok: true, body: raw.body };
      }
      return {
        id: req.id,
        status,
        ok: false,
        error: classifyHttpError(
          status,
          req.path,
          extractErrorDetails(raw.body),
        ),
      };
    });
  }
}
