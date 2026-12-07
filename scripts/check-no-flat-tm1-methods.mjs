#!/usr/bin/env node
// Lint-replacement: fail CI if a tool under src/tools/ calls the raw transport.
//
// Wired into `npm run verify`. TM1Client keeps its transport private, so a tool
// typed on it cannot call REST — but a cast or a transport handed in another
// way would compile. The flat TM1Client methods this script once listed are
// gone; calling one is a compile error now.
//
// To suppress a known case, refactor it to the service API. There is no opt-out.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, sep } from "node:path";

// Tools must reach TM1 through a domain service, never the raw transport.
// A tool that calls .request()/.requestRaw()/.requestBinary() directly (e.g.
// hand-rolling OData) bypasses the service layer and reimplements paging,
// escaping and version branches that belong in a service. Enforced only under
// src/tools/** — services and the facade legitimately use the transport.
const TOOLS_DIR = ["src", "tools", ""].join(sep);
const TRANSPORT_RE = /\.(request|requestRaw|requestBinary)\s*\(/g;

function* walkTs(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith("."))
      continue;
    const path = join(dir, entry);
    const s = statSync(path);
    if (s.isDirectory()) {
      yield* walkTs(path);
    } else if (path.endsWith(".ts")) {
      yield path;
    }
  }
}

// Strip TS comments before scanning so we don't flag references inside JSDoc
// or `//` lines. Replaces comment bodies with same-length whitespace runs so
// line numbers stay accurate.
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, (m) => " ".repeat(m.length));
}

const transportViolations = [];
for (const file of walkTs(TOOLS_DIR)) {
  const content = stripComments(readFileSync(file, "utf8"));
  TRANSPORT_RE.lastIndex = 0;
  let t;
  while ((t = TRANSPORT_RE.exec(content)) !== null) {
    const lineNum = content.slice(0, t.index).split("\n").length;
    transportViolations.push({ file, lineNum, method: t[1] });
  }
}

if (transportViolations.length > 0) {
  console.error(
    `\n✖ Found ${transportViolations.length} raw transport call(s) under src/tools/.`,
  );
  console.error(
    `  Tools must go through a domain service, not .request()/.requestRaw()/.requestBinary().`,
  );
  console.error(
    `  Add or extend a service under src/tm1-client/services/ (see docs/ARCHITECTURE.md).\n`,
  );
  for (const v of transportViolations) {
    console.error(`  ${v.file}:${v.lineNum}  .${v.method}(...)`);
  }
  console.error("");
  process.exit(1);
}

console.log("✓ no raw transport calls under src/tools/");
