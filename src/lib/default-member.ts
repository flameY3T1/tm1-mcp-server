// How to label the default member TM1 uses when no stored default names it.
// Pure: the dimension service reads, this decides.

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
 * Unset, TM1 takes the first parentless element in insertion order
 * (measured on 11.8 and 12.5), which may be a stray leaf. `roots` is a sample
 * of the parentless elements, highest level first, so its first entry tells
 * whether the hierarchy has any consolidated root; `rootCount` is the total.
 */
export function inferredDefaultMember(input: {
  dimension: string;
  hierarchy: string;
  resolved: { name: string; level: number };
  /** The stored default, when one is set but not in effect. */
  stored: string | null;
  roots: Array<{ name: string; level: number }>;
  rootCount: number;
}): DefaultMemberResolution {
  const { dimension, hierarchy, resolved, stored, roots, rootCount } = input;
  const head = { dimension, hierarchy, resolved };
  const lead = stored
    ? `Stored default member '${stored}' is not in effect (element missing, or the hierarchy was not refreshed)`
    : "DefaultMember not maintained";
  const sample = `alternatives.roots${rootCount > roots.length ? ` (top ${roots.length} of ${rootCount}, highest level first)` : ""}`;
  if (rootCount === 1) {
    return {
      ...head,
      source: "single_root",
      confidence: "medium",
      warning: `${lead} — TM1 uses its unique parentless root.`,
    };
  }
  if ((roots[0]?.level ?? 0) === 0) {
    return {
      ...head,
      source: "index_1",
      confidence: "low",
      alternatives: { roots, indexOne: resolved.name },
      warning: `${lead} in a flat hierarchy — TM1 uses its first element '${resolved.name}'. That can be intended (a first version or scenario), but set the default or pin the slicer if it is not.`,
    };
  }
  if (resolved.level === 0) {
    return {
      ...head,
      source: "first_root",
      confidence: "low",
      alternatives: { roots },
      warning: `${lead} — TM1 uses leaf '${resolved.name}', the first parentless element in insertion order, although consolidated roots exist. A view that leaves this dimension out shows that one leaf only. The consolidated candidates lead ${sample}.`,
    };
  }
  return {
    ...head,
    source: "first_root",
    confidence: "medium",
    alternatives: { roots },
    warning: `${lead} — TM1 uses '${resolved.name}', the first of ${rootCount} parentless roots in insertion order. Inspect ${sample} to pick another.`,
  };
}
