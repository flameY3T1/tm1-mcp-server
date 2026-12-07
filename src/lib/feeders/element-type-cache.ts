/**
 * Consolidated-element cache for feeder audit heuristics.
 *
 * Answers `(dim, hierarchy, element) → consolidated?` via the hierarchy
 * service. One REST call per `(dim, hier)` pair; subsequent lookups hit the
 * in-memory set.
 *
 * A failed load is cached for the rest of the call: the common failure is
 * deterministic (TM1 reports a security denial as HTTP 400
 * `ObjectSecurityNoReadRights`), and retrying would cost one failing request
 * per feeder entry. The HTTP layer already retries throttling and expired
 * sessions. Concurrent lookups share one attempt.
 *
 * The read goes through `getConsolidatedNames` (`$filter=Type eq 3`), not a
 * read of every element with its type — the only question asked here is
 * "consolidated or not", and on a large dimension the leaves are the bulk.
 *
 * TM1 element name comparison is case-insensitive; normalize on both store and
 * lookup paths so positional/qualified mixing in feeders resolves correctly.
 */

interface HierarchyLike {
  getConsolidatedNames(
    dimensionName: string,
    hierarchyName: string,
  ): Promise<string[]>;
}

function normalize(s: string): string {
  return s.toLowerCase();
}

export class ElementTypeCache {
  private readonly slots = new Map<string, Promise<Set<string> | null>>();

  constructor(private readonly hierarchy: HierarchyLike) {}

  /** False also when the hierarchy could not be read: the heuristic then stays silent. */
  async isConsolidated(
    dim: string,
    hier: string,
    elem: string,
  ): Promise<boolean> {
    const slotKey = `${normalize(dim)}|${normalize(hier)}`;
    let slot = this.slots.get(slotKey);
    if (!slot) {
      slot = this.hierarchy.getConsolidatedNames(dim, hier).then(
        (names) => new Set(names.map(normalize)),
        () => null,
      );
      this.slots.set(slotKey, slot);
    }
    return (await slot)?.has(normalize(elem)) ?? false;
  }
}
