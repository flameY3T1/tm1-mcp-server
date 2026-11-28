import type {
  DataSource,
  ProcessParameter,
  ProcessVariable,
} from "../types.js";

export interface ParsedPro {
  name: string | null;
  prolog: string;
  metadata: string;
  data: string;
  epilog: string;
  parameters: ProcessParameter[];
  variables: ProcessVariable[];
  /**
   * Raw line block 582: one entry per datasource COLUMN, ignored ones included.
   * Undefined when the file carries none; `582,0` is an empty list, which
   * TM1 12 keeps as `[]` (88 of 92 Bedrock v5 processes). See src/lib/variables-ui-data.ts — the
   * ignore flag exists nowhere else, so dropping this block loses it.
   */
  variablesUIData?: string[];
  /**
   * Line 576 of the footer: the Architect action settings (`UIData`).
   * Undefined when the file has no footer, so an update leaves them alone.
   */
  uiData?: string;
  /**
   * Footer line 1217: `HasSecurityAccess` (measured on 11.8, 366 of 366
   * processes). Undefined when the file has no such line.
   */
  hasSecurityAccess?: boolean;
  dataSource: DataSource;
}

const SECTION_RE = /^(572|573|574|575),(\d*)$/;

// Header codes whose value is a counted block ("560,3" + 3 lines), not a scalar.
// 566 is the ODBC query — TM1 writes "566,0" for every non-ODBC datasource.
const BLOCK_CODES = new Set([
  "560",
  "561",
  "566",
  "577",
  "578",
  "579",
  "580",
  "581",
  "582",
  "590",
  "637",
]);

function stripQuotes(s: string): string {
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/""/g, '"');
  }
  return s;
}

function lineValue(line: string): string {
  const idx = line.indexOf(",");
  return idx === -1 ? "" : line.slice(idx + 1);
}

function parseProcessName(lines: string[]): string | null {
  for (const line of lines) {
    const m = line.match(/^602,"(.+)"$/);
    if (m) return m[1] ?? null;
    if (/^572,/.test(line)) break;
  }
  return null;
}

interface HeaderFields {
  scalars: Map<string, string>;
  /** Same values, unquoted — for slots TM1 writes without quotes (570, 571). */
  rawScalars: Map<string, string>;
  blocks: Map<string, string[]>;
}

// Read everything before the first code section into scalars ("585,\"DSN\"") and
// counted blocks ("566,3" + 3 lines). Consuming blocks by their count matters:
// an ODBC query line such as `FROM dbo."570,Sales"` must not be read as a header.
function parseHeaderFields(lines: string[]): HeaderFields {
  const scalars = new Map<string, string>();
  const rawScalars = new Map<string, string>();
  const blocks = new Map<string, string[]>();
  const sectionIdx = lines.findIndex((l) => SECTION_RE.test(l));
  const pre = sectionIdx === -1 ? lines : lines.slice(0, sectionIdx);

  let i = 0;
  while (i < pre.length) {
    const line = pre[i]!;
    const block = line.match(/^(\d{3}),(\d+)$/);
    if (block && BLOCK_CODES.has(block[1]!)) {
      const count = parseInt(block[2]!, 10);
      blocks.set(block[1]!, pre.slice(i + 1, i + 1 + count));
      i += 1 + count;
      continue;
    }
    const m = line.match(/^(\d{3}),/);
    // First occurrence wins, mirroring the old first-match lookup.
    if (m && !scalars.has(m[1]!)) {
      scalars.set(m[1]!, stripQuotes(lineValue(line)));
      rawScalars.set(m[1]!, lineValue(line));
    }
    i++;
  }
  return { scalars, rawScalars, blocks };
}

function parseSections(lines: string[]): {
  prolog: string;
  metadata: string;
  data: string;
  epilog: string;
} {
  const map: Record<string, string[]> = {
    "572": [],
    "573": [],
    "574": [],
    "575": [],
  };
  // Sections read by their line count keep trailing blank lines and spaces:
  // TM1 stores and returns them, so trimming made every re-import differ.
  const counted = new Set<string>();

  let i = 0;
  while (i < lines.length) {
    const m = lines[i]!.match(SECTION_RE);
    if (!m) {
      i++;
      continue;
    }
    const code = m[1]!;
    const rawCount = m[2]!;
    i++;
    if (rawCount !== "") {
      // TM1 writes an explicit line count ("572,138"). Trust it, so code lines
      // that look like a header (e.g. a literal "930,0") stay in the section.
      const count = parseInt(rawCount, 10);
      counted.add(code);
      for (let taken = 0; taken < count && i < lines.length; taken++, i++) {
        map[code]!.push(lines[i]!);
      }
      // A count that is too low (hand-edited file; the Bedrock repo's
      // }bedrock.server.util.string.validate.pro says 572,185 over 189 lines)
      // would drop real code: here END; and #EndRegion. When non-blank lines
      // follow before the next section header — or, for the last section,
      // before the footer at the last "576," line — they belong to the section.
      let end = i;
      while (end < lines.length && !SECTION_RE.test(lines[end]!)) end++;
      if (end === lines.length) {
        let footer = lines.length - 1;
        while (footer >= i && !lines[footer]!.startsWith("576,")) footer--;
        if (footer >= i) end = footer;
      }
      const overflow = lines.slice(i, end);
      if (overflow.some((l) => l.trim() !== "")) {
        map[code]!.push(...overflow);
        counted.delete(code);
        i = end;
      }
      continue;
    }
    // Countless header (older files written by this serializer): read until the
    // next numeric header line.
    while (i < lines.length && !/^\d{3},/.test(lines[i]!)) {
      map[code]!.push(lines[i]!);
      i++;
    }
  }

  // A countless section runs to the next header, so its tail is ambiguous.
  const text = (code: string) => {
    const joined = map[code]!.join("\n");
    return counted.has(code) ? joined : joined.trimEnd();
  };
  return {
    prolog: text("572"),
    metadata: text("573"),
    data: text("574"),
    epilog: text("575"),
  };
}

function parseParameters(blocks: Map<string, string[]>): ProcessParameter[] {
  const names = (blocks.get("560") ?? []).map((l) => l.trim());
  const types = (blocks.get("561") ?? []).map(
    (l) => parseInt(l.trim(), 10) || 1,
  );
  const defaults: Record<string, string> = {};
  const prompts: Record<string, string> = {};

  for (const [code, target] of [
    ["590", defaults],
    ["637", prompts],
  ] as const) {
    for (const line of blocks.get(code) ?? []) {
      const ci = line.indexOf(",");
      if (ci === -1) continue;
      target[line.slice(0, ci)] = stripQuotes(line.slice(ci + 1));
    }
  }

  return names.map((name, idx) => {
    const proType = types[idx] ?? 1;
    const restType: "String" | "Numeric" = proType === 2 ? "String" : "Numeric";
    const rawValue = defaults[name] ?? "";
    const defaultValue: string | number =
      restType === "Numeric" ? Number(rawValue || "0") || 0 : rawValue;
    return {
      name,
      type: restType,
      defaultValue,
      prompt: prompts[name] ?? "",
    };
  });
}

function parseVariables(blocks: Map<string, string[]>): ProcessVariable[] {
  const names = (blocks.get("577") ?? []).map((l) => l.trim());
  const types = (blocks.get("578") ?? []).map(
    (l) => parseInt(l.trim(), 10) || 2,
  );
  // 0 is kept: it is what the file says, and TM1 rejects it rather than
  // reading it as 1.
  const positions = (blocks.get("579") ?? []).map((l) => {
    const n = parseInt(l.trim(), 10);
    return Number.isNaN(n) ? 1 : n;
  });

  const startBytes = (blocks.get("580") ?? []).map(
    (l) => parseInt(l.trim(), 10) || 0,
  );
  const endBytes = (blocks.get("581") ?? []).map(
    (l) => parseInt(l.trim(), 10) || 0,
  );

  return names.map((name, idx) => {
    const proType = types[idx] ?? 2;
    const restType: "String" | "Numeric" = proType === 1 ? "Numeric" : "String";
    const variable: ProcessVariable = {
      name,
      type: restType,
      position: positions[idx] ?? idx + 1,
    };
    // Byte offsets only mean something for fixed-width sources; TM1 writes 0
    // for every other kind, and carrying those zeros around adds nothing.
    if (startBytes[idx]) variable.startByte = startBytes[idx];
    if (endBytes[idx]) variable.endByte = endBytes[idx];
    return variable;
  });
}

/**
 * TI's datasource type names (.pro slot 562, the DataSourceType variable)
 * onto the REST ones.
 */
export const TI_DATASOURCE_TYPES: Record<string, DataSource["type"]> = {
  NULL: "None",
  VIEW: "TM1CubeView",
  SUBSET: "TM1DimensionSubset",
  CHARACTERDELIMITED: "ASCII",
  // A fixed-width ASCII source carries its own type name.
  POSITIONDELIMITED: "ASCII",
  ODBC: "ODBC",
};

function parseDataSource(fields: HeaderFields): DataSource {
  const { scalars, rawScalars, blocks } = fields;
  const get = (code: string): string => scalars.get(code) ?? "";

  const proType = (get("562") || "NULL").toUpperCase();
  const restType = TI_DATASOURCE_TYPES[proType] ?? "None";

  if (restType === "None") return { type: "None" };

  // 586 = DataSourceNameForServer, 585 = DataSourceNameForClient (verified
  // against .pro files TM1 wrote itself; 585 is empty when no client name is
  // set). Files written by this serializer before that was known carry only
  // 585 — recognisable by the missing 586 — and put the server name there.
  const tm1Layout = scalars.has("586");
  const server = tm1Layout ? get("586") : get("585");
  const client = tm1Layout ? get("585") : get("585");

  // TM1 writes view and subset names unquoted, so a name may legitimately start
  // and end with a quote; only our own older files need unquoting here.
  const rawName = (code: string): string => {
    const value = tm1Layout ? rawScalars.get(code) : scalars.get(code);
    return value ?? "";
  };

  if (restType === "TM1CubeView") {
    return {
      type: restType,
      dataSourceNameForServer: server,
      dataSourceNameForClient: client,
      view: rawName("570"),
    };
  }
  if (restType === "TM1DimensionSubset") {
    return {
      type: restType,
      dataSourceNameForServer: server,
      dataSourceNameForClient: client,
      // 571 holds the subset; 570 is the fallback for our own older files.
      subset: rawName("571") || rawName("570"),
    };
  }

  const ds: DataSource = {
    type: restType,
    dataSourceNameForServer: server,
    dataSourceNameForClient: client,
  };
  if (restType === "ASCII") {
    ds.asciiDelimiterType =
      proType === "POSITIONDELIMITED" ? "FixedWidth" : "Character";
    ds.asciiDelimiterChar = scalars.get("567") ?? ",";
    ds.asciiQuoteCharacter = scalars.get("568") ?? '"';
    ds.asciiDecimalSeparator = scalars.get("588") ?? ".";
    ds.asciiThousandSeparator = scalars.get("589") ?? ",";
    const headerVal = scalars.get("569");
    if (headerVal !== undefined)
      ds.asciiHeaderRecords = parseInt(headerVal, 10) || 0;
  }
  if (restType === "ODBC") {
    const user = get("564");
    if (user) ds.userName = user;
    const query = (blocks.get("566") ?? []).join("\n");
    if (query.length > 0) ds.query = query;
    // 565 is the password slot. Files TM1 wrote hold its own encoding of the
    // credential, which is not what the REST API accepts, so only values this
    // serializer wrote (an exported REST password) are worth carrying — those
    // are recognisable by the file being in our layout rather than TM1's, i.e.
    // no 601 version header.
    const password = get("565");
    if (password && !scalars.has("601")) ds.password = password;
    // 559 — ODBC unicode interface. TM1 writes it for every process, so an
    // absent line means an older/hand-written file, not "unicode off".
    const unicode = get("559");
    if (unicode === "1" || unicode === "0") ds.usesUnicode = unicode === "1";
  }
  return ds;
}

// The footer follows the last section, so its 576 is the last such line; an
// earlier one could be code inside a section.
// Its 1217 line holds HasSecurityAccess.
function parseFooter(lines: string[]): {
  uiData?: string;
  hasSecurityAccess?: boolean;
} {
  let footer = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (SECTION_RE.test(lines[i]!)) break;
    if (lines[i]!.startsWith("576,")) {
      footer = i;
      break;
    }
  }
  if (footer === -1) return {};
  const out: { uiData?: string; hasSecurityAccess?: boolean } = {
    uiData: lines[footer]!.slice(4),
  };
  for (let i = footer + 1; i < lines.length; i++) {
    const m = /^1217,(\d)$/.exec(lines[i]!);
    if (m) out.hasSecurityAccess = m[1] === "1";
  }
  return out;
}

export function parseProFile(content: string): ParsedPro {
  const lines = content
    // TM1 writes .pro files with a UTF-8 BOM.
    .replace(/^\uFEFF/, "")
    .split("\n")
    .map((l) => l.replace(/\r$/, ""));
  const fields = parseHeaderFields(lines);
  const sections = parseSections(lines);
  return {
    name: parseProcessName(lines),
    ...sections,
    parameters: parseParameters(fields.blocks),
    variables: parseVariables(fields.blocks),
    ...(fields.blocks.has("582")
      ? { variablesUIData: fields.blocks.get("582")! }
      : {}),
    ...parseFooter(lines),
    dataSource: parseDataSource(fields),
  };
}
