import { z } from "zod";
import { attachmentIdsSchema, memberNamesSchema, messageBodySchema, nameSchema, referenceSchema } from "../shared/api-contract.ts";
import { requestIdSchema } from "../shared/mutation.ts";
import { FILES_PER_MESSAGE, MESSAGE_EVENT_TYPES } from "../shared/types.ts";
import { PARAM_DESCRIPTIONS } from "./tool-text.ts";

/**
 * The input of MCP `send`: text, a local file or both, as `hivemind send --body/--file` takes them (attach was merged
 * in, #471). Every refusal below happens before a DM is opened or a byte is uploaded.
 *
 * Loose, not strict: an older client's extra field (a legacy `executionId`) is ignored as before. The one exception is
 * `path`, attach's name for the file: dropping it would post the text without the file, so it is refused by name. The
 * `additionalProperties: {}` a loose object adds to the JSON Schema says nothing and is not sent (./lean-schema.ts).
 */
export const sendToolSchema = z.looseObject({
  body: messageBodySchema.optional(),
  file: z.string().min(1).optional().describe(PARAM_DESCRIPTIONS.file),
  mime: z.string().min(1).optional(),
  requestId: requestIdSchema.optional(),
  channel: referenceSchema.optional(),
  to: nameSchema.optional(),
  threadId: z.string().uuid().optional(),
  attachmentIds: attachmentIdsSchema.optional(),
  recipients: memberNamesSchema.min(1).optional().describe(PARAM_DESCRIPTIONS.recipients),
  eventType: z.enum(MESSAGE_EVENT_TYPES).optional().describe(PARAM_DESCRIPTIONS.eventType),
  traceId: z.string().uuid().optional().describe(PARAM_DESCRIPTIONS.traceId),
  causeMessageId: z.string().uuid().optional().describe(PARAM_DESCRIPTIONS.causeMessageId),
}).superRefine((input, ctx) => {
  if (Object.hasOwn(input, "path"))
    ctx.addIssue({ code: "custom", path: ["path"], message: "send takes the local file to upload as file, not path (attach was merged into send)" });
  if (input.body === undefined && input.file === undefined)
    ctx.addIssue({ code: "custom", path: ["body"], message: "Provide body or file" });
  if (input.mime !== undefined && input.file === undefined)
    ctx.addIssue({ code: "custom", path: ["mime"], message: "mime is the type of file: pass file with it" });
  if (input.file !== undefined && (input.attachmentIds?.length ?? 0) >= FILES_PER_MESSAGE)
    ctx.addIssue({ code: "custom", path: ["attachmentIds"],
      message: `A message carries at most ${FILES_PER_MESSAGE} attachments: with file, pass at most ${FILES_PER_MESSAGE - 1} attachmentIds` });
});
