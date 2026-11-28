// Leaf module: the TI tokenizer pieces several callgraph parsers share. It
// imports nothing, so any parser can use it without an import cycle.

/** Replaces quoted strings with same-length spaces and strips trailing comments. */
export function neutralizeLine(line: string): string {
  return line
    .replace(/'[^']*'/g, (s) => " ".repeat(s.length))
    .replace(/#.*$/, "");
}

/** Splits a comma-separated argument string, respecting nested parens and quotes. */
export function splitArgs(argsStr: string): string[] {
  if (!argsStr.trim()) {
    return [];
  }
  const args: string[] = [];
  let depth = 0;
  let inStr = false;
  let cur = "";
  for (const ch of argsStr) {
    if (ch === "'" && !inStr) {
      inStr = true;
      cur += ch;
    } else if (ch === "'" && inStr) {
      inStr = false;
      cur += ch;
    } else if (!inStr && ch === "(") {
      depth++;
      cur += ch;
    } else if (!inStr && ch === ")") {
      depth--;
      cur += ch;
    } else if (!inStr && depth === 0 && ch === ",") {
      args.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  args.push(cur.trim());
  return args.filter((a) => a !== "");
}

/** A `.pro` section marker line (572 Prolog … 575 Epilog). */
export const SECTION_MARKER_RE = /^57[2345],\d*$/;
