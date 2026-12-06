// A TI process can replace its stored datasource from the Prolog: the local
// variables DataSourceType, DatasourceNameForServer, DatasourceCubeview and
// DatasourceDimensionSubset, assigned there, are what the Metadata and Data
// tabs then read. On tm1-test 45 of 200 processes do it, most of Bedrock among
// them. Pure: no I/O.

import { splitMultiStatementLines } from "../complexity/process-metrics.js";
import { TI_DATASOURCE_TYPES } from "../pro-parser.js";
import { splitDimensionHierarchy, tm1NameEquals } from "../tm1-name.js";
import type { DataSourceEntry } from "./dataFlow.js";
import { joinContinuationLines } from "./tiParser.js";
import { neutralizeLine } from "./tokens.js";
import { ASSIGN_RE, buildProcessEnv } from "./variableEnv.js";

export type CodeDatasourceField = "type" | "server" | "view" | "subset";

/** One assignment as written, with its value when it is a constant. */
export interface CodeDatasourceValue {
  variable: string;
  expr: string;
  value?: string;
}

export type CodeDatasource = Partial<
  Record<CodeDatasourceField, CodeDatasourceValue>
>;

/** A datasource the Prolog sets to something only the run decides. */
export interface UnresolvedDatasource {
  process: string;
  variable: string;
  expr: string;
}

/** What a trace is about, to keep unrelated open datasources out of it. */
export interface TraceScope {
  cube: string;
  /** Set for an element trace. */
  dimension?: string;
}

const FIELD_OF: Record<string, CodeDatasourceField> = {
  datasourcetype: "type",
  datasourcenameforserver: "server",
  datasourcecubeview: "view",
  datasourcedimensionsubset: "subset",
};

/**
 * The datasource assignments of one Prolog, or undefined when it has none.
 * Values resolve as the callgraph resolves them (literals, constant `|`
 * concatenation); a parameter, a computed value, differing assignments or
 * an assignment under IF or WHILE leave `value` unset, and `expr` names every variant assigned. A
 * parameter's default is not used: it says nothing about what a caller
 * passes.
 */
export function extractCodeDatasource(
  prolog: string,
  paramNames: string[],
): CodeDatasource | undefined {
  if (!/datasource/i.test(prolog)) return undefined;
  // One statement per line, so `x =` with its value on the next line counts,
  // and so does `IF(c); x = 'a'; ENDIF;` written on one line.
  const text = splitMultiStatementLines(
    joinContinuationLines(
      prolog.split("\n").map((l) => l.replace(/\r$/, "")),
    ).join("\n"),
  ).text;
  const lines = text.split("\n");
  const env = buildProcessEnv(text, paramNames);
  const exprs = new Map<CodeDatasourceField, string[]>();
  const out: CodeDatasource = {};
  // An assignment inside IF or WHILE may not run: the stored value stays
  // possible, so the field has no single value.
  const conditional = new Set<CodeDatasourceField>();
  let depth = 0;
  for (const line of lines) {
    const code = neutralizeLine(line).trim();
    if (code === "") continue;
    if (/^(?:IF|WHILE)\s*\(/i.test(code)) depth++;
    else if (/^END(?:IF)?\s*;/i.test(code)) depth = Math.max(0, depth - 1);
    const m = ASSIGN_RE.exec(line);
    if (!m || m[2]!.startsWith("=")) continue;
    const field = FIELD_OF[m[1]!.toLowerCase()];
    if (!field) continue;
    if (depth > 0) conditional.add(field);
    const seen = exprs.get(field) ?? [];
    if (!seen.includes(m[2]!)) seen.push(m[2]!);
    exprs.set(field, seen);
    const b = env.vars.get(m[1]!.toLowerCase());
    out[field] = {
      variable: m[1]!,
      expr: seen.join(" / "),
      ...(b?.kind === "literal" && !conditional.has(field)
        ? { value: b.value }
        : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Whether an open assignment of this datasource can concern the trace. A
 * view (or an open type) reads a cube: it does when that cube is open or is
 * the traced one. A subset reads a dimension: only for an element trace,
 * when that dimension (`Dim` of `Dim:Hier`) is open or is the traced one. A
 * file or ODBC source never does.
 */
function concernsTrace(ds: DataSourceEntry, scope: TraceScope): boolean {
  const openOr = (name: string | undefined, want: string) =>
    name === undefined || tm1NameEquals(name, want);
  if (ds.type === "TM1CubeView" || ds.type === "Unknown")
    return openOr(ds.sourceName, scope.cube);
  if (ds.type === "TM1DimensionSubset")
    return (
      scope.dimension !== undefined &&
      openOr(
        ds.sourceName && splitDimensionHierarchy(ds.sourceName).dimension,
        scope.dimension,
      )
    );
  return false;
}

/**
 * Lay the Prolog's datasource over the stored one. Returns the datasource
 * each process really reads (marked `setInCode`), and every assignment whose
 * value only the run decides, for the fields that matter to the resulting
 * type — with a scope, only those that can concern that trace.
 */
export function applyCodeDatasources(
  stored: DataSourceEntry[],
  byProcess: Map<string, CodeDatasource>,
  scope?: TraceScope,
): { effective: DataSourceEntry[]; unresolved: UnresolvedDatasource[] } {
  const unresolved: UnresolvedDatasource[] = [];
  const effective = stored.map((ds): DataSourceEntry => {
    const cd = byProcess.get(ds.name.toLowerCase());
    if (!cd) return ds;
    const pick = (f: CodeDatasourceField, was: string | undefined) =>
      cd[f] ? cd[f].value : was;

    let type = ds.type;
    if (cd.type)
      type =
        TI_DATASOURCE_TYPES[(cd.type.value ?? "").toUpperCase()] ?? "Unknown";
    const next: DataSourceEntry = {
      name: ds.name,
      type,
      sourceName: pick("server", ds.sourceName),
      view: pick("view", ds.view),
      subset: pick("subset", ds.subset),
      setInCode: true,
    };
    if (scope && !concernsTrace(next, scope)) return next;

    const matters = new Set<CodeDatasourceField>(["type"]);
    if (type === "TM1CubeView" || type === "Unknown")
      matters.add("server").add("view");
    if (type === "TM1DimensionSubset" || type === "Unknown")
      matters.add("server").add("subset");
    for (const f of matters) {
      const v = cd[f];
      if (v && v.value === undefined)
        unresolved.push({
          process: ds.name,
          variable: v.variable,
          expr: v.expr,
        });
    }
    return next;
  });
  return { effective, unresolved };
}
