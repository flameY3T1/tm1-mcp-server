// A TI process can replace its stored datasource from the Prolog: the local
// variables DataSourceType, DatasourceNameForServer, DatasourceCubeview and
// DatasourceDimensionSubset, assigned there, are what the Metadata and Data
// tabs then read. On tm1-test 45 of 200 processes do it, most of Bedrock among
// them. Pure: no I/O.

import { TI_VAR } from "../ti-identifier.js";
import type { DataSourceEntry } from "./dataFlow.js";
import { neutralizeLine } from "./tokens.js";
import { buildProcessEnv } from "./variableEnv.js";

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

const FIELD_OF: Record<string, CodeDatasourceField> = {
  datasourcetype: "type",
  datasourcenameforserver: "server",
  datasourcecubeview: "view",
  datasourcedimensionsubset: "subset",
};

// DataSourceType values, as TI spells them, onto the REST type names.
const TYPE_OF: Record<string, string> = {
  view: "TM1CubeView",
  subset: "TM1DimensionSubset",
  characterdelimited: "ASCII",
  odbc: "ODBC",
  null: "None",
};

const ASSIGN_RE = new RegExp(
  `^\\s*(${TI_VAR})\\s*=\\s*(.+?)\\s*;?\\s*(?:#.*)?$`,
);

/**
 * The datasource assignments of one Prolog, or undefined when it has none.
 * Values resolve as the callgraph resolves them (literals, constant `|`
 * concatenation); a parameter, a computed value or differing assignments
 * leave `value` unset. A parameter's default is not used: it says nothing
 * about what a caller passes.
 */
export function extractCodeDatasource(
  prolog: string,
  paramNames: string[],
): CodeDatasource | undefined {
  const env = buildProcessEnv(prolog, paramNames);
  const out: CodeDatasource = {};
  for (const raw of prolog.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (neutralizeLine(line).trim() === "") continue;
    const m = ASSIGN_RE.exec(line);
    if (!m || m[2]!.startsWith("=")) continue;
    const field = FIELD_OF[m[1]!.toLowerCase()];
    if (!field) continue;
    const b = env.vars.get(m[1]!.toLowerCase());
    // Differing assignments (IF branches) name every variant they offer.
    const seen = out[field]?.expr.split(" / ") ?? [];
    const expr = seen.includes(m[2]!) ? seen : [...seen, m[2]!];
    out[field] = {
      variable: m[1]!,
      expr: expr.join(" / "),
      ...(b?.kind === "literal" ? { value: b.value } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Lay the Prolog's datasource over the stored one. Returns the datasource
 * each process really reads (marked `setInCode`), and every assignment whose
 * value only the run decides, for the fields that matter to the resulting
 * type.
 */
export function applyCodeDatasources(
  stored: DataSourceEntry[],
  byProcess: Map<string, CodeDatasource>,
): { effective: DataSourceEntry[]; unresolved: UnresolvedDatasource[] } {
  const unresolved: UnresolvedDatasource[] = [];
  const effective = stored.map((ds): DataSourceEntry => {
    const cd = byProcess.get(ds.name.toLowerCase());
    if (!cd) return ds;
    const pick = (f: CodeDatasourceField, was: string | undefined) =>
      cd[f] ? cd[f].value : was;

    let type = ds.type;
    if (cd.type)
      type = TYPE_OF[(cd.type.value ?? "").toLowerCase()] ?? "Unknown";
    const matters = new Set<CodeDatasourceField>(["type"]);
    if (type === "TM1CubeView" || type === "Unknown")
      ["server", "view"].forEach((f) => matters.add(f as CodeDatasourceField));
    if (type === "TM1DimensionSubset" || type === "Unknown")
      ["server", "subset"].forEach((f) =>
        matters.add(f as CodeDatasourceField),
      );
    for (const f of matters) {
      const v = cd[f];
      if (v && v.value === undefined)
        unresolved.push({
          process: ds.name,
          variable: v.variable,
          expr: v.expr,
        });
    }
    return {
      name: ds.name,
      type,
      sourceName: pick("server", ds.sourceName),
      view: pick("view", ds.view),
      subset: pick("subset", ds.subset),
      setInCode: true,
    };
  });
  return { effective, unresolved };
}
