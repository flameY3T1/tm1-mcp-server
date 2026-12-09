import { z } from "zod";
import { withToolHint } from "../error-format.js";
import { actionResponse } from "../format.js";
import { IDEMPOTENT_WRITE } from "../annotations.js";
import { MutationResultSchema } from "../schemas/items.js";
import { defineTool } from "../define-tool.js";
import { CONTAINER_SCHEMA } from "./container.js";

export const registerCreateFolder = defineTool({
  name: "tm1_create_folder",
  description: [
    "Create a folder in the TM1 server's file storage, one level per call; the parent must exist.",
    "Use before tm1_upload_file into the applications container: a document needs a parent folder, and v11 takes none at the root.",
    "container='files' works on v12 only (v11 is flat: UNSUPPORTED_OPERATION).",
    "An existing folder is left as it is (created=false). Remove an empty folder with tm1_delete_file.",
  ],
  annotations: IDEMPOTENT_WRITE,
  output: MutationResultSchema,
  input: {
    path: z
      .string()
      .min(1)
      .describe(
        "Folder path (e.g. 'Reports' or 'Reports/2026'). Every segment but the last must exist.",
      ),
    ...CONTAINER_SCHEMA,
  },
  handler: async ({ path, container }, tm1Client) => {
    const { created } = await withToolHint(
      tm1Client.files.createFolder(path, container),
      "One level per call: the parent folder must exist, and the name must not be taken by a file. List a level with tm1_list_files and the same container.",
    );
    return actionResponse({ success: true, path, container, created });
  },
});
