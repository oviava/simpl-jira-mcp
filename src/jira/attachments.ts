import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import { jiraFailures, Jira, type JiraRequestError, JiraError, unexpected, type CallOptions } from "./core.js";
import { attachmentIdSchema, outputSchemas, type ToolInput, type ToolOutput } from "../schemas.js";
import { MAX_ATTACHMENT_BYTES, normalizeMimeType } from "./bodies.js";
import {
  MAX_TOOL_BYTES,
  array,
  byteLength,
  compareText,
  createReadResult,
  fitPageResult,
  fromUpstream,
  optionalString,
  pageFromArray,
  record,
  requiredId,
  requiredNumber,
  requiredString,
} from "./response.js";

const allowedAttachmentMimeTypes = new Set([
  "text/plain",
  "text/markdown",
  "application/json",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export const listAttachments = Effect.fnUntraced(function* (
  input: ToolInput<"jira_list_attachments">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_list_attachments">, JiraRequestError, Jira> {
  const context = yield* Jira;
  const params = new URLSearchParams({
    jql: `key = ${input.issueKey}`,
    startAt: "0",
    maxResults: "1",
    fields: "attachment",
  });
  const response = record(yield* context.getJson(`search?${params}`, options.signal), "attachment search response");
  const issues = array(response.issues, "attachment search issues");
  const matchingIssue = issues
    .map((value) => record(value, "attachment search issue"))
    .find((issue) => issue.key === input.issueKey);
  if (matchingIssue === undefined) {
    throw new JiraError({
      kind: "not_found_or_hidden",
      message: "Jira did not return the requested issue; it may not exist or may be hidden from this user.",
    });
  }
  const fields = record(matchingIssue.fields, "issue attachment fields");
  if (!Object.hasOwn(fields, "attachment")) throw unexpected("Jira did not return the requested attachment field");
  const attachments = (fields.attachment === null ? [] : array(fields.attachment, "attachments"))
    .map((value) => {
      const attachment = record(value, "attachment");
      return {
        id: requiredId(attachmentIdSchema, attachment.id, "attachment id"),
        filename: requiredString(attachment.filename, "attachment filename"),
        mimeType: optionalString(attachment.mimeType) ?? "application/octet-stream",
        sizeBytes: requiredNumber(attachment.size, "attachment size"),
        created: requiredString(attachment.created, "attachment created"),
      };
    })
    .sort((left, right) => compareText(left.id, right.id) || compareText(left.filename, right.filename));
  const result = yield* createReadResult(
    pageFromArray(attachments, input.startAt, input.maxResults),
    context.baseUrl.toString(),
  );
  return fromUpstream(
    outputSchemas.jira_list_attachments,
    fitPageResult(result, "jira_list_attachments"),
    "attachment page",
  );
}, jiraFailures);

export const readAttachment = Effect.fnUntraced(function* (
  input: ToolInput<"jira_read_attachment">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_read_attachment">, JiraRequestError, Jira> {
  const context = yield* Jira;
  const params = new URLSearchParams({
    jql: `key = ${input.issueKey}`,
    startAt: "0",
    maxResults: "1",
    fields: "attachment",
  });
  const response = record(yield* context.getJson(`search?${params}`, options.signal), "attachment search response");
  const issues = array(response.issues, "attachment search issues");
  const issue = issues
    .map((value) => record(value, "attachment search issue"))
    .find((value) => value.key === input.issueKey);
  if (issue === undefined) {
    throw new JiraError({
      kind: "not_found_or_hidden",
      message: "Jira did not return the requested issue; it may not exist or may be hidden from this user.",
    });
  }
  const fields = record(issue.fields, "issue attachment fields");
  if (!Object.hasOwn(fields, "attachment")) throw unexpected("Jira did not return the requested attachment field");
  const attachmentValues = fields.attachment === null ? [] : array(fields.attachment, "attachments");
  const attachment = attachmentValues
    .map((value) => record(value, "attachment"))
    .find((value) => requiredId(attachmentIdSchema, value.id, "attachment id") === input.attachmentId);
  if (attachment === undefined) {
    throw new JiraError({
      kind: "not_found_or_hidden",
      message: "The attachment was not found on this issue or is hidden from this user.",
    });
  }

  const mimeType = normalizeMimeType(requiredString(attachment.mimeType, "attachment MIME type"));
  if (!allowedAttachmentMimeTypes.has(mimeType)) {
    throw new JiraError({
      kind: "unsupported_value",
      message: "This attachment MIME type is not supported for safe content retrieval.",
    });
  }
  const sizeBytes = requiredNumber(attachment.size, "attachment size");
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) throw unexpected("attachment size was invalid");
  if (sizeBytes > MAX_ATTACHMENT_BYTES) {
    throw new JiraError({
      kind: "response_too_large",
      message: "The attachment exceeds the 128 KiB content retrieval limit.",
    });
  }
  const contentValue = requiredString(attachment.content, "attachment content URL");
  const contentUrl = yield* Effect.try({
    try: () => new URL(contentValue, context.baseUrl),
    catch: () => unexpected("attachment content URL was invalid"),
  });
  if (
    contentUrl.protocol !== "https:" ||
    contentUrl.origin !== context.baseUrl.origin ||
    !contentUrl.pathname.startsWith(context.baseUrl.pathname) ||
    /%(?:25|2e|2f|5c)/i.test(contentUrl.pathname) ||
    contentUrl.username !== "" ||
    contentUrl.password !== "" ||
    contentUrl.hash !== ""
  ) {
    throw new JiraError({
      kind: "unsupported_value",
      message: "Jira returned an attachment URL outside the configured secure installation path.",
    });
  }

  const bytes = yield* context.getBytes(contentUrl, options.signal, mimeType, sizeBytes);
  let content: { kind: "text"; mimeType: string; text: string } | { kind: "image"; mimeType: string; base64: string };
  if (mimeType.startsWith("text/") || mimeType === "application/json") {
    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () => unexpected("text attachment was not valid UTF-8"),
    });
    if (mimeType === "application/json") {
      yield* Effect.mapError(decodeJson(text), () => unexpected("JSON attachment was malformed"));
    }
    content = { kind: "text", mimeType, text };
  } else {
    validateImageSignature(bytes, mimeType);
    content = { kind: "image", mimeType, base64: Buffer.from(bytes).toString("base64") };
  }
  const result = yield* createReadResult(content, context.baseUrl.toString());
  if (byteLength(result) > MAX_TOOL_BYTES) {
    throw new JiraError({
      kind: "response_too_large",
      message: "The attachment content exceeds the MCP response limit.",
    });
  }
  return fromUpstream(outputSchemas.jira_read_attachment, result, "attachment content");
}, jiraFailures);

function validateImageSignature(bytes: Uint8Array, mimeType: string): void {
  const matches =
    mimeType === "image/png"
      ? bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((value, index) => bytes[index] === value)
      : mimeType === "image/jpeg"
        ? bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
        : mimeType === "image/gif"
          ? bytes.length >= 6 && new TextDecoder().decode(bytes.subarray(0, 6)).match(/^GIF8[79]a$/) !== null
          : bytes.length >= 12 &&
            new TextDecoder().decode(bytes.subarray(0, 4)) === "RIFF" &&
            new TextDecoder().decode(bytes.subarray(8, 12)) === "WEBP";
  if (!matches) throw unexpected("image bytes did not match their declared MIME type");
}
