import * as Effect from "effect/Effect";
import {
  jiraFailures,
  Jira,
  type JiraRequestError,
  JiraError,
  unexpected,
  type CallOptions,
  type ValueOmission,
} from "./core.js";
import { commentIdSchema, outputSchemas, updatedSchema, type ToolInput, type ToolOutput } from "../schemas.js";
import {
  MAX_FIELD_BYTES,
  array,
  byteLength,
  createReadResult,
  fitsMirroredReadResult,
  fitPageResult,
  fromUpstream,
  makeTextWindow,
  mappedUser,
  pageFromUpstream,
  record,
  requiredId,
  requiredNumber,
  requiredString,
  optionalString,
} from "./response.js";

const COMMENT_SCAN_PAGE_SIZE = 100;
const MAX_COMMENT_SCAN_PAGES = 20;

export const listComments = Effect.fnUntraced(function* (
  input: ToolInput<"jira_list_comments">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_list_comments">, JiraRequestError, Jira> {
  const context = yield* Jira;
  const params = new URLSearchParams({ startAt: String(input.startAt), maxResults: String(input.maxResults) });
  const response = record(
    yield* context.getJson(`issue/${encodeURIComponent(input.issueKey)}/comment?${params}`, options.signal),
    "comment page",
  );
  const rawComments = array(response.comments, "comments");
  const omissions: ValueOmission[] = [];
  const comments = rawComments.map((value, index) => {
    const comment = record(value, "comment");
    const commentId = requiredId(commentIdSchema, comment.id, "comment.id");
    const updated = requiredId(updatedSchema, comment.updated ?? comment.created, "comment.updated");
    const body = comment.body === null ? null : optionalString(comment.body);
    let returnedBody: string | null | undefined = body;
    if (body !== undefined && byteLength(body) > MAX_FIELD_BYTES) {
      returnedBody = undefined;
      omissions.push({
        path: `data.items[${index}].body`,
        reason: "result_limit",
        recovery: { tool: "jira_read_comment", issueKey: input.issueKey, commentId, expectedUpdated: updated },
      });
    }
    return {
      id: commentId,
      issueKey: input.issueKey,
      ...(returnedBody === undefined ? {} : { body: returnedBody }),
      author: mappedUser(comment.author),
      created: requiredString(comment.created, "comment.created"),
      updated,
    };
  });
  const total = typeof response.total === "number" ? response.total : undefined;
  const upstreamStartAt = typeof response.startAt === "number" ? response.startAt : input.startAt;
  const result = yield* createReadResult(
    pageFromUpstream(comments, upstreamStartAt, total, undefined),
    context.baseUrl.toString(),
    omissions,
  );
  return fromUpstream(outputSchemas.jira_list_comments, fitPageResult(result, "jira_list_comments"), "comment page");
}, jiraFailures);

export const readComment = Effect.fnUntraced(function* (
  input: ToolInput<"jira_read_comment">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_read_comment">, JiraRequestError, Jira> {
  const context = yield* Jira;
  let startAt = 0;
  let expectedTotal: number | undefined;

  for (let pageIndex = 0; pageIndex < MAX_COMMENT_SCAN_PAGES; pageIndex += 1) {
    const params = new URLSearchParams({ startAt: String(startAt), maxResults: String(COMMENT_SCAN_PAGE_SIZE) });
    const response = record(
      yield* context.getJson(`issue/${encodeURIComponent(input.issueKey)}/comment?${params}`, options.signal),
      "comment recovery page",
    );
    const rawComments = array(response.comments, "comment recovery comments");
    const responseStartAt =
      typeof response.startAt === "number" && Number.isSafeInteger(response.startAt) && response.startAt >= 0
        ? response.startAt
        : startAt;
    const total =
      typeof response.total === "number" && Number.isSafeInteger(response.total) && response.total >= 0
        ? response.total
        : undefined;
    if (responseStartAt !== startAt) throw unexpected("comment recovery page did not match its requested offset");

    for (const value of rawComments) {
      const comment = record(value, "comment recovery item");
      if (requiredId(commentIdSchema, comment.id, "comment.id") !== input.commentId) continue;
      const updated = requiredId(updatedSchema, comment.updated ?? comment.created, "comment.updated");
      if (input.expectedUpdated !== undefined && updated !== input.expectedUpdated) {
        throw new JiraError({
          kind: "source_changed",
          message: "The comment changed between text windows. Restart the read at offset zero.",
        });
      }
      if (!Object.hasOwn(comment, "body")) throw unexpected("Jira did not return the requested comment body");
      const rawBody = comment.body === null ? null : optionalString(comment.body);
      if (rawBody === undefined) throw unexpected("Jira returned a comment body in an unsupported format");
      const result = yield* createReadResult(
        makeTextWindow(rawBody, updated, input.offset, input.length),
        context.baseUrl.toString(),
      );
      if (!fitsMirroredReadResult(result)) {
        throw new JiraError({
          kind: "response_too_large",
          message: "The requested comment window exceeds the MCP response limit. Request a shorter window.",
        });
      }
      return fromUpstream(outputSchemas.jira_read_comment, result, "comment window");
    }

    if (total === undefined) {
      throw new JiraError({
        kind: "unavailable",
        message: "Jira did not provide a total, so comment recovery cannot prove the scan is complete.",
      });
    }
    if (expectedTotal !== undefined && expectedTotal !== total) {
      throw new JiraError({
        kind: "unavailable",
        message: "The comment list changed during recovery, so the bounded scan could not prove completeness.",
      });
    }
    expectedTotal = total;

    if (startAt + rawComments.length >= total) {
      throw new JiraError({
        kind: "not_found_or_hidden",
        message: "The comment was not found on this issue or is hidden from this user.",
      });
    }
    if (rawComments.length === 0) throw unexpected("Jira returned an empty comment page before the reported total");
    startAt += rawComments.length;
  }

  throw new JiraError({
    kind: "unavailable",
    message: `Comment recovery stopped after ${COMMENT_SCAN_PAGE_SIZE * MAX_COMMENT_SCAN_PAGES} comments without proving the requested comment was absent.`,
  });
}, jiraFailures);

export const listWorklogs = Effect.fnUntraced(function* (
  input: ToolInput<"jira_list_worklogs">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_list_worklogs">, JiraRequestError, Jira> {
  const context = yield* Jira;
  const params = new URLSearchParams({ startAt: String(input.startAt), maxResults: String(input.maxResults) });
  const response = record(
    yield* context.getJson(`issue/${encodeURIComponent(input.issueKey)}/worklog?${params}`, options.signal),
    "worklog page",
  );
  const worklogs = array(response.worklogs, "worklogs").map((value) => {
    const worklog = record(value, "worklog");
    return {
      id: requiredString(String(worklog.id ?? ""), "worklog id"),
      author: mappedUser(worklog.author),
      started: requiredString(worklog.started, "worklog started"),
      timeSpentSeconds: requiredNumber(worklog.timeSpentSeconds, "worklog time spent"),
      comment: worklog.comment ?? null,
    };
  });
  const total = typeof response.total === "number" ? response.total : undefined;
  const actualStartAt = typeof response.startAt === "number" ? response.startAt : input.startAt;
  const result = yield* createReadResult(
    pageFromUpstream(worklogs, actualStartAt, total, undefined),
    context.baseUrl.toString(),
  );
  return fromUpstream(outputSchemas.jira_list_worklogs, fitPageResult(result, "jira_list_worklogs"), "worklog page");
}, jiraFailures);
