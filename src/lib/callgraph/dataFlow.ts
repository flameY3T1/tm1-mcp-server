// Pure data-flow tracer for tm1_trace_data_flow. No I/O.
//
// Combines the reference index (code-level CellGet/CellPut/DB cube access,
// already classified read/write) with a per-process datasource list (to catch
// reads that flow through a TM1CubeView datasource and leave no CellGet in the
// code). Answers, for one cube:
//   downstream — processes that READ it, and which cubes they WRITE to.
//   upstream   — processes that WRITE it, and where they SOURCE their data.

import { elementKey, type ReferenceIndex } from "./referenceIndex.js";
import { classifyAccess } from "./callGraph.js";
import { splitDimensionHierarchy, tm1NameEquals } from "../tm1-name.js";
import type { SubsetUsage } from "./subsetUsage.js";
import type {
  DatasourceMembership,
  MembershipVia,
} from "./datasourceMembership.js";

/** How a process touches a traced element (from in-code subset usage + datasource join). */
export type AccessKind = "source" | "write" | "zero-out" | "indeterminate";

export interface DataSourceEntry {
  name: string;
  type: string; // None | TM1CubeView | TM1DimensionSubset | ASCII | ODBC | TM1Process
  sourceName?: string | undefined; // dataSourceNameForServer (source cube/process for TM1CubeView/TM1Process)
  view?: string | undefined;
  subset?: string | undefined;
  /** The Prolog sets this datasource (see codeDatasource.ts). */
  setInCode?: boolean;
}

export type Direction = "upstream" | "downstream" | "both";

export interface UpstreamWriter {
  process: string;
  /** Cubes this writer reads from (code reads + a TM1CubeView datasource cube). */
  sourceCubes: string[];
  /** This writer's datasource type (where it pulls rows from). */
  datasourceType: string;
  /** For non-cube datasources (ASCII/ODBC/TM1Process/subset): a short source label. */
  externalSource?: string;
  /** The Prolog sets the datasource; datasourceType and sourceCubes follow it. */
  datasourceSetInCode?: true;
  /** In-code subset-membership elements this process manipulates (SubsetElementInsert/Add/Delete). */
  elements?: string[];
}

export interface DownstreamReader {
  process: string;
  /** Cubes this reader writes into. */
  targetCubes: string[];
  /** How the reader accesses the cube: code CellGet, a view datasource, or both. */
  readsVia: "code" | "datasource" | "both";
  /** The Prolog sets the datasource this reader reads through. */
  datasourceSetInCode?: true;
  /** In-code subset-membership elements this process manipulates (SubsetElementInsert/Add/Delete). */
  elements?: string[];
}

export interface DataFlowResult {
  cube: string;
  direction: Direction;
  upstream?: UpstreamWriter[];
  downstream?: DownstreamReader[];
  /** Present only when an element filter was supplied — processes that touch element (dimension, name). */
  element?: {
    dimension: string;
    name: string;
    processes: Array<{
      process: string;
      funcNames: string[];
      access: AccessKind[];
      via?: MembershipVia[];
    }>;
    /** Processes where this dimension has an UNRESOLVED element arg (element identity not statically known). */
    unresolvedInProcesses?: string[];
    /** Count of touching processes hidden because their only access classification was 'indeterminate' (opts.elementAccess default excludes it). */
    suppressedIndeterminate?: number;
    /** Processes whose datasource scopes elements via a computed selector (element identity not literally verifiable). */
    computedInProcesses?: string[];
    /** Datasource views/subsets that could not be read (missing cube, view or subset, or no rights). */
    datasourceFetchErrors?: Array<{
      process: string;
      object: string;
      message: string;
    }>;
    /** Honesty marker: what element resolution this result covers. */
    resolution: string;
  };
  counts: { upstream?: number; downstream?: number };
}

interface ProcessIO {
  orig: string;
  reads: Set<string>; // lowercased cube names
  writes: Set<string>; // lowercased cube names
  readsViaCode: boolean;
  readsViaDatasource: boolean;
  dsType: string;
  /** Lowercased source cube from a TM1CubeView datasource, if any. */
  dsSourceCube?: string;
  /** Label for a non-cube datasource. */
  externalSource?: string;
  dsSetInCode: boolean;
}

const lc = (s: string): string => s.toLowerCase();

/** Build per-process cube read/write sets from the index + datasource list. */
function buildProcessIO(
  index: ReferenceIndex,
  dsList: DataSourceEntry[],
  cubeOrig: Map<string, string>,
): Map<string, ProcessIO> {
  const io = new Map<string, ProcessIO>();
  const get = (name: string): ProcessIO => {
    const key = lc(name);
    let e = io.get(key);
    if (!e) {
      e = {
        orig: name,
        reads: new Set(),
        writes: new Set(),
        readsViaCode: false,
        readsViaDatasource: false,
        dsType: "None",
        dsSetInCode: false,
      };
      io.set(key, e);
    }
    return e;
  };

  // Datasource pass: every process, even ones with no cube code-refs.
  for (const ds of dsList) {
    const e = get(ds.name);
    e.dsType = ds.type;
    e.dsSetInCode = ds.setInCode === true;
    if (ds.type === "TM1CubeView" && ds.sourceName) {
      const cubeLc = lc(ds.sourceName);
      e.reads.add(cubeLc);
      e.readsViaDatasource = true;
      e.dsSourceCube = cubeLc;
      if (!cubeOrig.has(cubeLc)) cubeOrig.set(cubeLc, ds.sourceName);
    } else if (ds.type === "ASCII") {
      e.externalSource = "ASCII file";
    } else if (ds.type === "ODBC") {
      e.externalSource = "ODBC";
    } else if (ds.type === "TM1Process" && ds.sourceName) {
      e.externalSource = `process:${ds.sourceName}`;
    } else if (ds.type === "TM1DimensionSubset" && ds.sourceName) {
      e.externalSource = `subset:${ds.sourceName}`;
    }
  }

  // Code pass: classified cube reads/writes from the reference index.
  for (const r of index.all) {
    if (r.sourceKind !== "process" || r.targetKind !== "cube") continue;
    const access = classifyAccess(r.funcName, "process");
    if (access === "other") continue;
    const e = get(r.sourceName);
    const cubeLc = lc(r.targetName);
    if (!cubeOrig.has(cubeLc)) cubeOrig.set(cubeLc, r.targetName);
    if (access === "read") {
      e.reads.add(cubeLc);
      e.readsViaCode = true;
    } else {
      e.writes.add(cubeLc);
    }
  }

  return io;
}

/** In-code subset-membership element names a process manipulates, sorted & de-duped. */
function elementsForProcess(
  index: ReferenceIndex,
  processOrig: string,
): string[] {
  const refs = index.bySourceProcess.get(processOrig.toLowerCase()) ?? [];
  const names = new Set<string>();
  for (const r of refs) {
    if (r.targetKind === "element") names.add(r.targetName);
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

/**
 * Classify how a process accesses a traced element, joining in-code subset usage
 * (view-assign / zero-out / loop, from subsetUsageByProcess) with the process's own
 * datasource (dsList). `subsetsForElement` are the lowercased subset handles the
 * element was inserted into, within this one process. 'indeterminate' means the
 * subset was built but no downstream use could be classified — NOT proof of no use
 * (stored view/subset MDX outside this process is Bucket B, not resolved here).
 */
function classifyElementAccess(
  usageForProcess: Map<string, SubsetUsage> | undefined,
  subsetsForElement: string[],
  ds: DataSourceEntry | undefined,
  tracedDimension: string,
): AccessKind[] {
  const kinds = new Set<AccessKind>();
  for (const subLc of subsetsForElement) {
    const u = usageForProcess?.get(subLc);
    if (
      ds?.type === "TM1DimensionSubset" &&
      ds.subset?.toLowerCase() === subLc &&
      ds.sourceName !== undefined &&
      tm1NameEquals(
        splitDimensionHierarchy(ds.sourceName).dimension,
        tracedDimension,
      )
    )
      kinds.add("source");
    if (u) {
      for (const v of u.views) {
        if (v.zeroOut) kinds.add("zero-out");
        if (
          ds?.type === "TM1CubeView" &&
          v.view &&
          v.cube &&
          ds.view?.toLowerCase() === v.view.toLowerCase() &&
          ds.sourceName?.toLowerCase() === v.cube.toLowerCase()
        )
          kinds.add("source");
      }
      if (u.loopRead) kinds.add("source");
      if (u.loopZero) kinds.add("zero-out");
      else if (u.loopWrite) kinds.add("write");
    }
  }
  if (kinds.size === 0) kinds.add("indeterminate");
  return [...kinds].sort((a, b) => a.localeCompare(b));
}

/**
 * Trace data flow into/out of a cube. Case-insensitive cube matching; output
 * preserves original casing. Lists are sorted by process name.
 */
export function traceDataFlow(
  index: ReferenceIndex,
  dsList: DataSourceEntry[],
  cubeName: string,
  direction: Direction,
  opts?: {
    element?: { dimension: string; name: string };
    elementAccess?: AccessKind[];
    datasourceMembership?: DatasourceMembership;
  },
): DataFlowResult {
  const cubeOrig = new Map<string, string>();
  const io = buildProcessIO(index, dsList, cubeOrig);
  const targetLc = lc(cubeName);
  const canonical = cubeOrig.get(targetLc) ?? cubeName;
  const cubeLabel = (l: string): string => cubeOrig.get(l) ?? l;

  const result: DataFlowResult = { cube: canonical, direction, counts: {} };

  if (direction === "downstream" || direction === "both") {
    const readers: DownstreamReader[] = [];
    for (const e of io.values()) {
      if (!e.reads.has(targetLc)) continue;
      const targetCubes = [...e.writes]
        .filter((c) => c !== targetLc)
        .map(cubeLabel)
        .sort((a, b) => a.localeCompare(b));
      const readsVia: DownstreamReader["readsVia"] =
        e.readsViaCode && e.readsViaDatasource
          ? "both"
          : e.readsViaCode
            ? "code"
            : "datasource";
      const elements = elementsForProcess(index, e.orig);
      readers.push({
        process: e.orig,
        targetCubes,
        readsVia,
        ...(e.dsSetInCode && e.readsViaDatasource
          ? { datasourceSetInCode: true as const }
          : {}),
        ...(elements.length ? { elements } : {}),
      });
    }
    readers.sort((a, b) => a.process.localeCompare(b.process));
    result.downstream = readers;
    result.counts.downstream = readers.length;
  }

  if (direction === "upstream" || direction === "both") {
    const writers: UpstreamWriter[] = [];
    for (const e of io.values()) {
      if (!e.writes.has(targetLc)) continue;
      const sourceCubes = [...e.reads]
        .filter((c) => c !== targetLc)
        .map(cubeLabel)
        .sort((a, b) => a.localeCompare(b));
      const elements = elementsForProcess(index, e.orig);
      writers.push({
        process: e.orig,
        sourceCubes,
        datasourceType: e.dsType,
        ...(e.externalSource ? { externalSource: e.externalSource } : {}),
        ...(e.dsSetInCode ? { datasourceSetInCode: true as const } : {}),
        ...(elements.length ? { elements } : {}),
      });
    }
    writers.sort((a, b) => a.process.localeCompare(b.process));
    result.upstream = writers;
    result.counts.upstream = writers.length;
  }

  if (opts?.element) {
    const { dimension, name } = opts.element;
    const key = elementKey(dimension, name);
    const wanted = new Set<AccessKind>(
      opts.elementAccess ?? ["source", "write", "zero-out"],
    );

    // in-code (Phase 1/1.5): funcNames + subsets per process
    const perProc = new Map<
      string,
      { funcNames: Set<string>; subsets: Set<string> }
    >();
    for (const r of index.byElement.get(key) ?? []) {
      const e = perProc.get(r.sourceName) ?? {
        funcNames: new Set<string>(),
        subsets: new Set<string>(),
      };
      if (r.funcName) e.funcNames.add(r.funcName);
      if (r.subset) e.subsets.add(r.subset.toLowerCase());
      perProc.set(r.sourceName, e);
    }

    // Bucket B: stored view/subset datasource membership → via tags per process (a datasource IS a read).
    const dsVia = new Map<string, Set<MembershipVia>>();
    for (const hit of opts.datasourceMembership?.byElement.get(key) ?? []) {
      const set = dsVia.get(hit.process) ?? new Set<MembershipVia>();
      set.add(hit.via);
      dsVia.set(hit.process, set);
    }

    const dsByProc = new Map<string, DataSourceEntry>();
    for (const d of dsList) dsByProc.set(d.name.toLowerCase(), d);

    const allProcs = new Set<string>([...perProc.keys(), ...dsVia.keys()]);
    let suppressedIndeterminate = 0;
    const processes: Array<{
      process: string;
      funcNames: string[];
      access: AccessKind[];
      via?: MembershipVia[];
    }> = [];
    for (const process of allProcs) {
      const e = perProc.get(process);
      const usage = index.subsetUsageByProcess.get(process.toLowerCase());
      const accessSet = new Set<AccessKind>(
        e
          ? classifyElementAccess(
              usage,
              [...e.subsets],
              dsByProc.get(process.toLowerCase()),
              dimension,
            )
          : [],
      );
      const via = [...(dsVia.get(process) ?? [])].sort((a, b) =>
        a.localeCompare(b),
      );
      if (via.length) accessSet.add("source"); // stored view/subset datasource = read
      if (accessSet.size === 0) accessSet.add("indeterminate");
      const access = [...accessSet].sort((a, b) => a.localeCompare(b));
      if (!access.some((a) => wanted.has(a))) {
        if (access.length === 1 && access[0] === "indeterminate")
          suppressedIndeterminate++;
        continue;
      }
      const funcNames = [...(e?.funcNames ?? [])].sort((a, b) =>
        a.localeCompare(b),
      );
      processes.push(
        via.length
          ? { process, funcNames, access, via }
          : { process, funcNames, access },
      );
    }
    processes.sort((a, b) => a.process.localeCompare(b.process));

    const unresolvedInProcesses = [
      ...index.unresolvedElementRefsBySourceProcess.entries(),
    ]
      .filter(([, list]) =>
        list.some(
          (u) => (u.dimension ?? "").toLowerCase() === dimension.toLowerCase(),
        ),
      )
      .map(([proc]) => proc)
      .sort((a, b) => a.localeCompare(b));

    // Scope to the traced dimension: a process is only noise-flagged if it has a computed
    // selector on THIS dimension, or an unscoped ("*") one (whole-MDX-VIEW datasource, not
    // tied to a single axis). Excludes processes whose computed selectors are on other axes
    // (e.g. a computed [Time] selector must not surface while tracing a [Region] element).
    const dimLc = dimension.toLowerCase();
    const computedInProcesses = [
      ...(opts.datasourceMembership?.computedByProcess.entries() ?? []),
    ]
      .filter(([, byDim]) => byDim.has(dimLc) || byDim.has("*"))
      .map(([proc]) => proc)
      .sort((a, b) => a.localeCompare(b));

    const datasourceFetchErrors = opts.datasourceMembership?.fetchErrors ?? [];

    result.element = {
      dimension,
      name,
      processes,
      ...(unresolvedInProcesses.length ? { unresolvedInProcesses } : {}),
      ...(suppressedIndeterminate ? { suppressedIndeterminate } : {}),
      ...(computedInProcesses.length ? { computedInProcesses } : {}),
      ...(datasourceFetchErrors.length ? { datasourceFetchErrors } : {}),
      resolution:
        "access from in-code subset usage (view-assign/zero-out/loop) + datasource; view/subset datasources, stored or set in the Prolog, resolved (native-title/static exact, MDX by literal member); computed selectors (TM1FILTERBY*/DESCENDANTS/…) flagged in computedInProcesses, not resolved; 'indeterminate' = built but not classifiable, not evidence the element goes untouched." +
        (datasourceFetchErrors.length
          ? ` (${datasourceFetchErrors.length} datasource object(s) could not be read, see datasourceFetchErrors)`
          : ""),
    };
  }

  return result;
}
