import { z } from "zod";
import {
  DataSourceSchema,
  ProcessParameterSchema,
  ProcessVariableSchema,
} from "../schemas/processes.js";

// Input schemas for the deployable parts of a TI process (parameters,
// variables, datasource), validated at every write boundary:
//   - tm1_upsert_process and tm1_check_process_code tool input
//   - parseProcessFromGit, which parses a user-authored {name}.json file
// They are the canonical shapes in ../schemas/processes.ts, tightened where
// TM1 rejects or silently mangles a value. The canonical shapes stay loose
// because they also describe what the server hands back.

export const parameterSchema = ProcessParameterSchema;

// TM1 refuses Position 0 with 400 ObjectPropertyValueInvalid (11.8, 12.5).
// Gaps are valid: a column set to Ignore carries no variable.
export const variableSchema = ProcessVariableSchema.extend({
  position: z.number().int().positive(),
});

// Both versions store two variables on one position without complaint
// (measured 2026-11-28 on 11.8 and 12.5), so the check has to happen here.
export const variablesSchema = z
  .array(variableSchema)
  .superRefine((vars, ctx) => {
    const seen = new Set<number>();
    vars.forEach((v, i) => {
      if (seen.has(v.position)) {
        ctx.addIssue({
          code: "custom",
          path: [i, "position"],
          message: `Variable '${v.name}' repeats position ${v.position}; every variable needs its own column`,
        });
      }
      seen.add(v.position);
    });
  });

export const dataSourceSchema = DataSourceSchema.extend({
  asciiDelimiterType: z.enum(["Character", "FixedWidth"]).optional(),
});
