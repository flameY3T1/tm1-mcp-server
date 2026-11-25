// Dimension domain service. Owns the OData calls under /api/v1/Dimensions(...) —
// list, create, delete. Hierarchy and element operations live in their own
// sibling services. See docs/ARCHITECTURE.md for the layering.
import { TM1Error, TM1ErrorCode } from "../../types.js";
import type { Dimension } from "../../types.js";
import type { TM1HttpClient } from "../http.js";
import { freeCellset } from "./cellset-transform.js";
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

export type DefaultMemberSource =
  "defined" | "single_root" | "first_root" | "index_1";

export interface DefaultMemberResolution {
  dimension: string;
  hierarchy: string;
  resolved: { name: string; level: number };
  source: DefaultMemberSource;
  confidence: "high" | "medium" | "low";
  alternatives?: {
    roots: Array<{ name: string; level: number }>;
    indexOne?: string;
  };
  warning?: string;
}

/**
 * Decode a TM1 `}DimensionProperties.LAST_TIME_UPDATED` cell — a 14-digit
 * `YYYYMMDDHHMMSS` stamp in server-local time — to a naive-local ISO string
 * (no trailing `Z`, because the value carries no timezone). Returns null for
 * blank or non-conforming values.
 */
export function decodeTm1Timestamp(
  raw: string | number | null | undefined,
): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!/^\d{14}$/.test(s)) return null;
  return (
    `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` +
    `T${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}`
  );
}

/**
 * Normalize a user `changedSince` filter (a date or datetime, interpreted as
 * server-local — same basis as LAST_TIME_UPDATED) into the 14-digit form so
 * the two compare by plain string ordering. Date-only pads to start-of-day;
 * partial times pad missing fields with zero. Throws on fewer than 8 date
 * digits (need at least a full YYYY-MM-DD).
 */
export function normalizeChangedSince(input: string): string {
  const digits = input.replace(/\D/g, "");
  if (digits.length < 8) {
    throw new TM1Error({
      code: TM1ErrorCode.VALIDATION_ERROR,
      message: `Invalid changedSince '${input}': need at least a full date (e.g. 2026-04-01).`,
      details: input,
    });
  }
  return digits.padEnd(14, "0").slice(0, 14);
}

export interface DimensionListOpts extends NameFilterOpts {
  includeElementCount?: boolean;
  includeElementStats?: boolean;
  /** Set to slice server-side. Only legal when every active filter is in NameFilterOpts. */
  page?: PageOpts;
}

export class DimensionService {
  constructor(private readonly http: TM1HttpClient) {}

  /**
   * List all dimensions with their hierarchy names.
   * GET /api/v1/Dimensions?$expand=Hierarchies($select=Name)
   *
   * When opts.includeElementCount is true, the expand also requests
   * `Elements($count=true;$top=0)` so each Hierarchy returns
   * `Elements@odata.count` without paying for the full element list.
   * Single round-trip — drop-in for audit workflows that previously
   * called getHierarchy() N times just to size dimensions.
   *
   * When opts.includeElementStats is true, the server counts: one request per
   * element type with `Elements($filter=Type eq N;$count=true;$top=0)`, the
   * first also carrying `Levels($count=true;$top=0)`. TM1 rejects the string
   * form `Type eq 'Numeric'`, but the numeric code works on v11 and v12, and
   * the nested counts matched a full client-side count on every hierarchy of
   * both test servers (2026-11-25). This replaced listing every element with
   * its Type and Level, which measured 218 MB on a 340-dimension model.
   * Takes precedence over includeElementCount when both are set.
   */
  async list(opts?: {
    includeElementCount?: boolean;
    includeElementStats?: boolean;
  }): Promise<Dimension[]>;
  /**
   * Paged variant: with `page` set the *outer* /Dimensions collection is
   * sliced server-side, which is the only lever that bounds the
   * includeElementStats payload — a 340-dimension model measured 218 MB on the
   * full scan versus 101 MB for the first 50-dimension page. The nested
   * Elements expand is still unbounded per dimension (TM1 has no nested
   * aggregate that would give Type/Level counts without listing elements), so
   * the win is proportional to how many dimensions the page holds, not
   * constant.
   */
  async list(
    opts: DimensionListOpts & { page: PageOpts },
  ): Promise<Paged<Dimension>>;
  async list(
    opts: DimensionListOpts = {},
  ): Promise<Dimension[] | Paged<Dimension>> {
    // Filters are only emitted on the paged path; unpaged callers keep getting
    // the whole collection and filter in-process, so nothing changes for them.
    const filter =
      opts.page === undefined ? "" : filterClause(nameFilterPredicates(opts));
    type Response = {
      "@odata.count"?: number;
      value: Array<{
        Name: string;
        Hierarchies: Array<{
          Name: string;
          "Elements@odata.count"?: number;
          "Levels@odata.count"?: number;
        }>;
      }>;
    };
    const fetch = (expand: string): Promise<Response> =>
      this.http.request<Response>(
        "GET",
        `/api/v1/Dimensions?$expand=${expand}${filter}${pageClauses(opts.page)}`,
      );
    const typeCount = (code: number): string =>
      `Elements($filter=${encodeURIComponent(`Type eq ${code}`)};$count=true;$top=0)`;
    let response: Response;
    // Per-type counts of the stats path, keyed by `dim|hier` so the three
    // answers are joined by name, never by position.
    const typeCounts = new Map<string, number[]>();
    if (opts?.includeElementStats) {
      const [numeric, str, consolidated] = await Promise.all([
        fetch(
          `Hierarchies($select=Name;$expand=${typeCount(1)},Levels($count=true;$top=0))`,
        ),
        fetch(`Hierarchies($select=Name;$expand=${typeCount(2)})`),
        fetch(`Hierarchies($select=Name;$expand=${typeCount(3)})`),
      ]);
      response = numeric;
      [numeric, str, consolidated].forEach((r, t) => {
        for (const d of r.value) {
          for (const h of d.Hierarchies) {
            const key = `${d.Name}|${h.Name}`;
            const counts = typeCounts.get(key) ?? [0, 0, 0];
            counts[t] = h["Elements@odata.count"] ?? 0;
            typeCounts.set(key, counts);
          }
        }
      });
    } else if (opts?.includeElementCount) {
      response = await fetch(
        "Hierarchies($select=Name;$expand=Elements($count=true;$top=0))",
      );
    } else {
      response = await fetch("Hierarchies($select=Name)");
    }
    const items = response.value.map((d) => {
      const dim: Dimension = {
        name: d.Name,
        hierarchies: d.Hierarchies.map((h) => h.Name),
      };
      if (opts?.includeElementStats) {
        dim.elementStats = Object.fromEntries(
          d.Hierarchies.map((h) => {
            const [numeric, string, consolidated] = typeCounts.get(
              `${d.Name}|${h.Name}`,
            )!;
            return [
              h.Name,
              {
                total: numeric! + string! + consolidated!,
                numeric: numeric!,
                consolidated: consolidated!,
                string: string!,
                // TM1 counts one level for an empty hierarchy too; the old
                // client-side max(Level) gave 0 there, as this does.
                maxLevel: Math.max(0, (h["Levels@odata.count"] ?? 1) - 1),
              },
            ];
          }),
        );
      } else if (opts?.includeElementCount) {
        dim.elementCounts = Object.fromEntries(
          d.Hierarchies.map((h) => [h.Name, h["Elements@odata.count"] ?? 0]),
        );
      }
      return dim;
    });
    return opts.page === undefined
      ? items
      : { items, total: readCount(response) };
  }

  /**
   * Create a new dimension. TM1 11.8 does not auto-create the default
   * hierarchy from the POST body — we issue an explicit follow-up POST
   * and tolerate 409 (some versions create it automatically).
   * POST /api/v1/Dimensions
   */
  async create(name: string): Promise<void> {
    await this.http.request<void>("POST", "/api/v1/Dimensions", { Name: name });
    try {
      await this.http.request<void>(
        "POST",
        `/api/v1/Dimensions('${odataKey(name)}')/Hierarchies`,
        { Name: name },
      );
    } catch (err) {
      if (err instanceof TM1Error && err.httpStatus === 409) {
        return;
      }
      throw err;
    }
  }

  /**
   * Delete a dimension and all its hierarchies.
   * DELETE /api/v1/Dimensions('{name}')
   */
  async delete(name: string): Promise<void> {
    await this.http.request<void>(
      "DELETE",
      `/api/v1/Dimensions('${odataKey(name)}')`,
    );
  }

  /**
   * Read per-dimension last-modified timestamps from the `}DimensionProperties`
   * control cube (`LAST_TIME_UPDATED` measure) in a single MDX round-trip.
   * Returns a Map of dimension name → raw `YYYYMMDDHHMMSS` string (server-local);
   * decode with decodeTm1Timestamp(). Dimensions with a blank stamp are absent
   * from the map. This is a schema-change stamp (structure), bumped on element /
   * hierarchy / attribute edits — not a data-write stamp.
   */
  async getLastUpdatedMap(): Promise<Map<string, string>> {
    const mdx =
      "SELECT {[}DimensionProperties].[LAST_TIME_UPDATED]} ON 0, " +
      "NON EMPTY [}Dimensions].MEMBERS ON 1 FROM [}DimensionProperties]";
    const res = await this.http.request<{
      ID: string;
      Cells: Array<{ Value: string | number | null }>;
      Axes: Array<{ Tuples: Array<{ Members: Array<{ Name: string }> }> }>;
    }>(
      "POST",
      "/api/v1/ExecuteMDX?$expand=Cells($select=Value),Axes($expand=Tuples($expand=Members($select=Name)))",
      { MDX: mdx },
    );
    try {
      const map = new Map<string, string>();
      const rows = res.Axes?.[1]?.Tuples ?? [];
      rows.forEach((tuple, i) => {
        const name = tuple.Members[0]?.Name;
        const value = res.Cells[i]?.Value;
        if (name && value != null && String(value).trim() !== "") {
          map.set(name, String(value));
        }
      });
      return map;
    } finally {
      // Free the session-scoped cellset best-effort so this metadata read doesn't
      // leak TM1 server memory while keep-alive holds the session open.
      await freeCellset(this.http, res.ID);
    }
  }

  /**
   * Resolve a hierarchy's effective default member via a tiered cascade.
   * Designed for view/slicer construction where iterating tm1_get_hierarchy
   * across levels costs 3-8 round-trips per dimension.
   *
   * Tier 1: DefaultMember attribute (high confidence — explicitly maintained).
   * Tier 2: parentless roots (derived, not maintained) — single or multiple = medium.
   * Tier 3: insertion-order index 1 fallback (low confidence — flat/cyclic hierarchies).
   *
   * The `source` field tells callers whether the value is authoritative or inferred.
   * `alternatives.roots` is populated when multiple roots exist so callers can
   * disambiguate without a second round-trip.
   */
  async resolveDefaultMember(
    dimensionName: string,
    hierarchyName?: string,
  ): Promise<DefaultMemberResolution> {
    const hier = hierarchyName ?? dimensionName;
    const base = `/api/v1/Dimensions('${odataKey(dimensionName)}')/Hierarchies('${odataKey(hier)}')`;

    // Tier 1: explicit DefaultMember attribute.
    try {
      const dm = await this.http.request<
        { Name?: string; Level?: number } | undefined
      >("GET", `${base}/DefaultMember?$select=Name,Level`);
      if (dm && dm.Name) {
        return {
          dimension: dimensionName,
          hierarchy: hier,
          resolved: { name: dm.Name, level: dm.Level ?? 0 },
          source: "defined",
          confidence: "high",
        };
      }
    } catch (err) {
      // 404/204 = no default member set; fall through. Other errors bubble.
      if (!(
        err instanceof TM1Error &&
        (err.httpStatus === 404 || err.httpStatus === 204)
      )) {
        throw err;
      }
    }

    // Tier 2 & 3: enumerate elements with parents and classify.
    const elementsResp = await this.http.request<{
      value: Array<{
        Name: string;
        Level: number;
        Parents?: Array<{ Name: string }>;
      }>;
    }>(
      "GET",
      `${base}/Elements?$select=Name,Level&$expand=Parents($select=Name)`,
    );
    const elements = elementsResp?.value ?? [];
    if (elements.length === 0) {
      throw new TM1Error({
        code: TM1ErrorCode.NOT_FOUND,
        message: `Hierarchy '${dimensionName}.${hier}' has no elements or does not exist`,
      });
    }

    const roots = elements.filter((e) => !e.Parents || e.Parents.length === 0);
    // elements.length > 0 is guarded above
    const indexOne = elements[0]!.Name;

    if (roots.length === 1) {
      return {
        dimension: dimensionName,
        hierarchy: hier,
        resolved: { name: roots[0]!.Name, level: roots[0]!.Level },
        source: "single_root",
        // Derived server-fallback, not an explicitly maintained default → medium,
        // never tier-1 high. High is reserved for source "defined".
        confidence: "medium",
        warning:
          "DefaultMember attribute not maintained — resolved via unique parentless root.",
      };
    }

    if (roots.length > 1) {
      // Highest level first, then alphabetical for determinism.
      const sorted = [...roots].sort(
        (a, b) => b.Level - a.Level || a.Name.localeCompare(b.Name),
      );
      return {
        dimension: dimensionName,
        hierarchy: hier,
        resolved: { name: sorted[0]!.Name, level: sorted[0]!.Level },
        source: "first_root",
        confidence: "medium",
        alternatives: {
          roots: sorted.map((r) => ({ name: r.Name, level: r.Level })),
          indexOne,
        },
        warning: `DefaultMember not maintained — ${roots.length} parentless roots found; selected highest-level. Inspect alternatives.roots to disambiguate.`,
      };
    }

    // No roots: flat or cyclic hierarchy. TM1's own fallback is insertion-order index 1.
    return {
      dimension: dimensionName,
      hierarchy: hier,
      resolved: { name: indexOne, level: elements[0]!.Level ?? 0 },
      source: "index_1",
      confidence: "low",
      alternatives: { roots: [], indexOne },
      warning:
        "No parentless roots detected (flat or cyclic hierarchy). Falling back to first element by insertion order — verify suitability for view slicers.",
    };
  }
}
