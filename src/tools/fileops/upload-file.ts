import { promises as fs } from "node:fs";
import { z } from "zod";
import { TM1Error, TM1ErrorCode } from "../../types.js";
import { resolveLocalPath } from "../local-file.js";
import { withToolHint } from "../error-format.js";
import { actionResponse } from "../format.js";
import { CONFIRM_SCHEMA, requireConfirm } from "../confirm.js";
import { IDEMPOTENT_WRITE } from "../annotations.js";
import { MutationResultSchema } from "../schemas/items.js";
import { defineTool } from "../define-tool.js";
import { CONTAINER_SCHEMA } from "./container.js";

const HARD_MAX_BYTES = 32 * 1024 * 1024;

export const registerUploadFile = defineTool({
  name: "tm1_upload_file",
  description: [
    "Upload (create or update) a file in the TM1 server's file storage, e.g. a CSV an import process will read.",
    "Pass content as text or base64 (encoding='base64' for binaries), or sourcePath to send a host file byte-for-byte without passing it through the conversation.",
    "v11 files are flat; on v12 and in the applications container, parent folders must exist (tm1_create_folder), and v11 takes no document at the applications root. An existing document there is replaced only with overwrite=true.",
    "The upload is read back and compared by SHA-256; verified=false means it is unconfirmed.",
    `Hard max size: ${HARD_MAX_BYTES} bytes (32 MB).`,
  ],
  annotations: IDEMPOTENT_WRITE,
  output: MutationResultSchema,
  input: {
    fileName: z
      .string()
      .min(1)
      .describe(
        "File name or path (e.g. 'data.csv' or 'imports/sales_2024.csv'). v11 = flat only.",
      ),
    content: z
      .string()
      .optional()
      .describe(
        "File content. Plain text by default, or base64 string when encoding='base64'. Alternative to sourcePath.",
      ),
    sourcePath: z
      .string()
      .optional()
      .describe(
        "Absolute path of a file on the MCP server host to upload unchanged (alternative to content; encoding is ignored). Disabled unless TM1_LOCAL_FILE_ROOT is set; the path must resolve within one of its directories.",
      ),
    encoding: z
      .enum(["text", "base64"])
      .optional()
      .default("text")
      .describe(
        "Encoding of the `content` field. 'text' (default) for UTF-8 text, 'base64' for binary.",
      ),
    ...CONTAINER_SCHEMA,
    overwrite: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        "container='applications' only: replace a document that already exists. Default false refuses it. The 'files' container always replaces.",
      ),
    ...CONFIRM_SCHEMA,
  },
  handler: async (
    { fileName, content, sourcePath, encoding, container, overwrite, confirm },
    tm1Client,
  ) => {
    // In the 'files' container this silently replaces an existing server file
    // of the same name. Guards against accidental invocation — not a security
    // control.
    requireConfirm(confirm, fileName, "file");
    if ((content === undefined) === (sourcePath === undefined)) {
      throw new TM1Error({
        code: TM1ErrorCode.VALIDATION_ERROR,
        message: "Provide exactly one of content or sourcePath",
      });
    }
    const tooLarge = (size: number) => ({
      isError: true as const,
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              code: "VALIDATION_ERROR",
              message: `File too large: ${size} bytes (hard max ${HARD_MAX_BYTES})`,
              hint: "Split the file or upload a smaller subset. Multipart upload is not yet supported.",
            },
            null,
            2,
          ),
        },
      ],
    });
    let bytes: Buffer;
    if (sourcePath !== undefined) {
      const resolved = resolveLocalPath(sourcePath, "sourcePath");
      // Asked before the read: a file of any size would be loaded whole first.
      const { size } = await fs.stat(resolved);
      if (size > HARD_MAX_BYTES) return tooLarge(size);
      bytes = await fs.readFile(resolved);
    } else {
      bytes = Buffer.from(
        content ?? "",
        encoding === "base64" ? "base64" : "utf8",
      );
    }
    if (bytes.byteLength > HARD_MAX_BYTES) return tooLarge(bytes.byteLength);

    const result = await withToolHint(
      tm1Client.files.uploadVerified(fileName, bytes, container, overwrite),
      container === "applications"
        ? "A document that already exists is only replaced with overwrite=true. The parent folder must already exist (tm1_create_folder with container='applications'). v11 refuses a document directly under the Applications root — name a folder in fileName."
        : "If parent folder is missing, create it with tm1_create_folder on TM1 v12 before retrying. v11 supports root only.",
    );

    return actionResponse({
      success: true,
      fileName,
      bytesUploaded: bytes.byteLength,
      sha256: result.sha256,
      verified: result.verified,
      created: result.created,
      updated: !result.created,
      container: result.root,
    });
  },
});
