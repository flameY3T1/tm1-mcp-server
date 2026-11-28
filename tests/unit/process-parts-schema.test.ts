import { describe, it, expect } from "vitest";
import {
  dataSourceSchema,
  variablesSchema,
} from "../../src/lib/process-parts-schema.js";

// The exact field set a real ODBC source carries on the wire. Measured
// 2026-08-18 against two TM1 11.8.02900.8 instances: 29 ODBC processes, every
// one of them exposing these seven keys and nothing else.
const ODBC_WIRE_FIELDS = {
  type: "ODBC" as const,
  dataSourceNameForServer: "ProbeDsn",
  dataSourceNameForClient: "ProbeDsn",
  userName: "probe_user",
  password: "probe-secret",
  query: "SELECT 1 AS x",
  usesUnicode: true,
};

describe("dataSourceSchema", () => {
  it("accepts every field a real ODBC source has", () => {
    const parsed = dataSourceSchema.parse(ODBC_WIRE_FIELDS);
    expect(parsed).toEqual(ODBC_WIRE_FIELDS);
  });

  // oDBCConnection was in our model from the initial release and is not a TM1
  // field: 11.8 answers a write with 400 'unprocessed properties were
  // "oDBCConnection"', v12 takes the write and never returns the field. Strict
  // parsing turns both server behaviours into one named client-side error.
  it("takes only the two ASCII delimiter types TM1 knows", () => {
    for (const asciiDelimiterType of ["Character", "FixedWidth"]) {
      expect(
        dataSourceSchema.safeParse({ type: "ASCII", asciiDelimiterType })
          .success,
      ).toBe(true);
    }
    expect(
      dataSourceSchema.safeParse({ type: "ASCII", asciiDelimiterType: "Fixed" })
        .success,
    ).toBe(false);
  });

  it("rejects oDBCConnection, which TM1 has never had", () => {
    const result = dataSourceSchema
      .strict()
      .safeParse({ ...ODBC_WIRE_FIELDS, oDBCConnection: "DRIVER={x};" });

    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain("oDBCConnection");
  });

  it("is non-strict by default, so a read path can carry unknown server keys", () => {
    const parsed = dataSourceSchema.parse({
      ...ODBC_WIRE_FIELDS,
      someFutureField: "x",
    });
    expect(parsed).not.toHaveProperty("someFutureField");
  });
});

describe("variablesSchema", () => {
  const v = (name: string, position: number) => ({
    name,
    type: "String" as const,
    position,
  });

  // A column set to Ignore carries no variable, so positions 2 and 4 with
  // columns 1 and 3 ignored is a valid process (written and run on 11.8 and
  // 12.5, 2026-11-28).
  it("accepts gaps left by ignored columns", () => {
    expect(variablesSchema.safeParse([v("vB", 2), v("vD", 4)]).success).toBe(
      true,
    );
  });

  it("rejects position 0, which TM1 answers with 400", () => {
    expect(variablesSchema.safeParse([v("vA", 0)]).success).toBe(false);
  });

  // TM1 stores two variables on one position and both then read the same
  // column: the column meant for the second is lost without an error.
  it("rejects a repeated position and names the variable", () => {
    const result = variablesSchema.safeParse([v("vB", 2), v("vD", 2)]);
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toContain("'vD'");
    expect(result.error?.issues[0]?.path).toEqual([1, "position"]);
  });
});
