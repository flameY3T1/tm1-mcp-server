# Architecture

This document describes the layering of `tm1-mcp-server`. It is the source of
truth for any contributor adding TM1 calls or new tools.

## Layers

```
┌──────────────────────────────────────────────┐
│  src/index.ts            MCP server + wiring │  stdio + Streamable HTTP
│  - registers tools, prompts, resources        │  TM1_MODE gate (see below)
└──────────────────────┬───────────────────────┘
                       │ tools call
                       ▼
┌──────────────────────────────────────────────┐
│  src/tools/**            MCP tool surface     │  114 tools, one file each
│  (Zod schemas, MCP envelopes, validation)     │  (+ prompts, resources)
└──────────────────────┬───────────────────────┘
                       │ uses
                       ▼
┌──────────────────────────────────────────────┐
│  src/tm1-client.ts       TM1Client facade     │  connection lifecycle only
│  - readonly cubes:     CubeService            │  (connect / disconnect)
│  - readonly dimensions:DimensionService …     │  everything else delegated
│  - 13 domain services (see below)             │  to a service
└──────────────────────┬───────────────────────┘
                       │ delegates to
                       ▼
┌──────────────────────────────────────────────┐
│  src/tm1-client/services/                     │  domain-scoped REST wrappers
│  - cube-service.ts                            │  (TM1py-style — see below)
│  - dimension-service.ts                       │
│  - process-service.ts                         │
│  - cell-service.ts                            │
│  - …                                          │
└──────────────────────┬───────────────────────┘
                       │ uses
                       ▼
┌──────────────────────────────────────────────┐
│  src/tm1-client/http.ts     TM1HttpClient     │  transport
│  - request<T>() / requestRaw()                │  auth, retry, error mapping
│  - executeRequest() (private)                 │
└──────────────────────┬───────────────────────┘
                       │ uses
                       ▼
┌──────────────────────────────────────────────┐
│  src/session-manager.ts                       │  cookie auth + keepalive
│  src/tm1-client/dispatcher.ts                 │  undici TLS dispatcher
└──────────────────────────────────────────────┘

        ┌──────────────────────────────────────┐
        │  src/schemas/                        │  imported by BOTH the tool
        │  canonical Zod wire shapes           │  layer and the client; imports
        │  (types = z.infer of them)           │  neither. See below.
        └──────────────────────────────────────┘
```

## One definition per wire shape

A shape both layers need — `Thread`, `Cube`, `DataSource`, the log entries —
lives exactly once, as a Zod object under `src/schemas/`, and its TypeScript
type is `z.infer` of that object. `src/types.ts` re-exports the derived types;
`src/tools/schemas/items-*.ts` re-export the schemas, deriving a projection
where the published payload is a relaxed version of the canonical one
(`CubeItemSchema = CubeSchema.partial({ dimensions: true })`).

This replaced a hand-kept interface and a hand-kept Zod object per shape, with
nothing linking them: `lockType` and `oDBCConnection` both sat in the read shape
for months without ever being on the wire, and removing each meant finding two
unrelated files. `src/schemas/` must not import from `src/tools/`,
`src/tm1-client/` or `src/types.ts` — `tests/unit/schema-single-source.test.ts`
enforces that, and fails when a new interface starts duplicating a tool schema.

## Transports and the readonly/readwrite gate

`src/index.ts` is the entry point. It builds one `McpServer`, registers the
tools/prompts/resources, and connects it to a transport:

| Transport           | When                               | Notes                                                     |
| ------------------- | ---------------------------------- | --------------------------------------------------------- |
| **stdio** (default) | local Claude Code / Claude Desktop | `StdioServerTransport`                                    |
| **Streamable HTTP** | `TM1_MCP_TRANSPORT=http`           | stateless JSON, single `POST /mcp`, optional bearer token |

Tool registration is gated by `config.mode` (env `TM1_MODE`):

- **`readonly` (default)** — write and destructive tools are never registered,
  so the server cannot mutate or delete anything.
- **`readwrite`** — the full lifecycle (cell writes, cube/dimension/process
  deletion, TI execution) is registered. Opt in explicitly.

Each tool declares its mutating nature via `src/tools/with-annotations.ts`
(`readOnlyHint` / `destructiveHint`); the gate in `index.ts` uses that to decide
what to register.

## Service-class pattern (TM1py-style)

Each domain owns one service class under `src/tm1-client/services/`. The
class holds a single `TM1HttpClient` reference and exposes domain methods
as plain async functions. The pattern follows TM1py's `RestService` +
domain services (`CubeService`, `DimensionService`, `ProcessService`, …).

The 14 services wired into `TM1Client`: `batch`, `cubes`, `dimensions`,
`hierarchies`, `cells`, `views`, `subsets`, `elements`, `processes`, `chores`,
`security`, `server`, `monitoring`, `files`.

`batch` is the one service not scoped to a TM1 object type: it owns the OData
`$batch` endpoint, so other services can fold many independent calls into one
round-trip. Its sub-requests are **not** atomic (TM1 rejects `atomicityGroup`
outright) and continue-on-error is the server default, so it reports each
sub-request's outcome separately rather than collapsing them — callers keep
their partial-success semantics. There is no fallback for a server without
`$batch`: both supported versions have it (measured on 11.8 and 12.5), so a
refused envelope surfaces as the TM1 error it is. v12 runs the sub-requests of
one envelope in any order, so nothing order-sensitive goes through it:
`ElementService.bulkUpsert` creates with one atomic Elements POST instead.

### Authoring a new service

```ts
// src/tm1-client/services/cube-service.ts
import type { TM1HttpClient } from "../http.js";

export class CubeService {
  constructor(private readonly http: TM1HttpClient) {}

  async list(opts?: { … }): Promise<Cube[]> {
    const response = await this.http.request<…>("GET", "/api/v1/Cubes?…");
    return response.value.map(…);
  }
}
```

Key conventions:

| Concern            | Convention                                                      |
| ------------------ | --------------------------------------------------------------- |
| Constructor        | `constructor(private readonly http: TM1HttpClient)`             |
| Method names       | Domain-scoped — `list()`, not `listCubes()`. Prefix is implicit |
| Long-running calls | Accept `opts?: { timeoutMs?: number }` and pass to `request()`  |
| Logging            | Use `this.http.logger` for warnings only — keep services quiet  |
| Version branches   | `if (this.http.version === 11)` — numeric major, not string     |
| Helpers            | Private methods on the service (e.g. `clearViaTI`)              |
| State              | None by default; only cached capability verdicts (see below)    |

**The one kind of state a service may hold** is a verdict about what _this_
connection supports, cached so it is probed once rather than once per call.
`ProcessService.callgraphShape` (which OData query shape does it answer?) uses
a tri-state `T | null`, where `null` means "not probed yet". It drops the
verdict when a call that relied on it fails, so a genuinely changed server is
re-probed instead of being pinned to a stale answer.

### Wiring a service into TM1Client

```ts
// src/tm1-client.ts
export class TM1Client {
  private readonly http: TM1HttpClient;
  readonly cubes: CubeService;

  constructor(config, sessionManager, logger) {
    this.http = new TM1HttpClient(config, sessionManager, logger);
    this.cubes = new CubeService(this.http);
  }
}
```

`TM1Client` **holds** the transport (`private readonly http`) rather than
extending it. That is a load-bearing type boundary: because `TM1Client` does
not `extend TM1HttpClient`, its public type does **not** expose
`request()/requestRaw()/requestBinary()`, so a tool typed on `TM1Client`
cannot call raw REST — that is a `tsc` compile error, not merely a
`lint:no-flat-api` failure. Services that legitimately need transport receive
`this.http` explicitly (`new CubeService(this.http)`), so they see the HTTP
surface while tools never do.

**Init order is load-bearing where one service depends on another.**
`ElementService` takes `CellService` and `BatchService`
(`new ElementService(this.http, this.cells, this.batch)`), so both must be
assigned first. TypeScript types the fields as defined and will _not_ catch a
reorder that leaves one `undefined` at construction time, so the constructor
asserts both before wiring `elements`. Keep dependency-bearing services after
the ones they consume, or the assert throws.

`TM1Client` holds **no** flat pass-through methods. Tools always reach TM1
through a service (`client.cubes.list()`, `client.processes.execute()`, …).
The `lint:no-flat-api` CI gate fails the build if a flat-client TM1 call is
reintroduced.

The same gate also forbids tools under `src/tools/**` from calling the raw
transport (`.request()` / `.requestRaw()` / `.requestBinary()`) directly.
Hand-rolling OData in a tool bypasses the service layer and reimplements
paging, OData-quote escaping, and version branches that belong in a service.
If a tool needs a call no service exposes yet, add the method to the relevant
service (e.g. `ElementService.scanElementNames`) and call that.

## Why service-composition instead of mixins or inheritance

| Pattern                 | Pro                              | Con                                      |
| ----------------------- | -------------------------------- | ---------------------------------------- |
| Inheritance chain       | Zero call-site diff              | 7-deep extends becomes opaque            |
| TS function-mixins      | Zero call-site diff              | Method-name collision risk, hard to mock |
| **Service-composition** | TM1py-parity, sharp domain edges | One-time call-site migration cost        |

The service-composition path was chosen because:

1. The MCP server is targeted as a long-lived standard (multi-team,
   multi-year). Long-term DX wins beat short-term migration cost.
2. TM1py's API (`tm1.cubes.get()`, `tm1.processes.execute()`) is well
   known to TM1 developers — same mental model = lower onboarding cost.
3. Services are independently mockable (`vi.spyOn(client.cubes, …)`),
   isolating tests from unrelated domains.
4. Adding a new domain is a new file plus a constructor line; no
   existing file needs to be touched.
