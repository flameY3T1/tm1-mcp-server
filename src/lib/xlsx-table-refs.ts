// Structured references to Excel table columns ("Sales[Region]",
// "Sales[[#This Row],[Region]]", "[@Region]" inside the table), rewritten when
// a column is renamed — what Excel itself does when a header cell changes.
// Text in string literals is never touched: INDIRECT("Sales[Region]") stays.

export interface ColumnRename {
  table: string;
  before: string;
  after: string;
}

/** Inside a structured reference Excel escapes [ ] # ' with a leading '. */
const escapeName = (s: string) => s.replace(/['#[\]]/g, "'$&");
const unescapeName = (s: string) => s.replace(/'(.)/g, "$1");

/** Index of the "]" closing the "[" at `i`, or -1. */
function closing(f: string, i: number): number {
  let depth = 0;
  for (let j = i; j < f.length; j++) {
    const c = f[j];
    if (c === "'") j++;
    else if (c === "[") depth++;
    else if (c === "]" && --depth === 0) return j;
  }
  return -1;
}

/** One column item: "Region", "@Region"; "#This Row" and the like stay. */
function renameItem(item: string, renames: ColumnRename[]): string {
  const at = item.startsWith("@") ? "@" : "";
  const raw = item.slice(at.length);
  // An unescaped "#" opens a specifier (#Data, #This Row); a column of that
  // name is written '#Data. Spaces count: " Region" is another column.
  if (raw.startsWith("#")) return item;
  const name = unescapeName(raw).toLowerCase();
  const hit = renames.find((r) => r.before.toLowerCase() === name);
  return hit ? at + escapeName(hit.after) : item;
}

/** "[...]" after a table name: a single item, or a list of "[item]"s. */
function renameGroup(group: string, renames: ColumnRename[]): string {
  const inner = group.slice(1, -1);
  let out = "";
  let list = false;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "'") {
      out += inner.slice(i, i + 2);
      i++;
      continue;
    }
    if (inner[i] !== "[") {
      out += inner[i];
      continue;
    }
    const end = closing(inner, i);
    if (end < 0) return group;
    out += `[${renameItem(inner.slice(i + 1, end), renames)}]`;
    list = true;
    i = end;
  }
  return list ? `[${out}]` : `[${renameItem(inner, renames)}]`;
}

/**
 * The formula with every structured reference to a renamed column rewritten.
 * `homeTable` is the table the formula's cell sits in: there "[@Region]"
 * without a table name refers to it. With `hold`, each rewritten reference is
 * pushed there and stands in the result as a placeholder (see `PLACEHOLDER`).
 */
export function renameStructuredRefs(
  formula: string,
  renames: ColumnRename[],
  homeTable?: string,
  hold?: string[],
): string {
  let out = "";
  for (let i = 0; i < formula.length; i++) {
    const c = formula[i]!;
    if (c === '"') {
      // String literal, "" is an escaped quote.
      let j = i + 1;
      while (
        j < formula.length &&
        !(formula[j] === '"' && formula[j + 1] !== '"')
      )
        j += formula[j] === '"' ? 2 : 1;
      out += formula.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c !== "[") {
      out += c;
      continue;
    }
    const end = closing(formula, i);
    if (end < 0) return out + formula.slice(i);
    const group = formula.slice(i, end + 1);
    i = end;
    // "[1]Sheet!A1" is an external workbook, not a table.
    if (formula[end + 1] === "!") {
      out += group;
      continue;
    }
    const named = /[\p{L}_\\][\p{L}\p{N}_.\\]*$/u.exec(out)?.[0];
    const table = named ?? homeTable;
    const mine = table
      ? renames.filter((r) => r.table.toLowerCase() === table.toLowerCase())
      : [];
    const next = mine.length > 0 ? renameGroup(group, mine) : group;
    if (hold && next !== group) {
      out += PLACEHOLDER(hold.length);
      hold.push(next);
    } else out += next;
  }
  return out;
}

/**
 * One private-use character per held reference: no formula contains one, and
 * it holds no digit or letter a replacement could match. A formula is at most
 * 8192 characters, so its references never run past the 6400 of that block.
 */
export const PLACEHOLDER = (i: number) => String.fromCharCode(0xe000 + i);
