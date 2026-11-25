import { describe, it, expect } from "vitest";
import { serializeNode } from "../../src/lib/callgraph/serialize.js";
import type { CallGraphNode } from "../../src/lib/callgraph/callGraph.js";

// Invented credential value; must never survive a masked serialization.
const SECRET = "q7Zr2-not-real";

function tree(): CallGraphNode {
  const child: CallGraphNode = {
    process: "Child.Proc",
    cycle: false,
    children: [],
    incomingEdge: {
      caller: "Root.Proc",
      callee: "Child.Proc",
      section: "prolog",
      line: 3,
      funcName: "ExecuteProcess",
      snippet: `sPassword = '${SECRET}';`,
      params: [
        {
          name: "pPassword",
          resolution: { kind: "literal", value: SECRET },
          valueRaw: `'${SECRET}'`,
        },
        {
          name: "pRegion",
          resolution: { kind: "literal", value: "North" },
          valueRaw: "'North'",
        },
      ],
      effectiveParams: [
        {
          name: "pPassword",
          effective: { kind: "literal", value: SECRET },
          valueRaw: `'${SECRET}'`,
        },
      ],
    },
    env: new Map([
      ["ppassword", { kind: "literal", value: SECRET }],
      ["pregion", { kind: "literal", value: "North" }],
    ]),
    unresolvedCalls: [
      {
        section: "data",
        line: 1,
        funcName: "ExecuteProcess",
        expr: "sTarget",
        snippet: `sToken = '${SECRET}';`,
        reason: "dynamic",
      },
    ],
  };
  return {
    process: "Root.Proc",
    cycle: false,
    incomingEdge: null,
    children: [child],
  };
}

describe("serializeNode", () => {
  it("masks secret params, effective values, env and snippets", () => {
    const text = JSON.stringify(serializeNode(tree(), true));
    expect(text).not.toContain(SECRET);
    // Non-secret values stay readable.
    expect(text).toContain("North");
  });

  it("passes everything through when masking is off", () => {
    const out = JSON.stringify(serializeNode(tree(), false));
    // edge snippet, param value + raw, effective value + raw, env, unresolved snippet
    expect(out.split(SECRET).length - 1).toBe(7);
  });
});
