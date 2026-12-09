import { z } from "zod";

// Which storage tree the file tools address. Shared by all five so the wording
// a model reads is identical everywhere.
export const CONTAINER_SCHEMA = {
  container: z
    .enum(["files", "applications"])
    .optional()
    .default("files")
    .describe(
      "'files' (default): the data directory TI reads (Files on v12, flat Blobs on v11). 'applications': the Applications tree of Architect/PAW, nested on both versions; only its documents have content.",
    ),
};
