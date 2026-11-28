// Live validation for the 2026-08-09 performance/robustness fixes (P5, P8,
// P10) and for BatchService against a real envelope. The unit suites prove the
// logic against mocks; these prove the same paths behave against a real TM1
// server.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  getHarness,
  LIVE_ENABLED,
  SANDBOX,
  type LiveHarness,
} from "./harness.js";
import { TM1Error } from "../../src/types.js";

const PROBE_DIM = `${SANDBOX}_P8_DIM`;

describe.skipIf(!LIVE_ENABLED)("live: perf fixes 2026-08-09", () => {
  let h: LiveHarness;
  beforeAll(async () => {
    h = await getHarness();
  });

  afterAll(async () => {
    await h.call("tm1_delete_dimension", {
      dimensionName: PROBE_DIM,
      confirm: PROBE_DIM,
    });
  });

  // ---- $batch: a refused envelope is an error, and the next one still works --
  describe("$batch envelopes", () => {
    it("surfaces a refused envelope as a TM1Error and serves the next one", async () => {
      // Duplicate correlation ids: v12 refuses the envelope with 400, v11
      // tolerates them. Either way the connection keeps serving batches.
      const dup = await h.client.batch
        .execute([
          { id: "dup", method: "GET", path: "/api/v1/Configuration" },
          { id: "dup", method: "GET", path: "/api/v1/Configuration" },
        ])
        .then(
          () => "accepted",
          (err: unknown) => err,
        );
      if (dup !== "accepted") expect(dup).toBeInstanceOf(TM1Error);

      const results = await h.client.batch.execute([
        {
          id: "r1",
          method: "GET",
          path: "/api/v1/Configuration/ProductVersion",
        },
      ]);
      expect(results).toHaveLength(1);
      expect(results[0].id).toBe("r1");
      expect(typeof results[0].status).toBe("number");
    });
  });

  // ---- P10: consolidated names filtered server-side ------------------------
  describe("P10 — getConsolidatedNames returns consolidations only", () => {
    it("names only elements TM1 itself types as consolidated", async () => {
      const dims = await h.ok("tm1_list_dimensions", { limit: 25 });
      const names: string[] = (dims.json.items ?? []).map(
        (d: { name: string }) => d.name,
      );
      if (names.length === 0) {
        // A bare v12 database has no user dimensions, so nothing to check.
        console.log("[P10] model has no user dimensions — nothing to check");
        return;
      }

      let checked = 0;
      for (const dim of names) {
        let consolidated: string[];
        try {
          consolidated = await h.client.hierarchies.getConsolidatedNames(
            dim,
            dim,
          );
        } catch {
          continue; // alternate hierarchy naming or no read rights — try next
        }
        if (consolidated.length === 0) continue;
        // Cross-check with the keyed per-element read, a different route.
        for (const name of consolidated.slice(0, 5)) {
          const e = await h.client.elements.getType(dim, dim, name);
          expect(e?.type).toBe("Consolidated");
        }
        console.log(`[P10] ${dim}: ${consolidated.length} consolidated`);
        checked++;
        break;
      }
      if (checked === 0) console.log("[P10] no consolidations in first dims");
    });
  });

  // ---- P5: consistency fan-out ---------------------------------------------
  describe("P5 — audit_complexity consistency scope fans out", () => {
    it("beats a serial walk of the same per-process reads", async () => {
      const list = await h.ok("tm1_list_processes", { limit: 500 });
      const procs: string[] = (list.json.items ?? []).map(
        (p: { name: string }) => p.name,
      );
      if (procs.length < 8) {
        console.log(`[P5] only ${procs.length} processes — timing not telling`);
        return;
      }

      // Measure one round-trip to get this server's per-call latency.
      const t0 = Date.now();
      await h.client.processes.getVariables(procs[0]);
      const singleMs = Math.max(1, Date.now() - t0);

      const t1 = Date.now();
      const res = await h.ok("tm1_audit_complexity", {
        scope: ["consistency"],
      });
      const fanOutMs = Date.now() - t1;

      const serialEstimateMs = singleMs * procs.length;
      console.log(
        `[P5] ${procs.length} processes: single=${singleMs}ms, ` +
          `serial estimate=${serialEstimateMs}ms, actual=${fanOutMs}ms`,
      );
      expect(res.isError).toBe(false);
      // 8 in flight; allow generous slack for server-side contention and the
      // scope's own aggregation work, but a serial walk cannot land here.
      expect(fanOutMs).toBeLessThan(serialEstimateMs);
    });
  });

  // ---- P8: byte-capped chunking still upserts correctly --------------------
  describe("P8 — byte-capped $batch chunking", () => {
    it("bulk-upserts across chunk boundaries without loss", async () => {
      await h.ok("tm1_create_dimension", {
        dimensionName: PROBE_DIM,
        elements: [{ name: "Seed", type: "Numeric" }],
      });

      // Long names inflate per-sub-request bytes; 250 elements also crosses the
      // 200-request count cap, so both bounds are exercised in one call.
      const pad = "N".repeat(180);
      const elements = Array.from({ length: 250 }, (_, i) => ({
        name: `E${String(i).padStart(4, "0")}_${pad}`,
        type: "Numeric" as const,
      }));

      const up = await h.ok("tm1_bulk_upsert_elements", {
        dimensionName: PROBE_DIM,
        elements,
      });
      expect(up.isError).toBe(false);

      const { names } = await h.client.elements.scanElementNames(
        PROBE_DIM,
        PROBE_DIM,
        { pageSize: 1000, maxScan: 1000 },
      );
      const created = names.filter((n) => n.startsWith("E")).length;
      console.log(`[P8] upserted 250, found ${created} back`);
      expect(created).toBe(250);
    });
  });
});
