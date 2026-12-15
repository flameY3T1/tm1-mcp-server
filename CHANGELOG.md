# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [8.0.1] - 2026-12-15

### Fixed

- **Installing the package no longer pulls in the development tools.** The published
  `npm-shrinkwrap.json` was the full dev lockfile, and npm installs every entry of a dependency's
  shrinkwrap, so installing 8.0.0 downloaded 814 MB (TypeScript, Vitest, ESLint, Prettier, tsx and
  esbuild binaries for every platform). The package now ships a runtime-only shrinkwrap: 37 MB,
  113 packages. Ported from the ffschrattenecker fork.
- **`tm1_upsert_process`, `tm1_import_pro_file`, `tm1_install_pro_bundle` and
  `tm1_import_process_from_git` are marked destructive.** They replace an existing process's code,
  parameters and data source, so clients that ask before destructive calls now ask for these too.

## [8.0.0] - 2026-12-14

### Changed

- **`tm1_audit_naming` makes fewer and parallel requests.** The `processVariables` scope reads the
  variables of all processes in one request instead of one per process, the `subsets` and `views`
  scopes read all names in one request each, and the per-hierarchy element scans run four at a time
  instead of one after the other. Results are unchanged.
- **`tm1_list_dimensions` with `includeElementStats` lets the server count.** It listed every element
  of every hierarchy with its type and level (218 MB on a 340-dimension model); it now asks for the
  per-type element counts and the level count, three small requests in parallel. The figures are
  identical to the old ones on both test servers.
- **`tm1_trace_data_flow` with `resolveDatasourceMembership` fetches less, and in parallel.** A view
  or subset read by several processes is fetched once, up to eight at a time, instead of once per
  process one after the other. Sources that cannot hold the asked-for dimension are skipped: views on
  cubes without it and subsets of other dimensions. Those no longer count as unfetchable objects,
  and a whole-MDX view on such a cube no longer shows up as a computed selector for the dimension.
- **The `tm1://server/state` resource is cheaper to keep fresh.** Its object counts come from the
  server (`$count`) instead of five full listings, and a subscribed client is notified once per burst
  of changes instead of once per request. MDX reads and cell writes, which cannot change the counts,
  no longer notify at all.
- **Running a process or chore keeps the analysis index.** `tm1_analyze_callgraph`,
  `tm1_analyze_object_usage`, `tm1_analyze_chore_graph` and `tm1_trace_data_flow` share an index of
  process code, chore definitions and cube rules that every write used to discard; executing a
  process, a chore or a view no longer does. Deploying (creating or patching processes, rules,
  chores) still does. TI that rewrites code or rules itself is not seen: call
  `tm1_invalidate_callgraph_cache` after such a run.
- **`tm1_search_code` with `tabs` fetches only those procedures.** A search of one tab used to load
  all four from every process.
- **`tm1_audit_feeders` reads only the consolidated elements of a fed dimension.** The
  `feeder_to_consolidated` check loaded every element with its type; it now lets the server filter
  to `Type eq 3`, so a large dimension costs its consolidations, not its leaves.
- **`tm1_analyze_chore_graph` reports `unresolvedCalls` per node**, as `tm1_analyze_callgraph`
  already did: calls whose target process could not be resolved statically, with the snippet masked
  like the rest. Both tools now share one serializer, so their secret masking cannot drift apart.
- **Writing a process is one request, applied whole or not at all.** `tm1_upsert_process`,
  `tm1_import_pro_file`, `tm1_import_process_from_git` and `tm1_install_pro_bundle` wrote code,
  parameters, variables, datasource and the Architect settings in up to five PATCHes, so a failure
  in a later one left the new code next to the old variables. They now send one PATCH, which TM1
  applies whole or rejects whole (measured on 11.8 and 12.5). Only a process the call created can
  stay behind empty. Installing a new process from a `.pro` file takes three requests instead of
  seven.
- **BREAKING: `tm1_upsert_process` reports the requests it made in `appliedSteps`.** The field listed
  `updateProcessCode`, `updateProcessParameters`, `updateProcessVariables`,
  `updateProcessDataSource` and `updateSecurityAccess`, one name per part written. It now holds
  `createProcess`, `updateProcess` and `compileProcess` as they happen, and the new `updatedParts`
  names what the update carried: `code`, `parameters`, `variables`, `variablesUIData`,
  `dataSource`, `hasSecurityAccess`. A client that checked `appliedSteps` for one of the old names
  reads `updatedParts` instead.
- **`tm1_upload_file` into the Applications tree no longer walks the path twice.** After creating
  the document it lists the folder once to learn its ID; replacing a document needs no extra request.

### Added

- **`tm1_search_file_content` searches inside the Excel workbooks on the server.** It walks a folder
  recursively, reads every `.xlsx`/`.xlsm` in memory and returns only the matching cells: file,
  sheet, cell, formula and cached value. Nothing is written to disk and no bytes pass through the
  conversation, and it stops reading workbooks once `maxMatches` cells are found (50 by default).
  `groupBy: "file"` returns one row per workbook with its number of hits instead, and `path` also
  takes a single workbook, so a broad pattern is narrowed in two steps. Formulas read as
  Excel shows them, without the `_xll.` prefix stored for add-in functions. For a formula it also looks up the values of the single cells and defined names it
  refers to, so `DBRW(pCube,$B$1,…)` is found when `pCube` or `$B$1` holds the search text. These
  are the values Excel stored at the last save; nothing is recalculated, and ranges, `INDIRECT`
  and references into other workbooks stay unresolved. A copied formula is reported once, on its
  first cell, with the range it covers. Legacy `.xls`, `.xlsb` and encrypted workbooks are listed
  under `skipped`. `scope: "formulaText"` matches the formula text alone, without the values it
  refers to. A defined name that matches by its name or its definition is a hit of its own
  (`field: "definedName"`, the name in `cell`, the definition in `formula`). Backup copies written
  by `tm1_replace_in_workbook` are not searched. Works in both containers;
  `container: "applications"` is the tree PAW and PAfE upload to.
- **`tm1_replace_in_workbook` finds and replaces text in the cells of one workbook on the server.**
  Formulas, constant values or both; plain text or regex; `wholeCell` keeps `1000` from hitting
  `10000`, and a number is only ever replaced as a whole. `replacements` takes several find/replace pairs, applied in order and written once. A
  dry run is the default and lists the first 50 cells with their old and new text, with the total and a
  count per kind (`changesByKind`). A constant whose new text starts with `=` becomes a formula, as
  when typed into Excel. Writing needs
  `dryRun: false` and `confirm` set to the target name. `saveAs` writes a new file with the same extension
  and refuses an existing name. Without it, the original is replaced after a backup copy
  (`<name>.backup-<UTC timestamp>.<ext>`); an existing backup of that name is never overwritten.
  Formulas are matched as Excel shows them, without `_xll.`; on write the prefix goes back on every
  PAfE function (`TM1USER`, `DBRW`, `TM1PRIMARYDBNAME`, …) and on add-in functions the cell already
  used, so nothing turns into `#NAME?`. A shared string is changed only when a cell uses it. Only
  the changed sheets and the shared-string table are rewritten. Every
  other part of the file, macros included, stays byte for byte, and Excel recalculates on open. The
  upload is read back and compared by SHA-256. Defined names, data validation, charts and comments
  are not searched. A changed header of an Excel table renames its table column, and every
  structured reference to it (`Sales[Region]`, `[@Region]`, in cells, defined names, calculated
  columns and the totals row) follows, as when the header is changed in Excel. These formula
  changes are listed with the note "follows the renamed table column", whatever `scope` says. An
  empty or duplicate column name is refused.
- **Both workbook tools also reach the settings of PAfE action buttons.** PAfE keeps them outside
  the cells, as a JSON list per sheet (`TM1Actions`), so a server name, process, parameter or target
  workbook set on a button was invisible to a cell search. With `scope` `values` or `both`,
  `tm1_search_file_content` now returns each matching setting with the button's caption in `cell`
  and the setting in the new `field` (for example `TiAction.ServerName`), and
  `tm1_replace_in_workbook` replaces it, reported as `kind: "button"`. A button without a caption
  is named by the cell under its top-left corner, and a replaced setting of a button that no shape
  on the sheet calls carries a note. `scope: "buttons"` in `tm1_replace_in_workbook`
  replaces button settings only and leaves a cell with the same text alone. Only the button list is
  rewritten, in PAfE's own encoding; the IDs the button shapes call are never changed, and a list
  the tool could not write back unchanged is refused rather than reformatted. When the server
  name of a TI button is replaced by a reference (`=Name`), its use-reference switch
  (`TiAction.UserReferenceForServerName`) is turned on and listed as a change.
- **`tm1_get_server_info` reports the version of this MCP server** in `mcpServerVersion`.
- **`tm1_trace_data_flow` follows a datasource the Prolog sets.** It read only the stored datasource,
  so a process that assigns `DataSourceType`, `DatasourceNameForServer` and `DatasourceCubeview` in
  its Prolog was invisible as a reader of that cube (45 of 200 processes on a test server do this,
  most of Bedrock among them). Constant values, also built through local variables and `|` and
  across continued lines, now count as the process's datasource, in the cube flow and in element
  tracing, and are marked `datasourceSetInCode`. A value from a parameter or a computed expression,
  and any assignment under `IF` or `WHILE`, which leaves the stored datasource possible, is listed
  in the new `unresolvedDatasources`, with process, variable and every variant it is assigned,
  rather than guessed from a default. Only entries that can concern the trace are listed: a view whose cube is
  open or is the traced cube, and for an element trace a subset whose dimension is open or traced.
  View and subset datasources that could not be read are now named in
  `element.datasourceFetchErrors` instead of only counted.
- **`tm1_bulk_upsert_elements` checks type changes before it writes anything, and offers a dry
  run.** Measured on 11.8 and 12.5: an element under a consolidation turning String is refused by
  v12 only after the new elements of the same call were created, and accepted by v11 into a String
  child that TM1 refuses to build any other way; a consolidation with children turning Numeric or
  String loses its children silently on both. Both are now refused up front, the second unless
  `allowStructureLoss: true`; a change whose check cannot read the element is refused too. `dryRun: true` runs every check and returns the plan without
  writing: elements to create and update, type changes, and which children each existing
  consolidation would gain or lose. Every type change discards the element's cell values, also from
  String; the warning now says so.

### Fixed

- **`npm pack` works on Windows.** The `prepack` script removed `dist` with `rm -rf`, which `cmd`
  does not know; it now uses Node.
- **`tm1_write_cells` recognises a consolidated coordinate in any spelling.** The pre-check asked TM1
  for consolidations with `Name eq`, which compares exactly, while TM1 resolves a cell address without
  case and spaces: `personnelcost` passed the check and the write went out. The check now compares
  the way TM1 does (measured on 11.8 and 12.5, no slower).
- **`tm1_search_elements` finds String attributes named in any spelling.** An attribute in
  `attributes` had to match the stored name exactly, so `city` skipped `City` without a word. Names
  now match as TM1 matches them, ignoring case and spaces.
- **A process datasource read back with `tm1_get_process` no longer overwrites the stored ODBC
  password.** The read masks the password as `***`, and the tool invites feeding the result back into
  `tm1_upsert_process`; that write stored the mask as the new password. A password equal to the mask
  is now left out of the write, so the server keeps the stored one.
- **A keep-alive that timed out no longer throws away a fresh session.** When a tool call logged in
  again while the keep-alive probe was still waiting, the probe's timeout cleared the new session
  cookie: the session stayed open on the server and the next call logged in once more. Only the
  cookie the probe checked is cleared now.
- **`tm1_delete_file` refuses a v12 entry it cannot tell from a folder.** It recognises a folder by the
  `@odata.type` in TM1's answer; an answer without it was deleted at once, and a folder with it
  everything inside. Such an entry is now refused. An entry added to a folder between the emptiness
  check and the delete is still deleted with it: TM1 has no conditional folder delete.
- **`tm1_bulk_upsert_elements` writes a repeated name once, as its last entry.** Every entry of a
  repeated name got its own type change and its own Components write, sent in one `$batch` that v12
  runs in any order, so the name could end with an earlier entry's type or children. A repeated
  name now ends with the type of its last entry and the components of its last entry that lists
  any.
- **`tm1_bulk_upsert_elements` keeps the list order on v12, and creates far faster.** It created
  elements in one `$batch`, which v11 runs in payload order and v12 in any order (measured on 12.5:
  8 leaves and a total came out as `e4 e6 e2 … Total e8`). The order TM1 keeps is the element
  `Index`, which its own default member and input-order sorting follow. Elements are now created
  with one POST of an `Elements` array, which keeps the order on both versions and is atomic: one
  refused entry creates nothing, where the batch left the entries before it in place. When some
  names exist, the names and types are read once and only the missing elements are posted; the
  per-element type probe is gone. 400 new elements: 9.5 s to 41 ms on v12, 736 ms to 10 ms on
  v11. The per-request fallback for a server without `$batch` is gone: both supported versions
  have it, and a refused envelope now surfaces as the TM1 error instead of silently re-running
  the writes one by one.
- **`tm1_trace_data_flow` reads subset datasources on an alternate hierarchy.** TM1 names such a
  source `Dim:Hier`. Element tracing used that whole name as dimension and hierarchy, so the subset
  could not be read and a process reading an element through it was missing from the result. The
  name is now split before it is compared and before the subset is read.
- **`tm1_bulk_upsert_elements` checks the components before it writes anything.** TM1 refuses a
  component that does not exist, a String component and an element in its own subtree only in the
  components step, after the consolidations ahead of it were already rebuilt (measured on 11.8 and
  12.5; on v12 which entry of a cycle fails is random). Those cases now stop the call with
  `VALIDATION_ERROR` and every problem named, before an element is created or changed. Only a child
  outside the list costs a read of the hierarchy. A cycle through existing edges that the call does
  not replace is still left to TM1.
- **`tm1_resolve_default_members` no longer calls every default member `defined`, and reports its
  real level.** The tool expected `DefaultMember` to answer 404 when none is maintained. TM1 answers
  with its own pick instead (measured on 11.8 and 12.5), so the tool labelled each hierarchy
  `source: "defined"`, `confidence: "high"`, and the level was always 0, because `Level` is a
  navigation property there. The name is still the member TM1 uses. `defined` now needs the stored
  default (`}HierarchyProperties` on v11, `DefaultMemberName` on v12) to be the one in effect.
  Otherwise the result says `single_root` or `first_root` with `alternatives.roots`, and a stored
  name that TM1 does not apply (element deleted, hierarchy not refreshed) is named in `warning`.
  Unset, TM1 takes the first parentless element in insertion order. When that is a stray leaf
  beside consolidated roots, or the hierarchy is flat (`index_1`), the confidence is `low`, and
  `alternatives.roots` lists the highest levels first.
- **Timeout hints on v12 no longer point at `tm1_list_threads`.** That tool is registered only on
  v11; v12 has `tm1_list_jobs` and `tm1_cancel_job`. The `LOCK_TIMEOUT` hint of a plain request now
  names the tools of the connected version, the generic `LOCK_TIMEOUT` hint names both, and the
  `tm1_health_check` prompt lists both variants.
- **A failed read of the `files` container on v12 no longer comes back as an empty result.** The file
  tools tried `Contents('Files')` and, on most errors, fell back to `Contents('Blobs')`. v12 answers
  `Blobs` with an empty 200 although it does not list it, so a permission error on `Files` showed up as
  an empty `tm1_list_files` or `tm1_search_files` result. The root is now chosen by version (`Files` on
  v12, `Blobs` on v11, as both servers list them), so the real error is returned. On v11 this also
  saves the 404 that every file call spent on `Files` first.
- **`tm1_analyze_callgraph` counts every process.** The index listed only processes that declare
  parameters, so the global ranking reported `totalProcessesIndexed` 20 where the server has 107, and
  a call graph from a process without parameters and without calls answered "not found in index".
- **`tm1_install_pro_bundle` deploys a file the way `tm1_import_pro_file` does.** It skipped empty
  parameter and variable lists and a `None` source, so updating a process with a file that no longer
  had them left the old ones on the server. It also never wrote the column layout
  (`VariablesUIData`), the Architect action settings (`UIData`) or `HasSecurityAccess`. The three
  file deploy tools now share one sequence. In the bundle, a name that differs only in case from the
  installed process counts as the same process, as TM1 does, and a mode error keeps the process name
  in its result. Checked live on 11.8 and 12.5: every process on both test servers and 90 Bedrock
  files read back unchanged after create and update.
- **Requests that v12 throttles are sent again.** v12 answers a burst of requests with HTTP 429
  (about 120 at once on the test server; v11 never does), without `Retry-After`, and does not apply
  the refused request: of 300 parallel creates, exactly the ones answered 201 existed afterwards.
  Every tool surfaced this as a generic error, so a large export or bundle broke off part way. The
  transport now waits and retries up to five times (250 ms doubling, about 8 s, any method), and
  names the cause if it still fails. 400 parallel reads on v12 now all succeed; before, 282 failed.
- **Two variables on one position are rejected.** TM1 stores them without complaint and both then
  read the same column, so the column meant for the second is lost silently (measured on 11.8 and
  12.5). `tm1_upsert_process`, `tm1_check_process_code` and `tm1_import_process_from_git` now refuse
  such a list and name the variable. Gaps stay valid: a column set to Ignore carries no variable.
  The input schemas for parameters, variables and data sources are now derived from one definition;
  `tm1_check_process_code` and the git import also refuse position 0, which TM1 answers with 400.
- **A credential in a tool's own error result is masked.** TM1 quotes the source text in a syntax
  error, so `tm1_check_process_code` and the import preflights returned a line such as
  `'PWD=…'` as written. Errors a tool throws were masked already; the ones it returns now pass the
  same net. Checked on 11.8 and 12.5.
- **`tm1_audit_complexity` reads a tab with a `#` inside a continued string.** `sP = 'a#' |` with
  the rest on the next line was read as two statements, so the whole tab failed to parse: it was
  reported with `parseError`, no branches or nesting, and no lint findings. TI knows `#` only at
  the start of a line (11.8 and 12.5 both refuse `x = 1; # note`).

### Security

- `cross-spawn` raised to 7.1.2 in `npm-shrinkwrap.json` (GHSA-ghv9-86vm-4v8m, command injection on
  Windows when spawning batch files). It comes in through the MCP SDK, which uses it only in its
  stdio client; this server never spawns a process with it. 7.0.0 ships 7.0.6 pinned by its
  shrinkwrap, so only a new release clears the alert.

## [7.0.0] - 2026-11-18

### Changed

- **BREAKING: `tm1_upload_file` no longer replaces an existing Applications document by default.**
  With `container: "applications"` an upload onto a document that is already there is refused with
  `CONFLICT`; pass `overwrite: true` to replace it. The `files` container replaces as before.
- **BREAKING: `tm1_sample_cells` with `includeStrings` no longer scans tuple by tuple.** It used a `<> ""`
  `FILTER`, which costs time for every tuple of the unpinned dimensions whether it matches or not
  (51 s for 16 million tuples on 11.8) and is not shortened by `maxCells`. It now uses `NONEMPTY`,
  which returned the same rows in milliseconds for stored and for fed rule-calculated strings in
  every comparison on 11.8 and v12. The one case only the old scan found was a rule-calculated
  string without a feeder, on v11: zero suppression skips unfed cells by design, as it does for
  numbers, so that is a feeder to fix (`tm1_check_feeders`) and no longer something a sample shows.
- **A timed-out MDX or view read is cancelled on the server.** TM1 finishes a request it has
  received whatever the client does: a query that ran into the client timeout kept its thread busy
  (observed: 30 minutes, blocking a process behind it). The cellset reads and view executions behind
  `tm1_execute_mdx`, `tm1_sample_cells`, `tm1_get_view`, `tm1_compare_sandbox`,
  `tm1_get_cube_stats`, `tm1_trace_data_flow` and the attribute-value reads now run as an asynchronous
  operation (`Prefer: respond-async`) and are cancelled when they time out or the client aborts.
  Single-cell reads (`tm1_get_cell_value`) run as before. The `LOCK_TIMEOUT` error gains `cancelled: true|false`. 11.8
  stops the work within milliseconds; v12 accepts the cancel but may still run a scan to its end,
  and the hint says so. Each of these reads costs two extra round trips.

### Added

- **`tm1_create_folder` creates a folder, and `tm1_delete_file` removes an empty one.** Until now no
  tool could, so an upload with `container: "applications"` depended on a folder made in Architect
  or PAW — and v11 takes no document directly under the root. With `container: "applications"` it
  works on v11 and v12; with `container: "files"` on v12 only, because v11 keeps that container
  flat. One level per call, the parent must exist; a folder that is already there is reported with
  `created: false`. There is no rename: TM1 refuses `PATCH` on a folder and on a file in both containers, on v11
  and v12.
- **Binary files without the bytes in the conversation.** `tm1_upload_file` takes `sourcePath` (a
  file on the MCP host, sent byte-for-byte) as an alternative to `content`, and
  `tm1_get_file_content` takes `writeToFile`, which saves the whole file untruncated and answers
  with path, size and SHA-256 instead of the content. Both need `TM1_LOCAL_FILE_ROOT`.
- **`tm1_upload_file` verifies what it wrote:** the upload is read back and compared by SHA-256,
  reported as `sha256` and `verified`.
- **`TM1_LOCAL_FILE_ROOT` takes several directories**, separated by `;`. A host path is accepted
  when it lies inside any one of them.

- **`tm1_read_server_file`** (v11, `TM1_MODE=readwrite` only): reads a text file from the server's
  file system through TI — for exports written by `ASCIIOutput`, which v11 `Blobs` does not list.
  Empty lines are not returned. It runs an unbound TI process and can open any file the TM1 service
  account can, which is why it is not part of the readonly tool set.
- **`TM1_MODE=sandbox`:** a third mode between `readonly` and `readwrite`. It registers the read
  tools plus the tools marked `sandboxScoped` (`tm1_write_cells`, `tm1_create_sandbox`,
  `tm1_discard_sandbox`, `tm1_delete_sandbox`), and every write must go into a sandbox whose name
  starts with `TM1_SANDBOX_PREFIX` (default `mcp-`). Base data, and sandboxes that other
  applications keep under the same account, cannot be written. On a cube with the `Sandboxes`
  dimension a left-out coordinate is bound to the target sandbox and a different one is refused.
  Control cubes (`}…`) are refused even into a sandbox, since publishing would carry a staged
  security or attribute change into the model.
  Publishing stays `readwrite`-only.
- **Sandbox tools:** `tm1_list_sandboxes`, `tm1_create_sandbox`, `tm1_compare_sandbox` (the cells
  that differ between base and a sandbox, matched by coordinate, so `NON EMPTY` queries compare
  correctly), `tm1_discard_sandbox`, `tm1_delete_sandbox` and `tm1_publish_sandbox`.
- **`sandbox` argument** on `tm1_write_cells`, `tm1_execute_mdx` and `tm1_get_cell_value`: every
  request of the call carries TM1's `!sandbox` parameter, including the cellset delete.
- **The sandbox tools are hidden on a server that has sandboxing switched off.** After each login the
  server reads `DisableSandboxing` from TM1. With `DisableSandboxing=T` the six sandbox tools leave
  `tools/list` (stdio sends `notifications/tools/list_changed`), and a call to one answers
  `UNSUPPORTED_OPERATION` with the setting as the reason. With `TM1_MODE=sandbox` the log then
  warns that nothing can be written. TM1 12 has no such switch, and a setting that cannot be read
  leaves the tools visible. The `sandbox` argument stays in place.

### Fixed

- **An error's own hint is no longer replaced by the tool's general one.** Where the failure is
  understood at the source — a folder that still holds entries, a view reference asked for its
  bytes, a transaction-log scan that ran out of time, a request that timed out — that advice now
  reaches the caller. The tool's hint still fills in where the error brings none.
- **The `tm1_delete_file` hint no longer calls file names case-sensitive.** TM1 matches them without
  regard to case in both containers, on v11 and v12.
- **`tm1_delete_file` no longer deletes a v12 folder with everything in it.** In the `files`
  container a path that named a folder went to the server as a plain `DELETE`, and v12 removes a
  folder together with its content. A folder that still holds entries is now refused with
  `UNSUPPORTED_OPERATION`; an empty one is deleted. The Applications tree already refused folders
  and now follows the same rule.
- **A host path through a symbolic link whose target does not exist is refused.** Below
  `TM1_LOCAL_FILE_ROOT` such a link passed the containment check as a file still to be created, and
  the write then followed it to a target outside the root. Affects every tool that writes to a host
  path (`writeToFile`, `directory`).
- **The request timeout and a client cancel now also cover the response body.** Both used to end
  when the response headers arrived; a body that stalled afterwards hung the call for good, on every
  request path and on login. The body is now read inside the deadline, and the timer restarts at the
  headers and at every body chunk. `timeoutMs` / `TM1_REQUEST_TIMEOUT` therefore mean "how long TM1
  may stay silent": they bound the wait for the headers (a TI run or an MDX set evaluation happens
  there) and each gap in the body. A large result that keeps streaming is not cut off.
- **Cellsets are released after a cancelled read.** The cleanup `DELETE` inherited the caller's
  already-aborted signal and was never sent, leaving the cellset in the TM1 session. It now runs
  with its own 10 s budget, and a failed release is logged.
- **`tm1_write_cells` no longer replays a chunk whose outcome is unknown.** A timeout, a lost
  connection or a 5xx on the bulk write used to start the cell-by-cell fallback, re-sending up to
  500 cells that might already be committed or still running — and then reported success. The
  fallback now runs only when TM1 refused the chunk (4xx). Otherwise the call fails with the
  original error code and `details` holding `written`, the `unknown` index range and
  `notAttempted`.
- **`tm1_write_cells` reports committed chunks when a later chunk cannot be built.** A wrong
  element name in cell 501 failed with the bare server error although the first 500 cells were
  already written. The error now carries the usual `written` / `failed` / `notAttempted` split.
- **`tm1_execute_process` and `tm1_execute_chore` no longer call a timeout a runtime failure.** A
  request that timed out, lost its connection or got a 5xx answered with "failed at runtime … check
  syntax before re-running" while the process could still be executing. The hint now says the
  outcome is unknown and points at `tm1_list_threads` / `tm1_list_jobs`.
- **A slow or unreachable TM1 no longer delays MCP startup.** The server waited for the TM1 login
  before it started its transport, so `initialize` and `tools/list` hung for up to
  `TM1_REQUEST_TIMEOUT`. The login now runs in the background; a tool call that arrives first shares
  it.
- **Keep-alive and the `connected` flag now survive a failed first login.** When TM1 was down at
  startup and a later tool call logged in, no keep-alive ran and `tm1_get_server_state` kept
  reporting `connected: false`. While TM1 stays unreachable the keep-alive timer retries the login
  every `TM1_KEEP_ALIVE_INTERVAL`; rejected credentials still stop all further attempts.
- **The HTTP transport no longer advertises resource subscriptions.** It is stateless, so a
  `resources/subscribe` call was acknowledged and then dropped with the request. HTTP now reports
  `subscribe: false` and answers the call with "Method not found"; stdio is unchanged.
- **`tm1_search_elements`:** an empty `cubeName` or `dimensionName` is now rejected as invalid input.
  Before, `cubeName: ""` slipped past the "exactly one of" check and searched a dimension named
  `undefined`, which failed with a misleading not-found error.
- **`tm1_diagnose_process_error`: `since` now filters.** It compared against a field the log listing
  never fills, so every log passed. It now uses the timestamp in the log file name, as
  `tm1_list_error_logs` does.
- **`tm1_validate_process_refs` no longer reports the subset of `SubsetCreateByMDX` as a missing
  cube.** The first argument of that function is the subset name.
- **`tm1_validate_process_refs` compares names the way TM1 does.** A reference to `Total Year` was
  reported missing when the server had `TotalYear`: the check ignored case but not spaces.
- **Shutdown during the startup login no longer skips the logout.** `logout()` returned at once when
  no session was held yet, and the login that was still running then opened one that nobody closed.
  It now waits for that login first.
- **Logout now ends the TM1 session.** It sent `DELETE /api/v1/ActiveSession`, which TM1 11.8 and
  12.5 answer with `400 DELETE not supported on this resource!`. The session stayed open until its
  idle timeout, so every server start left one behind. Logout now calls
  `POST /api/v1/ActiveSession/tm1.Close`, and a refused logout is logged as a warning instead of
  as "Logged out".
- **Object usage and the call graph find dimensions in mixed rule references.** A reference that
  names some dimensions and leaves others positional, such as `['Year':'2026','Sales']`, yielded
  no dimension at all. Names with a doubled quote (`'It''s'`) are read correctly as well.
- **TI names with a quote are followed.** A doubled quote inside a TI literal (`'it''s'`) made the
  call graph and data flow drop the call or treat the variable as unknown.
- **Dimension names are matched the way TM1 matches them.** `tm1_write_cells` and the other cell
  tools refused a dimension written `costcenter` when the cube has `Cost Center`; names now compare
  without case and without spaces everywhere a tool looks one up.
- **`tm1_audit_complexity` lints lines that hold several statements.** The lint parsed one statement
  per line, so on `a=1; b=2;` it saw one assignment, and on an `IF … ELSE … ENDIF` written on one
  line none. It now splits such lines first, as the metrics already did, and reports the line of
  the source.
- **`tm1_validate_process_refs` reads a doubled quote in a name.** `CellGetN('Owner''s Plan', …)`
  was cut at the first quote and reported as a missing cube `Owner`.
- **`tm1_validate_process_refs` drops two false alarms.** A first argument that only starts with a
  literal (`CellGetS('}ElementAttributes_' | sDim, …)`) was checked as if the literal were the whole
  name. And the object of `CubeExists` / `DimensionExists` was reported missing, although asking
  whether it exists is the point of the call.
- **`tm1_write_cells` no longer calls an unanswered per-cell write failed.** When TM1 refuses a bulk
  write, the cells are sent one by one. A cell whose write then timed out or lost its connection
  was listed as `failed` with the advice to re-send it, although it may be committed. Such cells
  are now listed as `unknown`, and the hint asks for a read-back first.
- **A response body nobody reads is released.** The body of a 401 before the re-login, and the
  answer to a file upload, kept their connection open when the body was large or unfinished — a
  gateway's login page, for example.

### Security

- `undici` raised to 8.12.3. Among the fixed advisories is GHSA-2m5v-pch6-74hx, a TLS certificate
  validation bypass through dropped `tls` options in `Agent`; the TM1 dispatcher builds exactly such
  an `Agent`.
- `@modelcontextprotocol/sdk` raised to 1.32.2 (GHSA-22jm-h49p-29qw, GHSA-6prh-2h8m-c8cw,
  GHSA-46jr-4wx8-v453, GHSA-rvq5-wwqv-78pq) and `zod` to 4.6.7 (memory exhaustion on oversized
  constrained collections). Transitive dependencies of the HTTP transport raised as well:
  `body-parser` 2.4.0, `qs` 6.17.1, `hono` 4.13.16, `@hono/node-server` 2.1.6, `fast-uri` 4.2.3,
  `ip-address` 10.7.6. `npm audit --omit=dev` reports no vulnerabilities.

## [6.1.0] - 2026-10-15

### Added

- **`tm1_search_elements`:** finds elements by a business term instead of guessing names. It does a
  case-insensitive substring match on element names and Alias values, across all dimensions of a cube
  or within one hierarchy. String attributes are searched only when named in `attributes`, since every
  searched attribute adds a scan over all elements (on 160,000 elements: 0.65 s for name and alias,
  about 0.07 s more per String attribute). Each hit says which attribute matched, and
  `total` counts every match even when `topN` caps the list. The search runs as an MDX `FILTER` on the
  server because OData cannot filter on attribute values (v11 answers error 278).

## [6.0.0] - 2026-10-15

### Breaking

- **`tm1_export_process_to_git` writes a new `.json` layout:** the server's REST payload without
  the code, in the server's key order, now including `UIData`. Same bytes as the VS Code
  extension. `tm1_import_process_from_git` still reads the old layout. *Action:* re-export
  stored `.json` files once, or the next export shows every file as changed.

### Added

- **Planning Analytics SaaS:** `TM1_AUTH_MODE=saas` with `TM1_TENANT`, `TM1_DATABASE` and
  `TM1_API_KEY`. Tested against PA SaaS 12.6.4.

### Changed

- A process without code exports as one empty Prolog region instead of an empty `.ti`.
- The package no longer ships TypeScript declarations (234 files instead of 462).
- The error-log tools let TM1 sort, filter and cap the listing instead of fetching every file.
- `TM1_SSL_REJECT_UNAUTHORIZED=false` on an `https` server prints a startup warning.
- `tm1_delete_element` and `tm1_delete_hierarchy` say what the delete removes with it.

### Fixed

`.pro` files:

- `tm1_import_pro_file` dropped code when a section's line count was too low (Bedrock's
  `}bedrock.server.util.string.validate`).
- `UIData` (line 576), `HasSecurityAccess` (line 1217) and an empty `VariablesUIData` (`582,0`)
  survive export and import. Before, a round trip lost them.
- A variable position of `0` is kept instead of read as `1`.

`.ti` / `.json` files:

- `tm1_import_process_from_git` deploys `.ti` files in the extension's former layout
  (`#region prolog` … `#endregion prolog`).
- User `#Region` folds stay code, even when unclosed or named like a tab.
- A `.json` with unknown keys, or with `parameters`, `variables` or `dataSource` missing or
  `null`, is refused. Before, it cleared all three on the server.
- An empty `VariablesUIData` is kept on import.
- `tm1_export_process_to_git` warns when the import would refuse the pair, and reports a v11
  security denial as such.

Processes:

- Variables named `NVALUE`, `SVALUE` or `VALUE_IS_STRING` are refused with their names. TM1
  rejects them over REST with a bare "Invalid variable name supplied".
- `asciiDelimiterType` accepts only `Character` or `FixedWidth`.
- `tm1_diff_processes` no longer runs out of memory on long tabs.

Cells:

- `tm1_get_cell_value`, `tm1_check_writable_coords`, `tm1_check_feeders`, `tm1_trace_feeders`
  and `tm1_trace_cell_calculation` bind a left-out `Sandboxes` to `Base`, as
  `tm1_write_cells` does.
- `tm1_sample_cells` found no cells in cubes with a `Sandboxes` dimension.

Connection and transport:

- Logins through a PAW gateway (`…/api/v0/tm1/<db>`) work.
- A programming error in the request path is no longer retried as a network failure.
- A TM1 message that only contains "not authorized" is no longer reported as
  `PERMISSION_DENIED`.
- HTTP transport: `GET` and `DELETE /mcp` answer 405, and a failed server build answers 500
  instead of hanging.

Other:

- `tm1_audit_naming` pages elements in a stable order.
- Markdown tables escape backslashes; `tm1_execute_mdx` no longer escapes cell values twice.

### Security

- `tm1_trace_data_flow` no longer fetches datasource passwords, user names and ODBC queries.
- `ip-address` raised to 10.7.2 (GHSA-rpw4-54j3-4h4q, GHSA-2vr4-cq9g-pvrc), `proxy-addr` to
  2.0.8 (GHSA-jqcg-44mw-7w3h).

Several fixes are ported from the
[ffschrattenecker fork](https://github.com/ffschrattenecker/tm1-mcp-server) (7.0.2 to 9.1.0).

## [5.0.0] - 2026-09-27

### Breaking

- **Node.js 22.19 or newer is required.** Node 20 is end of life; CI tests Node 22 and 24.
- **`tm1_write_cells` refuses a `dimensions` list that does not cover the cube.** A left-out
  dimension used to land on its default member and overwrite that cell. Unknown and duplicate
  names are refused too. `dimensions` may now come in any order; only `Sandboxes` may be left
  out and is bound to `Base` (`sandboxDefaulted`). *Action:* name every cube dimension.
- **`tm1_write_cells` refuses a consolidated coordinate.** Nothing is sent; write the leaves or
  run a TI process.
- **`tm1_set_cube_rules` refuses rules with syntax errors.** TM1 stores broken rules without an
  error and they compute nothing; the text is now checked with `tm1.CheckRules` first.
  *Action:* `preflight: false` writes the text as is.
- **`tm1_clear_cube` takes only `cubeName` and `confirm`.** TM1 cannot clear a region; a call
  still carrying `dimensions`/`tuples` is refused. *Action:* use a TI process for a partial clear.
- **`tm1_move_element` is removed.** It attached the element to the new parent but left it under
  the old one. *Action:* use `tm1_update_element` on both parents' `components`.
- **Exported files hold the process code unmasked.** `'***'` in written files broke the
  round-trip; `maskSecrets` now affects only the inline response. Keep such files out of version
  control if the code contains password literals.
- **An unknown `TM1_MCP_TRANSPORT` or `TM1_LOG_LEVEL` stops the server at startup** instead of
  falling back silently.

### Added

- **The five file tools reach the Applications tree** via `container: "applications"`.
- **`tm1_get_file_content` takes `encoding: "base64"`** for binary files.
- **Subset tools take `isPrivate`.**
- **`tm1_check_writable_coords` takes an optional `dimensions` list**, like `tm1_write_cells`.
- **`tm1_upsert_process` takes `variablesUIData`** and warns when the kept column layout no
  longer fits the variables.
- **`tm1_clear_cube` takes `timeoutMs`** (1 s to 1 h).
- **Feeder and cell-trace tools address alternate hierarchies** with `Hierarchy:Element`.

### Fixed

Security and robustness:

- **The package ships `npm-shrinkwrap.json`**, so `npx` installs get the dependency tree CI
  tested, including its security fixes.
- **A rejected login is never retried**, so wrong credentials no longer lock the account.
- **MCP SDK 1.30.1**, which reads HTTP request bodies with a size limit; other dependencies
  updated within their ranges.
- **`fast-uri` moved out of the vulnerable range**; `npm run verify` runs `npm audit` first.
- **The ReDoS guard rejects repeated alternations** such as `^(\w|\w)*!$`.
- **The HTTP transport caps a request body at 64 MB** (413) and accepts `Host: localhost:<port>`
  and `[::1]:<port>`.
- **A v12 connection no longer demands `TM1_PASSWORD`** for auth modes that never send one.
- **A TM1 request can wait longer than five minutes**; `timeoutMs` is the only limit.

Cells and rules:

- **`tm1_write_cells` no longer writes when its own pre-check failed**, and sends at most 8
  cells at a time when a batch is refused.
- **`tm1_check_writable_coords` looks up each coordinate by key** and understands
  `[Dimension].[Hierarchy].[Element]`.
- **`fetchAll` and `limit: 0` on `tm1_execute_mdx` and `tm1_get_view` stop at 5000 cells.**
- **`tm1_check_cube_rule` returns syntax errors as a normal result**, not as a tool error.
- **`tm1_clear_cube` tells the truth on a timeout**: the clear finishes on the server.

Dimensions, elements and attributes:

- **`tm1_update_subset` can change the element list** (replaces, in order).
- **The attribute value tools reach alternate hierarchies** and check the attribute exists first.
- **`tm1_get_descendants` and `tm1_get_ancestors` load only what they need**, and `leavesOnly`
  no longer returns empty consolidations.
- **`tm1_update_element` reports type conversions** and is marked destructive.

Processes and files:

- **Process imports remove what the source no longer has** (parameters, variables, data source).
- **A `.pro` round trip keeps trailing whitespace.**
- **Process analysis reads variable names with `.`, `$`, `%` and backtick, and `;;` inside a
  string literal.**
- **Both diff tools compare the delimiter type and the ODBC unicode flag.**
- **`tm1_list_error_logs` reads v12 log names**, and `groupBy: "process"` passes schema checks.
- **The Applications file tools work on v12**, follow paged listings, never delete a folder, and
  remove an entry whose upload failed.

Other:

- **`tm1_list_clients` and `tm1_list_groups` show names in markdown**; `tm1_list_clients` accepts
  `fields` without `name`.
- **`tm1_check_v12_readiness` gives the right reason for `SetODBCUnicodeInterface`.**
- **Seven tools no longer claim to be v11-only.**
- **Corrected descriptions**: `tm1_unload_cube` (saves before it unloads), `tm1_clear_cube`
  (final), `tm1_delete_hierarchy` (the default hierarchy can be deleted; pass `hierarchyName`
  afterwards), `tm1_get_cube_stats`, `tm1_get_transaction_log`, and the consolidated-write text
  of `tm1_write_cells`/`tm1_check_writable_coords`.

## [4.0.0] - 2026-08-30

### Breaking

- **`tm1_unload_cube` is v11-only.** v12 answers `tm1.Unload` with "Demand load,
  loading and unloading of cubes is no longer supported" — the feature is gone with no
  successor, so the tool is withheld rather than offered and refused. It no longer appears
  in `tools/list` against v12. *Action:* branch on the server version; on v12 the call
  never worked.
- **`tm1_get_audit_log`, `tm1_get_message_log` and `tm1_get_transaction_log` are
  v11-only.** v12 deprecated the underlying collections in 12.0.0: they answer 200 with
  nothing and have no successor endpoint. *Action:* as above.
- **`tm1_execute_chore` reports how the chore ended** instead of always answering
  `{success: true}` when the HTTP call did not throw. On v12 12.5.0+ it returns
  `{success, outcome, choreErrorStatus, errorLogFile}`. *Action:* a chore whose step failed
  now surfaces as a failure; callers that treated every response as success must branch on
  `outcome`.
- **`oDBCConnection` removed from the datasource model.** TM1 has no such field — it was
  always `undefined`. *Action:* none.
- **`lockType` removed from the thread shape.** No v11 thread ever carried it. *Action:*
  none.

### Added

- `tm1_get_process_variables` and `tm1_get_process` report `ignoredColumns` — the
  datasource columns a process ignores. They live only in `VariablesUIData`, which no
  version declares, so a plain GET never returned them and the tools read the process as if
  those columns did not exist. Carried through `tm1_copy_process`, both diff tools, and the
  `.pro` and Git round trips.
- `tm1_list_dimensions` publishes `lastUpdated` with `includeLastUpdated: true`.

### Fixed

- **`tm1_get_cell_value` no longer reports a non-existent coordinate as an empty cell.**
  The MDX selects exactly one member, so an empty cell arrives as a cell with a null
  `Value`; an empty *cellset* means a member did not resolve. v11 refuses such an MDX, but
  v12 answers 200 with no cells and the service returned `{value: null}` — a typo in an
  element name read as "this cell is empty". Both versions now raise `NOT_FOUND` naming the
  cube and coordinate.
- **`tm1_clear_cube` clears a whole cube on v12 again.** `tm1.Clear` was taken for the v12
  route; measured against a real cube, neither 11.8 nor 12.5 resolves it and neither
  declares a clear action in `$metadata`. A full clear now runs `CubeClearData()` through an
  ephemeral TI on both versions. A partial clear needs `tm1.Clear`, which no reachable
  server offers, and now fails fast with `UNSUPPORTED_OPERATION` and the bedrock pointer.
- **`DataSource.usesUnicode` was discarded on the version that supports it.** It was
  dropped on v11 as "v12-only" and sent on v12 — backwards. TM1 validates datasource
  properties per *source type*: 11.8 rejects it for ASCII, accepts it for ODBC, returns it
  from a plain GET and writes it to `.pro` line 559; 12.5 never returns it at all. The gate
  is now `type === "ODBC"`.
- **`.pro` round trips no longer lose the ODBC unicode setting.** Line 559 was omitted as
  carrying "no portable information" while a REST-created process defaults to `559,1`, so
  export + import silently turned unicode on.
- **The naming audit's TAB prefilter never matched anything.** The clause carried the
  literal text `%09`, and its only caller runs the filter through `encodeURIComponent()` —
  so `%2509` went out and the server searched for three characters no name contains. Every
  tab-containing element was invisible to `tm1_audit_naming`.
- **Anonymous sessions no longer break `tm1_list_sessions`.** `GET /Sessions` returns
  `User: null` for a session with no signed-in user; the response type and the recorded
  wire contract both admitted only an object.
- **`errorLogFile` was never filled in** — the execute calls omitted the `$expand`, so the
  filename was always absent on both versions.

### Changed

- **`tm1_audit_naming` flags TAB in element names on every version, not only v12.** The
  v12 gate rested on Planning Analytics 3.1 reserving TAB as the name/alias separator, which
  neither 11.8 nor 12.5 demonstrates: the name round-trips verbatim, no alias appears, and
  MDX addresses it like any other element. TAB stays a bad character regardless — invisible
  in UIs, ambiguous against other whitespace, a field separator in TI and CSV round trips.
  No naming rule differs by version now, so `versionOverride` sets only the reported
  `appliedMajor`.
- Two descriptions corrected: `tm1_execute_chore` and `tm1_create_chore` described chore
  exit codes and `ExecutionMode` in terms that did not match measured behaviour.

### Removed

- `maskSecrets` on `tm1_get_process_datasource`. Its only job was masking, which is now
  unconditional. Callers still passing it are unaffected — unknown input keys are dropped.

### Internal

No client-visible change: tool metadata now lives in exactly one place per tool
(`defineTool()`, both metadata maps deleted); each wire shape is defined once and its
TypeScript type derived; Markdown tables name their fields via `columnsOf()` instead of
restating them; two spent codemods deleted and `BatchService`'s scope recorded.

## [3.1.0] - 2026-08-18

### Changed

- **`includeDataSourcePassword` is v12-only; on v11 both export tools now refuse it.** The
  credential the v11 REST API hands out is scoped to one *run* of one server, not to the server.
  Measured against 11.8.02900.8 across two service restarts: the same cleartext produced three
  different values, and a value carried across a restart aborts the process at connect time with
  `Unable to open data source` — on the `.pro` path and the git path alike, with the same file
  working again once `dataSourcePassword` supplies the password. Nothing fixes that from this side,
  because the durable form (slot 565 of TM1's own Datadir `.pro`) is never exposed over REST.

  So on v11 the flag could only carry a credential through a window in which `tm1_copy_process`
  would have worked anyway, and outside that window it failed with no visible sign — the exported
  file still looks complete. It now refuses and names the two paths that do work: `tm1_copy_process`
  to clone a process with its password inside one instance, `dataSourcePassword` to deploy anywhere
  else or later. On v12 the exported value is the plain password, which has no such lifetime, so the
  flag stays — still opt-in and still requiring a file target, so the credential never enters the
  response.

- **Corrected what the `.pro` tools claim about passwords.** `tm1_import_pro_file` documented that a
  password "is never read from the file", which is wrong: slot 565 *is* read from files written by
  `tm1_export_process_to_pro`, and that is how a password survives an export/import round trip —
  measured end to end against 11.8, including a negative control (same file with slot 565 removed
  aborts on connect). What is ignored is slot 565 in TM1's *own* Datadir `.pro` files, which use a
  different, non-deterministic encoding that cannot be replayed over REST.

  `tm1_export_process_to_pro` now also states that its output is not a Datadir drop-in. TM1 does
  load such a file at startup and rewrites it in its own dialect, but it decodes slot 565 with its
  own scheme: an exported password becomes garbage that TM1 then persists, leaving a process that
  looks configured and fails at runtime.

- **`tm1_write_cells` writes a whole batch in three requests instead of three per cell.** Each cell
  had its own cellset, PATCH and delete — 120 requests for 40 cells, measured. TM1py (and tm1npm,
  which ports it) build one cellset over every target coordinate and PATCH the cell array once;
  verified against 11.8 at **40 cells in 3 requests, 9 ms**, values read back correct.

  Behaviour changes on failure: TM1 refuses a batch containing a non-writable cell **whole**, so
  nothing in it lands — where the old per-cell loop committed the cells before the offender. The
  error names only a status code, so the failing batch is then re-walked cell by cell to identify
  the coordinate and restore the `written`/`failed`/`notAttempted` report. That costs what the old
  implementation always cost, but only when a write is refused.

- **`tm1_get_hierarchy` reads edge weights from the elements, and filters by type server-side.**
  Weights came from the hierarchy's entire `Edges` collection — 21.6 MB and 594 ms for a
  171k-element dimension, in a second round trip. `Element` has an `Edges` navigation carrying its
  own outgoing edges, so the page that fetches the elements now brings their weights with it: one
  request, and bounded by the page's fan-out rather than by the dimension.

  `elementType` also stopped being a client-side filter. It pushes down as the ordinal
  (`Type eq 3`); the name form is accepted by TM1 and matches nothing, silently, which is why it
  had been left to the client. A consolidated page of a 171k-element dimension went from fetching
  the whole dimension to **410 KB in one request**.

- **`tm1_audit_naming` checks element names on the server, and now checks all of them.** The audit
  downloaded every element name of every dimension — 15.2 MB for a single 171k-element dimension,
  66 MB across a real model — and stopped at `maxElementsPerDim`, beyond which it examined only a
  prefix. Every element rule is character-based, and TM1 implements the OData functions they need,
  so the server does the narrowing and returns only candidates: **66 MB → 400 KB** on that model,
  while the elements examined went from a 100k cap to **1,280,396**, surfacing 64 violations.

  `maxElementsPerDim` now bounds how many offenders are REPORTED, not how many elements are
  checked, and `scanned.elements` counts what the server examined. The filter is a prefilter only —
  the same `checkName` still decides on every candidate — and its soundness is asserted live: the
  suite plants an element whose name contains a reserved character and requires the audit to find
  it, on v11 and v12.

- **`tm1_audit_complexity` issues one request instead of one per process.** The consistency scan
  listed every process, then asked each one for its variables — 221 extra round trips on a
  221-process model, measured. `Variables` is a complex-typed property, so the process list can
  carry it: `$select=Name,Variables` answers for the whole model at once. 225 requests → 5, and
  3.4 s → 94 ms on that model. Output is unchanged.

- **`tm1_audit_feeders` takes cube dimensions off the bulk rules request.** The static scan needs
  each cube's dimension order to score how broadly a feeder is pinned, and asked for it one cube at
  a time — a GET per rule-bearing cube on top of the bulk rules query. The same request can expand
  them: `$select=Name,Rules&$expand=Dimensions($select=Name)`. Measured on 11.8 against a 12-cube
  model, **18 requests → 11**, with the seven per-cube lookups gone and the report identical. The
  expansion is opt-in, so callers that only read rules text still pay nothing for it. A server that
  answers without the expansion still falls back to the per-cube lookup, because a missing
  dimension list would quietly change every ratio the scan computes.

### Added

- **`includeDataSourcePassword` on both export tools carries the ODBC password.** Off by default,
  and it requires `writeToFile`/`writeToDir`, so the credential goes to a file and never into the
  response the model sees. `.pro` writes it to slot 565, the Git `.json` keeps the `password` field
  and reports `credentialsOmitted: false`. Verified against 11.8: export a process, delete it,
  re-import, and the stored credential is bit-identical (`W0br6scX06nUHxVZQrQC+g==` before and
  after) — TM1 recognises its own ciphertext and stores it unchanged rather than encrypting it a
  second time.

  What it is worth depends on the target, and both facts were measured, not assumed. On 11.8 the
  value is a ciphertext **bound to one server**: the same plain text yields
  `W0br6scX06nUHxVZQrQC+g==` on one instance and `5QUCtEDCEjECPJ1HIYDlVQ==` on another, so it
  restores a process on its own instance but is useless for moving one elsewhere — for that, supply
  the plain password via `dataSourcePassword` on import. On v12 the API returns the password **in
  plain text**, so an exported file there holds a usable credential; both tools say so in their
  descriptions. Without the flag nothing changes: the datasource still carries only a `[redacted]`
  marker, and that marker is now kept out of the file as well.

- **`tm1_import_pro_file` takes a `dataSourcePassword`.** A `.pro` stores the ODBC password only as
  a server-encrypted blob, so an imported ODBC process arrived with its DSN, user and query but no
  credential, and there was no way to supply one in the same call — `tm1_import_process_from_git`
  already had that parameter. Measured on a real model: of 30 ODBC processes, 29 connect through a
  registered DSN plus credentials and none through a connection string, so the password is the only
  piece of the connection that a `.pro` cannot carry.

### Fixed

- **`.pro` export and import lost the ODBC query, the datasource name and the subset.** Three line
  codes were wrong or missing, so `tm1_export_process_to_pro` wrote files without the SQL and
  `tm1_import_pro_file` silently deployed processes whose datasource had lost its target. The codes
  were pinned two ways: by scanning 1001 `.pro` files written by TM1 11.8 (30 of them ODBC) and by a
  write probe — create a process over REST with marker values, then read the file TM1 wrote back.

  - The ODBC query lives in `566,<n>` followed by `n` lines. Every ODBC file carries that header,
    every non-ODBC file carries `566,0`. It was neither written nor read; the largest query in the
    scanned corpus is 26 lines.
  - `586` is `DataSourceNameForServer` and `585` is `DataSourceNameForClient` — the serializer wrote
    the server name into `585` and the parser read it from there. In files TM1 wrote, `585` is
    frequently empty, so importing a real `.pro` lost the cube name or file path outright. This hit
    every datasource type, not just ODBC.
  - The subset name is `571`; `570` holds view names. The parser read subsets from `570` and
    therefore never found one.

  Variable byte offsets (`580`/`581`) were not written either, which makes an exported fixed-width
  process unusable — those offsets *are* the column layout. They now round-trip; TM1 writes zeros
  for delimited sources and those are dropped again on read.

  Three more mismatches surfaced from write probes over the remaining datasource variants:
  a fixed-width ASCII source is its own `.pro` type (`562,"POSITIONDELIMITED"`, not a flag on
  `CHARACTERDELIMITED`) and parsed as *no datasource at all*; view and subset names are written
  unquoted, so TM1 stores `570,Ansicht, mit "Komma"` verbatim; and `585` stays empty when no client
  name is set instead of repeating the server name.

  Both directions now use TM1's codes, including the line counts on the code sections (`572,138`),
  which keeps TI code that looks like a header line inside its section. Files written by earlier
  versions still parse — `585` and a subset in `570` are accepted as fallbacks. The encrypted
  password blob (`565`) stays out of the export by design. Verified end to end against 11.8: export
  a process with a three-line query, delete it, re-import from the `.pro`, and the query, server and
  client names come back byte-identical; all 1001 corpus files parse without error.

- **`tm1_bulk_upsert_elements` dropped consolidation weights.** The single-element tools were fixed
  for this in the same release; the bulk path — the one that actually builds hierarchies — was
  missed, and it is the more consequential of the two. TM1 accepts `Weight` inside the `Components`
  link payload and ignores it, so every edge landed at 1 no matter what was asked for. Verified by
  driving the tool against 11.8: a component asked for at `-1` read back as `+1`, and the
  consolidation then added where it was supposed to subtract — wrong numbers, no error anywhere.
  Both write paths (`$batch` and the per-request fallback) now PATCH the deviating weights onto the
  Edge entity once the links exist. Weights of 1 cost nothing, as before. Re-measured after the
  fix: `Q1 = Jan + Feb − Mar` returns 25 for 10/20/5, where it returned 35 before.

- **A TM1 error body could put a non-string into the error `details` field.** The message was read
  as `error.message.value ?? error.message ?? raw`, so a body whose `message` was an object without
  a `value` handed that object to a field typed as a string. Both shapes are now read explicitly
  and anything else falls back to the raw body. Found by turning on the `no-unsafe-*` lint rules
  for `src/`, which are now errors: every one of the 25 sites they flagged was unvalidated server
  data being read as if it had a type.

- **`tm1_set_cube_rules` took a `skipCheck` parameter that did nothing.** It was accepted,
  defaulted to `true`, forwarded to a service argument that was never read, and echoed back in the
  success payload — so a caller was told it had switched something on. SKIPCHECK is a line inside
  the rules text and nothing else; there is no separate switch. The parameter is gone, and the
  tool description no longer claims the rules text *must* contain SKIPCHECK — it explains what the
  line does instead. Passing `skipCheck` now has the same effect it always had: none.

- **`tm1_get_cube_stats` fanned out without a limit.** A batch of cube names issued one
  `}StatsByCube` MDX per cube, all at once, bounded only by how many names the caller sent. It now
  runs at most ten in flight — the same width `tm1_audit_feeders` uses for the identical call —
  and `cubeNames` accepts at most 500 entries.

- **`.env.example` advertised a request timeout the code does not use.** It showed
  `TM1_REQUEST_TIMEOUT=600000` while the built-in default is `30000`, so anyone copying the file
  as a starting point expected ten minutes and got thirty seconds. It now shows the real default,
  with a note about which readers justify raising it.

- **`tm1_upsert_process` could create an ODBC data source but not its SQL.** The tool carried its
  own copy of the data-source schema, and that copy had drifted from the shared one: no `query`,
  no `oDBCConnection`, no `usesUnicode`. Because the schema is strict, passing `query` was rejected
  outright — while `tm1_get_process_datasource` read it back happily, and the git round-trip
  schema had it all along. The tool now uses the shared schema, so what can be read can be written.

- **`tm1_diff_processes` and `tm1_diff_process_with_file` ignored the ODBC query.** Two processes
  differing only in their SQL were reported identical. Both now compare `query` and
  `oDBCConnection`; `password` stays out of the comparison, since both sides read back redacted
  and could only produce noise.

- **Consolidation weights were silently dropped on write.** `tm1_create_element`,
  `tm1_update_element` and `tm1_move_element` sent `Weight` inside the `Components` link payload.
  TM1 accepts that body and ignores the field: the edge is created with weight 1 whatever was
  asked for. Verified live — a consolidation created with weight -1 read back as 1 from the Edges
  collection itself, so nothing downstream could have recovered the intent.

  A dropped -1 is not cosmetic: it is the weight that nets costs against revenue, and turning it
  into +1 inverts the consolidation. The weight lives on the Edge entity and is now PATCHed there
  once the link exists — only for weights that differ from the default, so an all-1 consolidation
  costs no extra request.

- **`format: "markdown"` now reaches clients that read `structuredContent`.**
  The rendered table went out in `content[0].text` while `structuredContent` carried the JSON
  payload. Claude Code discards `content` whenever `structuredContent` is present, so the table
  never arrived and the caller got the JSON it had asked not to get — a silent no-op across all
  34 tools that take `format`.

  Markdown responses now send the table both ways: as the text block (for clients like Kiro) and
  as `structuredContent: { markdown }`. The JSON payload is omitted in that mode.

  This widens the published `outputSchema` of those 34 tools — top-level fields become optional,
  plus an optional `markdown` — because the MCP SDK cannot express "either shape" (a `z.union`
  outputSchema makes it publish no schema at all). Responses are still validated strictly: the
  server selects the matching strict shape per response. Net effect on `tools/list` is 1.3 KB
  smaller, since the dropped `required` arrays outweigh the added property.

  New gate `npm run lint:markdown-schema` fails the build when a tool accepts `format` without a
  schema that can carry the table.

## [3.0.1] - 2026-08-10

### Fixed

- **`TM1_RESPONSE_MODE` defaults back to `legacy` — results ship `content[0].text` again.**
  The 3.0.0 default dropped the text block, which blanks every tool call on clients that read
  `content[]` and ignore `structuredContent` (Kiro's IDE; verified live). No handshake field
  identifies them, so the default has to be the shape all clients can read.

  Its 52% saving was measured on the wire, not in context: Claude Code discards `content` whenever
  `structuredContent` is present, so both-ways costs one copy. Real only for clients that serialize
  the whole `CallToolResult` into the prompt — `TM1_RESPONSE_MODE=structured` still serves those,
  and is no longer deprecated.

## [3.0.0] - 2026-08-09

### Security

- **Credential masking moved onto the error path.** pino's key-based `redact` masks a field _named_
  `password`, never a credential inside a message string — which is exactly what TM1 returns on an
  ODBC failure (`login failed for PWD=hunter2`). `classifyHttpError` now sanitizes the server's
  text where it enters the error model, covering both the log and the client exit.

- **ODBC masking is grammar-aware.** The old `[^;]+` value pattern stopped at the first inner `;`,
  masking `{abc` and leaving `def};` behind — a partial leak that _looked_ masked. Brace-quoted
  values are now matched whole.

- **`maskSecrets: false` requires operator consent.** The parameter let the **model** switch off a
  security control. It is now ignored unless `TM1_ALLOW_UNMASKED_SECRETS=true`; the default masks
  anyway rather than failing. Affects all eleven tools exposing it.

- **Confirmation guards extended beyond deletes** to `tm1_execute_process`, `tm1_execute_chore`,
  `tm1_write_cells`, `tm1_set_cube_rules` and `tm1_upload_file` — irreversible writes and TI
  side-effects previously sat outside a guard that only covered object destruction. **Breaking:**
  these five now require `confirm`. Misuse protection, not access control.

- **Positioning documented (README).** One TM1 identity per process; the HTTP transport is
  single-tenant and its bearer token authenticates the endpoint, not a caller; `readwrite` with an
  admin account is a developer configuration. Stated so nobody infers an isolation boundary that
  does not exist.

- **`fast-uri` override raised to `^3.1.5`, `ip-address` pinned to `^10.4.0`.** Both ship to
  consumers as runtime dependencies via `@modelcontextprotocol/sdk`. GHSA-7p8r-x3mc-p8w7 grew past
  the `^3.1.4` override shipped in 2.1.0, which silently stopped being sufficient; `ip-address`
  `<=10.3.0` carries GHSA-4xrf-jv44-h6hh and GHSA-22jq-vg5j-6vgg (misclassification that can
  bypass SSRF checks). Neither override is a semver escape. The CI gate
  `npm audit --omit=dev --audit-level=high` went from exit 1 to exit 0.

### Changed — BREAKING

- **Successful tool results no longer ship their payload twice; `structured` is the new default.**
  Every tool declares an `outputSchema`, so the payload was parsed into `structuredContent` _and_
  left in `content[0].text`. Measured: **13898 B → 6612 B, a 52% cut.** Spec-legal, since
  `CallToolResult.content` may be empty when an `outputSchema` is declared.

  **Breaking for clients that read `content[0].text` and ignore `structuredContent`** — set
  `TM1_RESPONSE_MODE=legacy` to restore the old wire format. Verified against Claude Code.
  `legacy` is **deprecated** and will be removed in a future major; it exists only as a
  transitional escape hatch.
  Unaffected: `format: "markdown"` and error results.

- **A TI result now says whether the run committed.** `ExecuteWithReturn` answers HTTP 200 whatever
  happened, so the outcome lives entirely in `ProcessExecuteStatusCode` — and a missing field
  defaulted to success. Results now carry an `outcome` over all six codes, grouped by commit
  semantics measured live on v11 11.8 and v12 12.5.9:

  - `succeeded` — `CompletedSuccessfully`
  - `completed_with_errors` — `CompletedWithMessages`, `QuitCalled`, `HasMinorErrors`. **Changes
    WERE committed; a blind retry can double-post them.**
  - `rolled_back` — `Aborted`, `RollbackCalled`. Nothing committed.
  - `indeterminate` — no status code, an unknown code, or a call that errored mid-run.

  `ProcessResult` is a discriminated union, so `{success: true, processErrorStatus: "Aborted"}` no
  longer typechecks. Note that `succeeded` is not proof the process reached its intended end —
  `ProcessBreak` also reports `CompletedSuccessfully` (verified live).

  **Breaking** for `tm1_execute_process` and `tm1_save_data`: new required `outcome` field, and only
  `succeeded` keeps `success: true`, so a status-less response now yields `success: false` with
  `isError`. Real servers always send the field, so that is the defensive branch.
  `tm1_clear_cube` shares the classifier: a rolled-back or unconfirmed clear raises, a
  committed-with-messages clear stands.

### Changed

- **The unbounded escape hatches are now bounded.** `fetchAll` and `limit=0` opt out of the page
  _size_, not of every limit — a 200k-element dimension serialized 200k rows into one response.
  `paginate()` caps them at 5000 and reports the rest via `has_more`/`next_offset`, so a capped
  call is just a first page. Also: `tm1_get_hierarchy.topN` ceiling 10000,
  `tm1_analyze_object_usage` without `limit` is bounded bulk, and `tm1_trace_data_flow` — which had
  no limit at all — gains 500 per direction with `counts` left unclipped.

- **`tm1_audit_complexity` fans out its per-process reads.** The `consistency` scope is in the
  default scope set and walked one `getVariables` round-trip per process serially — 276ms
  estimated vs 84ms measured on a 92-process model. Now 8 in flight. Order and fail-fast
  behaviour unchanged.

- **Annotations: irreversible overwrites now declare `destructiveHint: true`.** The taxonomy meant
  "deletes an object", so full-replacement writes advertised `false` and a client's
  confirm-before-destructive prompt never fired. `tm1_write_cells` is now `DESTRUCTIVE`;
  `tm1_set_cube_rules` and `tm1_bulk_upsert_elements` use a new `IDEMPOTENT_DESTRUCTIVE` class —
  the two properties are orthogonal. No `readOnlyHint` changed, so `TM1_MODE=readonly` exposes the
  same tools as before.

- **`tm1_bulk_upsert_elements` folds its element writes into OData `$batch`.** N elements now cost
  four batched passes (create, type-probe, type-patch, components) instead of N round-trips.
  Servers without a usable `$batch` fall back transparently; inputs, outputs and error behaviour
  are unchanged. Live-validated against v11 11.8 and v12 / Planning Analytics Engine 12.5.9.

- **`ViewService.list()` queries the public and private scopes in parallel.** Result order and
  error handling unchanged. MDX stays in the `$select` — `tm1_list_views` advertises it, so
  dropping it would be a breaking output change, not an optimisation.

- **CI now runs `npm run lint:format`.** `verify` already ran `prettier --check`, so the local gate
  was stricter than the one guarding main while the README claimed they matched.

- **`docs/ARCHITECTURE.md` service-conventions table corrected.** The version-branch idiom is
  `this.http.version === 11`, not the pre-v12 `tm1Version.startsWith("11")`, and the "services hold
  no state" row now names `BatchService` as the deliberate exception.

### Fixed

- **"This server keeps no statistics" no longer reads as "your model is broken".** TM1 v12 ships no
  `}Stats*` control cubes (measured on 12.5.9: only security and element-attribute ones), so the
  shared `}StatsByCube` fetcher handed the model a raw OData error and the user read it as a broken
  model. The failure is now classified once, for both callers, keeping two cases apart: `absent`
  (no statistics cubes here) versus `denied` (they exist, this account may not read them — TM1
  answers that with HTTP 400 `ObjectSecurityNoReadRights`, not 403).

  The classification is **structural, and reads no error text**. The same condition is worded three
  ways across this project's own servers — `'}StatsByCube' can not be found in collection of type
  'Cube'` (v11 en), `There is no cube named "}StatsByCube".` (v12), and
  `Syntaxfehler bei oder in der Nähe von: …` (v11 on a German locale) — so a matcher over prose is
  correct only on the machine it was written against and fails silently everywhere else. Instead
  the denial is recognised by its untranslated identifier, and absence is answered by asking the
  server: new `CubeService.exists()` (`GET Cubes('}StatsByCube')?$select=Name`, 404 → false), run
  once per connection and only on the failure path. A 200 means the statistics cube is fine and
  this one query was not, so the original error propagates untouched — a missing *user* cube stays
  a per-cube error.

  `tm1_get_cube_stats` returns `statsUnavailable {reason, message}` alongside its items;
  `tm1_audit_feeders` returns `runtimeUnavailable` and still delivers the static findings in
  `mode: "both"`. `mode: "static"` never touched the cube and is unchanged.

- **The callgraph's four-variant OData fallback no longer swallows the real error.**
  `fetchForCallgraph()` caught _everything_, so an expired session, a timeout or a denial each
  bought three more full `/Processes` scans — about `4 × 30 s` — and a later shape that answered
  masked the first failure. Systemic failures and denials now surface immediately; only TM1
  refusing the query _shape_ (400/501) advances, and the working shape is cached per connection.

- **A permission denial no longer reads as "this cube has no views".** `ViewService.list()` caught
  every per-scope error and returned an empty list, making "you may not see them" indistinguishable
  from "there are none". Denials propagate; a genuinely absent scope (404 on `/PrivateViews`) is
  still skipped.

- **`$batch` chunks are bounded by payload size, not just request count.** 200 sub-requests with
  long element names run to megabytes while the counter is still under its cap, and a body past a
  proxy's limit (nginx defaults to 1 MiB) returns 400/413 — which the service read as "no `$batch`
  here". A chunk now closes at whichever bound comes first, measured in UTF-8 bytes. An
  over-budget single request is sent alone rather than dropped. Chunks stay serial.

- **An ambiguous first `$batch` 400 is settled by a counter-probe.** A gateway that does not route
  the endpoint and a payload TM1 refuses both answer 400; reading the second as the first pinned
  the connection to "no `$batch`" for the whole session. On a 400, while no batch has yet
  succeeded and at most once per connection, one minimal envelope is sent: readable means `$batch`
  works, so the connection is marked supported and the original error propagates unretried.
  Verified live — v12 rejects duplicate sub-request ids with exactly this 400. Only 400 is probed;
  404/405/501 concern a constant URL and method, 403 an identity the probe shares, and a 500 can
  follow a partial commit where the replay-safe fallback is correct.

- **A failed element-type lookup is no longer cached forever.** The feeder audit's type cache
  stored `null` on any error with no TTL, so one transient timeout marked a whole dimension "type
  unknown" for the rest of the run. Failures now retry, bounded at three consecutive ones per
  dimension — unbounded retry would be worse, since a security denial (HTTP 400
  `ObjectSecurityNoReadRights`) is deterministic and the lookup runs once per feeder entry. The
  read also moved to `$select=Name,Type`, dropping an `$expand=Parents` and Edges scan.

- **HTTP transport no longer leaks a listener per request.** Each request builds a fresh
  `McpServer` that attaches a `SubscriptionRegistry` listener to the process-global `tm1Events`
  emitter, and `server.close()` cannot detach it — so every TM1 mutation fanned out across all
  historical registries. `buildMcpServer` now returns `{server, dispose}` and every teardown path
  calls it.

- **The callgraph cache can no longer publish a pre-mutation index.**
  `invalidateCallgraphCache()` could not reach a build already in flight, which then wrote its
  stale snapshot back with a fresh timestamp and served it for a full 60s TTL. Builds now capture
  a generation counter and refuse to publish if an invalidation happened while they ran.

- **`tm1_sample_cells` no longer reports `truncated: true` for an exact-size result.** It asks for
  one cell more than requested and decides from that sentinel instead of inferring from a full
  page; the extra row is dropped, so the response contract is unchanged.

- **Timestamp inputs are validated instead of decorated.** `since`/`until` got a bare `"Z"`
  appended to whatever arrived, so `"yesterday"` became `"yesterdayZ"` in an OData `$filter` and
  TM1 answered with a parse error naming neither parameter nor value. Now checked against ISO-8601;
  ambiguous locale formats like `08/06/2026` are rejected rather than silently read as 6 August.


## [2.1.0] - 2026-07-26

### Security

- **`fast-uri` pinned to `^3.1.4` via `overrides`.** GHSA-v2hh-gcrm-f6hx and GHSA-4c8g-83qw-93j6
  (host confusion via a literal backslash authority delimiter, and via failed IDN canonicalization)
  affect `fast-uri` 3.0.0–3.1.3. It reaches us as a *runtime* dependency through
  `@modelcontextprotocol/sdk` → `ajv`, so it ships to consumers rather than being a dev-only
  advisory. The patched 3.1.4 sits inside `ajv`'s own `^3.0.1` range, so the override is not a
  semver escape. No SDK release carries the fix yet — 1.29.0 is current.

### Added

- **Coverage ratchet gate** (`npm run coverage:check`, wired into `npm run verify` and CI).
  Coverage floors moved out of `vitest.config.ts` into `coverage-thresholds.json` — one source
  of truth read by both `vitest` (hard thresholds) and the new
  `scripts/check-coverage-ratchet.mjs`. The gate fails in **both** directions: below the floor,
  and more than `slack` (5) points above it, printing the exact JSON to raise the floor with.
  This closes a 40-point blind spot — the floors said 22% while real coverage had already grown
  past 65%, so a large regression could have landed green. Floors baselined at the measured
  level minus 2 points (lines 63 / statements 62 / functions 55 / branches 52); informational
  targets 75/75/70/62. Coverage reporters switched to `text-summary` + `json-summary` + `html`,
  and `**/*.d.ts` is excluded from the measured set. See "Coverage Policy" in the README.

- **`tm1_get_hierarchy` is now pageable — `offset`, plus `total`/`has_more` in the response.**
  Large dimensions were unreachable past `topN`: the tool capped at 1000 elements with no way to
  ask for the next 1000, so the only route to element 1001 was raising `topN` and pulling the
  whole set into the context window. `offset` walks the dimension in pages of any size, and
  `total` reports the filtered element count so a client knows when to stop. Measured on a live
  211,852-element dimension: 46.7KB per 50-element page against 915.9KB for the old `topN=1000`
  default and 67MB for the uncapped fetch. `truncated` keeps its meaning but is now exact — it
  was derived from `elements.length === topN`, which cried truncation whenever the last page
  happened to be exactly `topN` long.

### Changed

- **`list_*` tools push `$top`/`$skip` down to TM1 instead of fetching the whole collection and
  slicing it in-process.** This does not change what an agent sees — the `Page<T>` envelope, the
  `limit=50` default and every field are identical — it changes what crosses the TM1→MCP hop.
  Measured live at `limit=50`: `tm1_list_dimensions` with `includeElementStats` 213MB → 98MB
  (340-dimension model; the pathological single JSON string that response used to be is the point
  of the change, not the milliseconds), `tm1_list_processes` 180.6KB → 15.4KB, `tm1_list_cubes`
  49.3KB → 13.5KB.
  - Push-down happens automatically, but only where it is *correct*: `@odata.count` counts rows
    after `$filter`, so a filter that cannot be expressed in OData (`nameRegex`, `excludePattern`,
    `changedSince`) would make `total` count rows the caller can never reach and `has_more`
    promise pages that come back empty. Those requests — plus `fetchAll` and `limit=0` — fall back
    to the previous full-scan behaviour. Server-expressible filters (`includeControl`, `nameExact`,
    `nameContains`, `nameNotContains`) move into `$filter`.
  - Every pushed-down request carries `$orderby=Name`. `$skip` without a sort is undefined in
    OData and TM1 answers in internal index order, which shifts whenever an object is created or
    deleted — a page walk would silently duplicate or drop rows.
  - **Ordering change:** `tm1_list_cubes`, `tm1_list_dimensions` and `tm1_list_processes` now
    return rows sorted by name on *both* paths (the fallback sorts client-side to match TM1's
    collation). They previously echoed TM1's internal index order, so a given `offset` can land
    on a different row than before.
  - Not included: `tm1_list_views`, `tm1_list_subsets`, `tm1_list_clients`, `tm1_list_error_logs`.
    Live probing confirmed `$top`/`$skip`/`$orderby`/`$count=true` all work on their endpoints
    (`/Cubes('c')/Views`, `/PrivateViews`, `.../Subsets`, `/PrivateSubsets`, `/Users`,
    `/ErrorLogFiles`), so they stay viable follow-ups; views and subsets additionally need a
    two-scope (public + private) merge, which is why they were not bundled here.

- **Smaller `tools/list` payload — ~28.6KB (12%) off every session's context budget**, with no change to
  input validation, output validation, or any tool's behaviour:
  - Advertised JSON Schemas are slimmed on the way out: the `z.number().int()` safe-integer sentinels
    (`minimum: -9007199254740991` / `maximum: 9007199254740991`) and the redundant `$schema` header are
    stripped for both input and output schemas (~25.5KB). Real bounds (`limit` max 500, `offset` min 0)
    are preserved; Zod still validates exactly as before.
  - Shared pagination/format parameter descriptions no longer restate what the schema already emits as
    `default` / `minimum` / `maximum` / `enum` — paid back across 33 tools (~2.8KB).
  - `tm1_analyze_callgraph`'s output schema factors its repeated `EffectiveValue` sub-schema into
    `definitions` + `$ref` (6.3KB → 4.8KB), keeping the typed drift guard intact.

### Fixed

- `tm1_analyze_callgraph`'s output drift guard now actually bites on the node tree. `tree` is a union
  of the full and compact node shapes, and a non-strict Zod object strips unknown keys instead of
  rejecting them — so a full-mode node with a corrupt `incomingEdge` or `env` quietly matched the
  compact variant with the corrupt keys thrown away. Both variants are strict now, which aligns the
  runtime check with the `additionalProperties: false` the published schema already advertised. No
  response data was ever lost by this (the validator's parsed output is discarded; the original
  payload is what ships).

## [2.0.0] - 2026-07-19

### Added

- **TM1 v12 (Planning Analytics Engine) support** — rerooted REST + `/{instance}/auth/v1/session` login (`s2s` live-validated; `basic`/`access_token`/`oidc`/`iam` unit-validated).
- **v12 Jobs/Activity monitoring** — `tm1_list_jobs`, `tm1_cancel_job`; monitoring tools version-gated (v11 → thread tools, v12 → job tools).
- **Element-level data flow** — `tm1_trace_data_flow` gains `element`+`dimension` inputs answering "which processes touch element X of dimension D". Each process is classified `access = source | write | zero-out | indeterminate`, resolved from in-code subset builds, stored view/subset datasources (native-title/static exact, MDX by literal member), and — opt-in `resolveComputed` — live-evaluated computed axis selectors. Unresolved/computed cases are flagged, never silently dropped.
- `tm1_analyze_callgraph` surfaces dynamic/parameter `ExecuteProcess` targets as `unresolvedCalls`, and folds constant string-concat targets (`'zA'|'zB'` → `zAzB`) into real edges.
- `tm1_get_message_log` accepts `level` / `since` / `until` inputs and pushes the text/level/time filter server-side, so a match older than the fetched window is still found (was a silent "no error found").
- `tm1_get_transaction_log` reports `coverage` (`complete` / `partial`) and `scannedFrom` — a capped adaptive backfill is no longer mistaken for a full scan.
- `tm1_execute_mdx` / `tm1_get_view` set `axes_clipped` when a paginated read clips axis tuples to the returned cell window.

### Changed

- **Breaking:** 14 tools that took a bare top-level `name` input now require an entity-qualified key (`cubeName`, `dimensionName`, `clientName`, `processName`, `objectName`): `tm1_create_cube`/`tm1_delete_cube`, `tm1_create_dimension`/`tm1_delete_dimension`, `tm1_create_client`/`tm1_delete_client`/`tm1_get_client`/`tm1_update_client`, `tm1_analyze_object_usage`, `tm1_upsert_process`/`tm1_compile_process`/`tm1_check_process_code`, `tm1_import_process_from_git`, `tm1_import_pro_file`. Response fields are unchanged.
- `tm1_execute_mdx` / `tm1_get_view` no longer return the full axis tuple list when the cell count is capped — axes are clipped to the returned window, so a `limit` read of a large view stays small (cell↔tuple mapping preserved).
- `tm1_list_cubes` no longer pulls full cube `Rules` text on the default list path (`$select=Name`).
- `tm1_save_data` is hidden on TM1 v12 — Planning Analytics Engine removed `SaveDataAll`/`CubeSaveData`; the cloud engine persists automatically.
- `tm1_resolve_default_members` reports `confidence: "medium"` for a server-derived (single-root) default; `"high"` is reserved for an explicitly maintained default member.
- `tm1_bulk_upsert_elements` runs element writes concurrently, and its consolidation `components` list is documented as a full replace of the child set (omit it to leave existing children unchanged).

- **Breaking:** git tools use TM1's native `#region <Tab>` / `#endregion` code format (byte-identical to the server `Code` blob; nested user folds preserved). `.ti` files from earlier versions are no longer importable — re-export.
- `tm1_analyze_callgraph` output is now a typed, recursive schema.
- `tm1_get_all_processes_code` / `tm1_get_all_cube_rules` default-cap full-code responses at 50 objects, pushed server-side (`$top`) — the default call no longer dumps the whole model. `limit=0` restores uncapped; summary mode still surveys everything. New `countIsExact` output flag marks `count` as a lower bound when the server omits a total.

### Fixed

- `tm1_execute_process` reports the real TI outcome (via `tm1.ExecuteWithReturn`): runs finishing `CompletedWithMinorErrors` or aborted no longer read as clean success; the error log file is surfaced.
- `tm1_get_hierarchy` returns real consolidation edge weights from the Edges collection — previously every child weight was reported as `1` (wrong for e.g. P&L dims consolidating costs with `-1`).
- All user-facing lint/parser/v12-deprecation messages are now English (were German).
- README documents the actual `.env` resolution order (shell/MCP env > `DOTENV_CONFIG_PATH` > cwd > package root) — the old instructions could not work under `npx`.
- git import rejects malformed/unbalanced `#region` blobs instead of silently deploying partial code.
- v12: correct product version (`ProductVersion` scalar fallback); version coerced to 12 when instance-configured; rerooting hardened (instance URL-encode, `$`-injection guard, bounded IAM token exchange); `tm1_list_jobs` null-safe.
- MDX cell reads/writes escape `]` in cube/dimension/element names, so an element like `Q4]Adj` is addressed correctly instead of breaking or mis-targeting the cell.
- `tm1_write_cells` honors an explicit alternate hierarchy in a coordinate instead of always addressing the default hierarchy — previously a silent write to a same-named default-hierarchy member.

### Security

- MCP **resources** now mask secrets like the tool surface: `tm1://process/{name}/code` masks credential literals unconditionally; `tm1://server/info` no longer exposes the raw server configuration dump.
- `tm1_get_server_info` masks credentials in its `_raw` configuration dump.
- The HTTP transport matches the `/mcp` route exactly — a path like `/mcpFoo` no longer routes as MCP.
- v12 credentials (`clientSecret`/`accessToken`/`apiKey`/`camPassport`) redacted in logs.

## [1.0.4] - 2026-07-12

### Security

- `tm1_get_all_processes_code` masks credential literals by default (new
  `maskSecrets` flag) — it was the only code-returning tool without masking.
- ODBC connection strings (`oDBCConnection`, `PWD=`/`UID=` pairs) are masked
  by default in `tm1_get_process`, `tm1_get_process_datasource` (new
  `maskSecrets` flag) and the git-export `.json`; previously only the
  `password` field was stripped.
- Local-file confinement (`TM1_LOCAL_FILE_ROOT`) is symlink-aware: targets are
  `realpath`-checked against the resolved root.
- HTTP transport refuses a non-loopback bind (`TM1_MCP_HTTP_HOST`) without
  `TM1_MCP_HTTP_TOKEN`; loopback stays warn-only.

### Added

- `tm1_get_all_processes_code` `summary` mode: per-process line metrics
  instead of code bodies.
- Every tool carries an auto-derived human-readable `title`
  (`tm1_get_process_code` → "Get Process Code").

### Fixed

- Output-schema drift returns an `isError` tool result instead of a raw
  JSON-RPC protocol error.
- `tm1_analyze_chore_graph` not-found warning conforms to the output schema
  again (was rejected by strict validation, so it never reached the client).
- Git/pro export create missing target directories instead of raw `ENOENT`.

### Changed

- **Breaking:** input params renamed for cross-tool consistency —
  `tm1_bulk_upsert_elements` `hierarchy` → `hierarchyName`; the chore family
  (`create/delete/execute/toggle/update_chore`, `analyze_chore_graph`) now
  uniformly takes `choreName` (was `name`; analyze was `chore`). MCP clients
  re-read schemas per session and pick the new names up automatically.
- `tm1_get_process` declares a strict `outputSchema` like its siblings.
- `tm1_get_descendants`: `topN` cap (default 1000) + `truncated` flag —
  no more full-dimension dumps from a root consolidation.
- `tm1_get_process` fetches its enabled sections in parallel (was up to 5
  sequential REST calls).
- Publishing runs a clean `prepack` (`rm -rf dist && npm run build`); release
  flow documented in `RELEASING.md`.
- `tm1_export_process_to_git` with `writeToDir` returns metadata only (no
  inline `json`/`ti` echo); inline export unchanged. Mirrors
  `tm1_import_process_from_git`.

## [1.0.3] - 2026-07-05

Audit + live-sweep release, plus the process `HasSecurityAccess` read-side and
a git-export format alignment. Bundles the 2026-07-03 "beyond the basics" audit
fixes (transport lifecycle, cellset leak, error honesty, confirm-guard
coverage) and tool gaps found while sweeping ~35 tools against a production
TM1 11.8 server; the read-side of `HasSecurityAccess` (the write path landed in
the same release); and the git-export `.json` moved to TM1's native OData
shape. Behavior changes are called out below.

### ⚠️ Behavior change

- `tm1_export_process_to_git` now emits the `.json` in TM1's OData-native
  shape: top-level order `name, hasSecurityAccess, dataSource, parameters,
  variables`, and parameter objects as `name, prompt, value, type`. The
  parameter default uses the OData-native key **`value`** (previously the
  internal name `defaultValue`). `tm1_import_process_from_git` reads `value`
  and still accepts legacy `defaultValue` files for back-compat. The change is
  confined to the git file format; the internal contract and
  `tm1_upsert_process` input remain `defaultValue`. JSON key order is cosmetic
  — import parses by key, so the round-trip is unaffected.

- The `confirm: true` guard now covers the **entire** object-destruction
  surface: `tm1_delete_element`, `tm1_delete_hierarchy`, `tm1_delete_subset`,
  `tm1_delete_view`, `tm1_delete_chore`, `tm1_delete_client`,
  `tm1_delete_file`, and `tm1_remove_client_group` join the previously guarded
  deletes. Calls without `confirm: true` are rejected with a hint (a unit test
  gates the tool set so new destructive tools cannot ship unguarded).
- `tm1_write_cells` reports partial failures honestly: `allSettled` semantics
  with `{ written, failed, notAttempted }` instead of failing the whole batch
  on the first bad cell.

### Added

- Git-process roundtrip carries `HasSecurityAccess`: `tm1_export_process_to_git`
  reads and emits it, `tm1_import_process_from_git` applies it (PATCH, only
  when declared in the file — existing server values are preserved otherwise),
  and `tm1_upsert_process` accepts it as an input field. `Caption` was
  evaluated and deliberately left out: TM1 offers no reliable write path
  (`}ElementAttributes_}Processes` is absent on attribute-less dimensions), so
  a lossy field is not pretended to be lossless.
- `tm1_get_process` — a native full read of a TI process, the read-twin of
  `tm1_upsert_process`. One call returns the four code tabs, parameters,
  variables, datasource, and the `HasSecurityAccess` flag using the same field
  names as `upsert_process`. Every part sits behind an include-flag (all
  default `true`) that gates its REST call, so a caller can skip parts it does
  not need; `maskSecrets` and `stripComments` mirror `tm1_get_process_code`.
  For git persistence use `tm1_export_process_to_git` instead — this tool is
  for reading/understanding a process, not serialization.
- `tm1_get_all_processes_code` now carries each process's `hasSecurityAccess`
  flag per row, so the audit bulk-load can answer which processes run elevated
  (previously the flag was readable only through the git export).
- `tm1_get_process_code` gains an opt-in `includeSecurityAccess` flag (default
  `false`, so pure code reads stay a single request); when `true` it adds the
  `hasSecurityAccess` field via a dedicated metadata GET.
- `tm1_validate_process_refs` now resolves much more of the real-world TI
  surface: `DIMIX`, `CellIncrementN`, `CellPutProportionalSpread`,
  `ViewZeroOut`, `CubeClearData`; cube/dimension args in position 2
  (`CellPutN/S`, `AttrPutN/S`, `ElementSecurityPut`) are extracted with a
  paren/quote walker that handles nested function calls, multi-line calls, and
  TI `''` escapes; and variable object names bound to a single literal
  (`sCube = 'Sales'; CellGetN(sCube, ...)`) resolve through the per-process
  variable environment. Params, datasource variables, and reassigned
  variables stay conservatively unresolved — no false positives.
- HTTP transport (Streamable) builds an isolated server+transport pair per
  request instead of sharing one across sessions.

### Fixed

- Read-path cellsets (`tm1_get_view`, `tm1_execute_mdx`, sampling) are freed
  on the server after use — long-lived sessions no longer leak TM1 memory.
- Service layer propagates systemic transport errors (auth loss, outages)
  instead of degrading them to empty results (`exists()` probes pinned to
  404-only, callgraph/audit tools fail loud on outage).
- `tm1_execute_process`: client-side aborts are reported as *unconfirmed*
  (with a list/cancel-thread hint) instead of pretending the process failed;
  TI failure status keeps the `isError` flag.
- Session manager: stale-cookie re-auth short-circuits the 401 storm when
  many parallel requests race; keep-alive no longer clears a fresh cookie.
- `tm1_check_process_code`: syntax errors return a self-describing
  `VALIDATION_ERROR` payload (short message + actionable hint) instead of a
  generic `TM1_ERROR` envelope with the whole payload duplicated into
  `message`; the isError normalizer no longer falls back to raw-JSON
  duplication for any tool.
- OData key segments with embedded quotes are escaped in the rules linter;
  `]` is escaped in attribute-value MDX.
- `TM1_MODE` parsing is case-insensitive and fails fast on unknown values
  (a typo no longer silently granted read-write).
- Crash exit: `uncaughtException` terminates with exit code 1 (was 0), so
  supervisors detect the failure.
- Element "already exists" detection pinned cross-version (v11 HTTP 400 vs
  409) with a unit test, keeping `tm1_bulk_upsert_elements` idempotent.
- Masking property tests exercise the real logger construction path (a fake
  copy had let redaction regressions slip); `Cookie` headers joined the
  redaction list.

## [1.0.2] - 2026-07-02

Hardening release: security, bounded outputs, robustness, and internal
layering. Two output-shape changes are noted below — they affect how a client
reads results, though in practice an MCP agent reads the envelope dynamically.

### ⚠️ Output-shape changes

- `tm1_get_view` now returns a paginated envelope
  (`{ items, total, count, offset, has_more, next_offset, axes }`) instead of a
  raw cellset, and paginates by default. Pass `fetchAll: true` (or `limit: 0`)
  for the full cellset. The cell array moved from `cells` to `items`.
- `tm1_resolve_default_member` was removed; use `tm1_resolve_default_members`
  with a single-item array (`items: [{ dimensionName }]`). The resolved member
  is `results[0].resolved.name` (content is identical to the old tool).

### Added

- `tm1_get_view`: `format='markdown'` pivot-grid/flat-table rendering plus
  `limit`/`offset`/`fetchAll` pagination (`$top`/`$skip` pushed server-side),
  reusing the `tm1_execute_mdx` envelope.
- `tm1_get_hierarchy`: default element cap with a `truncated` flag on cut output.
- Code-reading TI tools (`tm1_get_process_code`, `tm1_export_process_to_pro`,
  `tm1_export_process_to_git`, `tm1_diff_processes`, `tm1_diff_process_with_file`)
  gain a `maskSecrets` flag (default `true`) that masks inline ODBC/connection
  credentials before returning or writing code.
- outputSchema byte-budget CI gate (`lint:output-schema-budget`) guarding the
  tools/list payload against schema bloat; wired into `npm run verify` and CI.

### Changed

- Tool responses now emit compact JSON (disk artifacts stay pretty-printed),
  cutting every large response body.
- Trimmed verbose top-level tool descriptions that restated per-field docs.
- `TM1Client` uses composition over inheritance so the raw transport surface is
  no longer reachable from the tools layer (compiler-enforced, not just lint).

### Removed

- `tm1_resolve_default_member` (merged into `tm1_resolve_default_members`);
  tool count 112 → 111.

### Fixed

- Inline ODBC/connection-string credentials in TI code are now masked in the
  five code-reading tools (previously returned — and for git export, written to
  disk — in plaintext).
- Transaction-log windowing/probe paths no longer swallow connection outages or
  permission denials as an empty "no data in range" result.
- Network-error classification uses `err.cause.code` (undici) instead of brittle
  message-substring matching that varied by Node version and locale.
- `asOutputSchema` no longer reads Zod's private `_def`; uses the public
  accessor and pins Zod to an exact version with a regression test.

## [1.0.1] - 2026-06-30

### Added

- `tm1_trace_data_flow`: new analysis tool that traces a cube's data flow in one
  call instead of `analyze_object_usage` + N× `get_process_code`. `downstream`
  lists processes that read the cube and the cubes they write to; `upstream`
  lists processes that write the cube and where they source data. Combines
  code-level CellGet/CellPut/DB access with each process's datasource (one bulk
  OData fetch), so view-sourced reads with no CellGet are caught too.

- `tm1_get_message_log`: each entry now surfaces an optional `errorFile` field —
  the TI error filename parsed out of the message text — so it can be passed
  straight to `tm1_get_error_log_content` without manual string-copying.
- `tm1_sample_cells`: opt-in `includeStrings` flag to sample String value
  fields. Swaps NON EMPTY for a `<> ""` FILTER and scans all members including
  consolidations (string values do not roll up and can sit on C elements). A
  zero-result numeric run now hints at the flag.
- `tm1_get_process_code`: opt-in `stripComments` flag that collapses runs of 4+
  consecutive comment lines into a `# [... N lines commented out ...]` marker to
  reduce dead-code context. Comment-heavy tabs surface a hint when not stripped.

### Fixed

- Corrected the read/write access taxonomy behind `tm1_analyze_object_usage` and
  `tm1_trace_data_flow`. Now classified: element/dimension attribute value access
  (`AttrPutN/S`, `ElementAttrPutN/S` writes; `ATTRN/S`, `AttrNL/SL`,
  `ElementAttrN/S/NL/SL` reads) and cube attributes (`CubeAttrPutN/S` writes,
  `CubeATTRNL/SL` reads). Removed classification of functions that do not exist in
  TM1 TI — `CellIncrement` (only `CellIncrementN`), `CubePutN/S`, `ViewPutN/S`,
  `CubeGetN/S`, `ViewGetN/S`, `ViewAttr*`, base-form `CubeAttrN/S`, `AttributeGet`,
  `AttributePut` — so they are no longer mis-counted as reads/writes. The bogus
  `CellIncrement` TI signature was also dropped.

## [1.0.0] - 2026-06-24

Initial public release.

### Architecture

- Service-composition architecture: all TM1 REST calls go through a service
  under `src/tm1-client/services/`; the `lint:no-flat-api` CI gate prevents
  regression to flat-client calls.
- 111 MCP tools across 12 categories (metadata, model building, dimension
  management, subsets, views, cell data, TI development, TI lifecycle,
  process execution, scheduling, security, operations, analysis).
- Four read-only MCP resources (`tm1://server/info`, `tm1://server/state`,
  `tm1://process/{name}/code`, `tm1://cube/{name}/rules`) with name-autocomplete
  completion callbacks.

### Transports

- stdio transport (default) for local Claude Code / Claude Desktop.
- Streamable HTTP transport (stateless `POST /mcp`) with DNS-rebinding
  protection, `Host`/`Origin` validation, and configurable bind host/port/origins.

### Authentication

- Native TM1 auth (`TM1_USER` / `TM1_PASSWORD`) is the default.
- CAM (Cognos Access Manager) login. Set `TM1_NAMESPACE` for namespace auth
  (sends `Authorization: CAMNamespace base64(user:password:namespace)`) or
  `TM1_CAM_PASSPORT` for a pre-obtained passport (sends
  `Authorization: CAMPassport <token>`, takes precedence and needs no
  user/password).

### Modes

- `TM1_MODE=readonly` (default) restricts tool registration to non-destructive
  tools for production instances; `readwrite` opts in to the full lifecycle.

### TI analysis

- `tm1_analyze_callgraph` — ExecuteProcess/RunProcess call tree with parameter
  env propagation, `mode='summary'` aggregates, and global fan-out/fan-in
  ranking when `start` is omitted.
- `tm1_audit_feeders` — static overfeeding heuristics S1–S5 plus a runtime
  fed/populated-ratio metric (`}StatsByCube` evidence) calibrated to the
  TM1 community (≥50× hint, ≥100× evidence); runtime evidence escalates static
  findings.
- `tm1_audit_naming` — bulk-scan TM1 objects against IBM Planning Analytics
  naming conventions (PA 2.0 + 3.1).
- `tm1_audit_complexity` — TI/rule complexity metrics plus an opt-in
  antipatterns lint scope (cognitive-style scoreV2, dead-assignment rule).
- `tm1_analyze_object_usage` (with `mode='summary'` per-source aggregation),
  `tm1_analyze_chore_graph`, `tm1_invalidate_callgraph_cache`,
  `tm1_find_orphan_dimensions`, `tm1_check_v12_readiness`.

### TI lifecycle (.pro)

- `tm1_import_pro_file`, `tm1_diff_process_with_file`, `tm1_install_pro_bundle`,
  `tm1_export_process_to_pro`, `tm1_upsert_process`, `tm1_diff_processes`.

### Pre-write validation

- `tm1_check_process_code`, `tm1_check_cube_rule`, `tm1_validate_process_refs`,
  `tm1_check_writable_coords`.

### Cell data and search

- `tm1_execute_mdx` with `format=markdown` pivot/flat rendering.
- `tm1_search_code` with `deduplicateByLine` and a `groupBy` (`'process'` |
  `'tab'`) match-count aggregation mode; `tm1_search_rules` regex search across
  cube rules.
- `tm1_list_error_logs` with a `groupBy='process'` audit-summary mode
  (per process `{count, firstSeen, lastSeen, spanDays, perDay}`).

### Reliability and performance

- Removed pretty-print JSON from tool output; gzip responses; method-aware
  timeout hints; parallel `writeCells`.
- Transaction-log query hardening: fail-fast preflight probe, Z-normalized
  `since` filter, and adaptive time-window backfill to avoid full-scan timeouts.
- TM1 security denials (HTTP 400) classified as `PERMISSION_DENIED`;
  HTTP transport distinguishes `LOCK_TIMEOUT` from `CONNECTION_FAILED`.
- Strict (`additionalProperties: false`) output schemas across tools.
- Secrets masked in tool output.
- `.env` is loaded from the package/repo root (the directory containing `dist/`)
  in addition to the current working directory, so MCP clients that spawn the
  server with their own cwd still pick up a repo `.env`. dotenv v17 startup tips
  are suppressed (`quiet`) so they cannot corrupt the stdio JSON-RPC stream.

### Security

- Host-file access for the `.pro` round-trip tools (`tm1_diff_process_with_file`,
  `tm1_validate_process_refs`, `tm1_export_process_to_pro`, `tm1_import_pro_file`,
  `tm1_install_pro_bundle`) is gated behind the `TM1_LOCAL_FILE_ROOT` environment
  variable and **disabled by default**. When unset, the `filePath` / `writeToFile`
  / `directory` parameters are rejected and the tools accept only inline
  `content`; when set, supplied paths must resolve within that root (no `..`
  traversal).
- `.env.example` ships with TLS verification on: `TM1_SSL_REJECT_UNAUTHORIZED`
  is commented out so the secure code default (`true`) applies unless a user
  deliberately opts out for self-signed certs.

### Documentation

- README, ARCHITECTURE, CONTRIBUTING, and SECURITY policy for open-source release.

### CI

- Quality gates: strict typecheck, ESLint, `lint:no-flat-api`,
  annotation-coverage, and tool-registration wiring.

[Unreleased]: https://github.com/flameY3T1/tm1-mcp-server/compare/v8.0.1...HEAD
[8.0.1]: https://github.com/flameY3T1/tm1-mcp-server/compare/v8.0.0...v8.0.1
[8.0.0]: https://github.com/flameY3T1/tm1-mcp-server/compare/v7.0.0...v8.0.0
[7.0.0]: https://github.com/flameY3T1/tm1-mcp-server/compare/v6.1.0...v7.0.0
[6.1.0]: https://github.com/flameY3T1/tm1-mcp-server/compare/v6.0.0...v6.1.0
[6.0.0]: https://github.com/flameY3T1/tm1-mcp-server/compare/v5.0.0...v6.0.0
[5.0.0]: https://github.com/flameY3T1/tm1-mcp-server/compare/v4.0.0...v5.0.0
[4.0.0]: https://github.com/flameY3T1/tm1-mcp-server/compare/v3.1.0...v4.0.0
[3.1.0]: https://github.com/flameY3T1/tm1-mcp-server/compare/v3.0.1...v3.1.0
[3.0.1]: https://github.com/flameY3T1/tm1-mcp-server/compare/v3.0.0...v3.0.1
[3.0.0]: https://github.com/flameY3T1/tm1-mcp-server/compare/v2.1.0...v3.0.0
[2.1.0]: https://github.com/flameY3T1/tm1-mcp-server/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/flameY3T1/tm1-mcp-server/compare/v1.0.4...v2.0.0
[1.0.4]: https://github.com/flameY3T1/tm1-mcp-server/compare/v1.0.3...v1.0.4
[1.0.3]: https://github.com/flameY3T1/tm1-mcp-server/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/flameY3T1/tm1-mcp-server/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/flameY3T1/tm1-mcp-server/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/flameY3T1/tm1-mcp-server/releases/tag/v1.0.0
