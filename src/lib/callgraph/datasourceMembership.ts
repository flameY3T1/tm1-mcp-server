import { TM1Error, type ViewDefinition, type Subset } from "../../types.js";
import type { DataSourceEntry } from "./dataFlow.js";
import { elementKey } from "./referenceIndex.js";
import { extractMdxMemberRefs } from "./mdxMembers.js";
import { rethrowIfSystemic } from "../../tm1-client/services/fallback.js";
import { mapSettledWithConcurrency } from "../concurrency.js";
import { splitDimensionHierarchy } from "../tm1-name.js";

// Views and subsets fetched at once while preparing the membership pass.
const PREFETCH_CONCURRENCY = 8;

export type MembershipVia =
  | "view-mdx"
  | "view-native-title"
  | "view-native-expr"
  | "view-native-computed"
  | "subset-static"
  | "subset-mdx";

export interface DatasourceMembership {
  /** elementKey(dim, element) → processes that reach it through a datasource object. */
  byElement: Map<string, Array<{ process: string; via: MembershipVia }>>;
  /**
   * process → dimension (lowercased) → computed MDX selectors encountered
   * (Bucket C boundary; element identity not literal). The dimension key is
   * "*" when a selector cannot be tied to one axis/subset dimension (a
   * whole-MDX-VIEW datasource) — callers should treat "*" as unscoped/matches-any.
   */
  computedByProcess: Map<string, Map<string, Set<string>>>;
  /** per-object fetch failures (non-systemic); systemic errors are re-thrown. */
  fetchErrors: Array<{ process: string; object: string; message: string }>;
}

export interface MembershipDeps {
  getViewDefinition(cube: string, view: string): Promise<ViewDefinition>;
  getSubset(
    dimension: string,
    hierarchy: string,
    subset: string,
  ): Promise<Subset>;
  /** C1 (opt-in): resolve a computed axis set to its concrete member names, already scoped to `dimension`. */
  evaluateSetExpression?(
    cube: string,
    dimension: string,
    mdxSet: string,
  ): Promise<string[]>;
}

export async function buildDatasourceMembership(
  deps: MembershipDeps,
  dsList: DataSourceEntry[],
): Promise<DatasourceMembership> {
  const byElement = new Map<
    string,
    Array<{ process: string; via: MembershipVia }>
  >();
  const computedByProcess = new Map<string, Map<string, Set<string>>>();
  const fetchErrors: DatasourceMembership["fetchErrors"] = [];
  // C1: per-run cache keyed by (cube, lowercased expression) — avoids re-evaluating a shared axis
  // (cosmetically-different-cased identical sets share the cache; members still added with real casing).
  const evalCache = new Map<string, string[]>();

  const addMember = (
    process: string,
    dim: string,
    el: string,
    via: MembershipVia,
  ) => {
    const k = elementKey(dim, el);
    const arr = byElement.get(k) ?? [];
    if (!arr.some((e) => e.process === process && e.via === via))
      arr.push({ process, via });
    byElement.set(k, arr);
  };
  /** dim: owning dimension of the computed selector, or "*" when it cannot be tied to one axis (whole-MDX-VIEW). */
  const addComputed = (process: string, dim: string, names: string[]) => {
    if (names.length === 0) return;
    const dimLc = dim.toLowerCase();
    const byDim =
      computedByProcess.get(process) ?? new Map<string, Set<string>>();
    const set = byDim.get(dimLc) ?? new Set<string>();
    for (const n of names) set.add(n);
    byDim.set(dimLc, set);
    computedByProcess.set(process, byDim);
  };
  const addMdx = (
    process: string,
    mdx: string,
    via: MembershipVia,
    dim: string,
  ) => {
    const { members, computedSelectors } = extractMdxMemberRefs(mdx);
    for (const ref of members)
      addMember(process, ref.dimension, ref.element, via);
    addComputed(process, dim, computedSelectors);
  };
  const applySubset = (process: string, sub: Subset) => {
    if (sub.elements.length > 0) {
      for (const el of sub.elements)
        addMember(process, sub.dimensionName, el, "subset-static");
    } else if (sub.expression) {
      addMdx(process, sub.expression, "subset-mdx", sub.dimensionName);
    }
  };

  // Each view and subset is fetched once however many processes read it, up to
  // PREFETCH_CONCURRENCY at a time ahead of the ordered pass below, which then
  // reads them from the cache — so the result keeps the dsList order.
  const once = <R>(fn: (...a: string[]) => Promise<R>) => {
    const cache = new Map<string, Promise<R>>();
    return (...a: string[]): Promise<R> => {
      const key = a.map((s) => s.toLowerCase()).join("\u0000");
      let p = cache.get(key);
      if (!p) {
        p = fn(...a);
        cache.set(key, p);
      }
      return p;
    };
  };
  const getView = once((c, v) => deps.getViewDefinition(c, v));
  const getSubset = once((d, h, s) => deps.getSubset(d, h, s));
  await mapSettledWithConcurrency(dsList, PREFETCH_CONCURRENCY, async (ds) => {
    if (ds.type === "TM1CubeView" && ds.sourceName && ds.view) {
      const def = await getView(ds.sourceName, ds.view);
      if (def.type !== "Native" || !def.native) return;
      for (const ax of [...def.native.columns, ...def.native.rows]) {
        if (!ax.expression && ax.subsetName && ax.dimensionName) {
          await getSubset(
            ax.dimensionName,
            ax.hierarchyName ?? ax.dimensionName,
            ax.subsetName,
          ).catch(() => undefined);
        }
      }
    } else if (ds.type === "TM1DimensionSubset" && ds.subset && ds.sourceName) {
      const { dimension, hierarchy } = splitDimensionHierarchy(ds.sourceName);
      await getSubset(dimension, hierarchy, ds.subset);
    }
  });

  for (const ds of dsList) {
    try {
      if (ds.type === "TM1CubeView" && ds.sourceName && ds.view) {
        const def = await getView(ds.sourceName, ds.view);
        if (def.type === "MDX" && def.mdx) {
          // Whole-MDX-VIEW datasource: not tied to a single axis/dimension — unscoped sentinel.
          addMdx(ds.name, def.mdx, "view-mdx", "*");
        } else if (def.type === "Native" && def.native) {
          // Titles are pinned to exactly ONE member (selectedElement). TM1's
          // getDefinition also populates a title's subsetName (the subset the
          // pin was chosen from), but enumerating that subset would falsely
          // report every non-selected element as read. So titles contribute
          // ONLY the selected member — never expression/subsetName enumeration.
          for (const title of def.native.titles) {
            if (title.selectedElement && title.dimensionName) {
              addMember(
                ds.name,
                title.dimensionName,
                title.selectedElement,
                "view-native-title",
              );
            }
          }
          // Columns/rows iterate their full axis — every member is read.
          const axes = [...def.native.columns, ...def.native.rows];
          for (const ax of axes) {
            if (ax.expression) {
              const { members, computedSelectors } = extractMdxMemberRefs(
                ax.expression,
              );
              for (const ref of members)
                addMember(
                  ds.name,
                  ref.dimension,
                  ref.element,
                  "view-native-expr",
                );
              addComputed(ds.name, ax.dimensionName ?? "*", computedSelectors);
              // C1: if this axis is computed and a resolver is provided, resolve it exactly.
              if (
                computedSelectors.length > 0 &&
                deps.evaluateSetExpression &&
                ax.dimensionName
              ) {
                const cacheKey = `${ds.sourceName.toLowerCase()} ${ax.expression.toLowerCase()}`;
                let names = evalCache.get(cacheKey);
                if (names === undefined) {
                  try {
                    names = await deps.evaluateSetExpression(
                      ds.sourceName,
                      ax.dimensionName,
                      ax.expression,
                    );
                    evalCache.set(cacheKey, names);
                  } catch (evalErr) {
                    if (evalErr instanceof TM1Error) rethrowIfSystemic(evalErr);
                    fetchErrors.push({
                      process: ds.name,
                      object: `eval ${ds.sourceName}/${ax.dimensionName}`,
                      message:
                        evalErr instanceof Error
                          ? evalErr.message
                          : String(evalErr),
                    });
                    names = undefined;
                  }
                }
                if (names) {
                  for (const name of names)
                    addMember(
                      ds.name,
                      ax.dimensionName,
                      name,
                      "view-native-computed",
                    );
                }
              }
            } else if (ax.subsetName && ax.dimensionName) {
              const sub = await getSubset(
                ax.dimensionName,
                ax.hierarchyName ?? ax.dimensionName,
                ax.subsetName,
              );
              applySubset(ds.name, sub);
            }
          }
        }
      } else if (
        ds.type === "TM1DimensionSubset" &&
        ds.subset &&
        ds.sourceName
      ) {
        // dataSourceNameForServer: `Dim` or `Dim:Hier` (measured on 11.8).
        const { dimension, hierarchy } = splitDimensionHierarchy(ds.sourceName);
        const sub = await getSubset(dimension, hierarchy, ds.subset);
        applySubset(ds.name, sub);
      }
    } catch (e) {
      // rethrowIfSystemic classifies AUTH_FAILED/CONNECTION_FAILED/LOCK_TIMEOUT
      // TM1Errors as systemic (must propagate) and returns for expected
      // handleable TM1Errors (e.g. NOT_FOUND). It also rethrows any
      // non-TM1Error by design (fallback.ts: "programming errors, unexpected
      // throws" must never be swallowed by generic REST-fallback call sites).
      // Here the per-object fetch loop's contract is broader: ANY per-object
      // failure (TM1Error or not) is recorded, not thrown — only genuinely
      // systemic TM1Errors propagate. So only route TM1Error through the
      // shared systemic guard; non-TM1Error falls straight to fetchErrors.
      if (e instanceof TM1Error) rethrowIfSystemic(e);
      const object =
        ds.type === "TM1CubeView"
          ? `view ${ds.sourceName}/${ds.view}`
          : `subset ${ds.sourceName}/${ds.subset}`;
      fetchErrors.push({
        process: ds.name,
        object,
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }

  return { byElement, computedByProcess, fetchErrors };
}
