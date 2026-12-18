import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import {
  currentTimestamp,
  jiraFailures,
  Jira,
  type JiraRequestError,
  JiraError,
  unexpected,
  type CallOptions,
  type JiraContext,
} from "./core.js";
import {
  commentIdSchema,
  fieldIdSchema,
  transitionIdSchema,
  type IssueKey,
  type ToolInput,
  type ToolOutput,
} from "../schemas.js";
import {
  assertExpectedUpdated,
  fieldsMatch,
  finalizeMutation,
  issueBrowseUrl,
  readIssueSnapshot,
  requireWrites,
  resolveUser,
  snapshotForMutation,
  validateTransitionFields,
  type IssueSnapshot,
  type MutationData,
} from "./mutations.js";
import { byteLength, record } from "./response.js";

const MAX_COMMENT_BYTES = 8 * 1024;
const MAX_COMMENT_SCAN_PAGES = 20;
const COMMENT_SCAN_PAGE_SIZE = 100;
const MAX_TRANSITIONS = 200;

type CommentReceipt = NonNullable<MutationData["comment"]>;
type CommentEvidence = {
  complete: boolean;
  total?: number;
  items: Array<{ id: string; body: string }>;
};

function isUnknownOutcome(error: unknown): boolean {
  return error instanceof JiraError && error.failure.kind === "unknown_outcome";
}

function localCommentFailure(message: string): JiraError {
  return new JiraError({ kind: "invalid_input", message });
}

const nativeCommentBody = Effect.fnUntraced(function* (
  comment: { body: string; mentions?: Array<{ name: string }> | undefined },
  options: CallOptions,
): Effect.fn.Return<string, JiraRequestError, Jira> {
  const mentions: string[] = [];
  for (const mention of comment.mentions ?? []) {
    const name = yield* resolveUser(mention.name, options);
    // oxlint-disable-next-line eslint/no-control-regex -- Reject literal control characters in wiki mentions.
    if (/[[\]\r\n\x00-\x1f\x7f]/u.test(name) || name.includes("\\")) {
      throw localCommentFailure("A resolved Jira username cannot be represented safely as a wiki mention.");
    }
    mentions.push(`[~${name}]`);
  }
  const body = comment.body + (mentions.length === 0 ? "" : `\n\n${mentions.join(" ")}`);
  if (byteLength(body) > MAX_COMMENT_BYTES) {
    throw localCommentFailure("The combined comment body and mentions must not exceed 8 KiB in UTF-8.");
  }
  return body;
}, jiraFailures);

function commentUrl(context: JiraContext, issueKey: IssueKey, commentId: string): string {
  const url = new URL(issueBrowseUrl(context, issueKey));
  url.searchParams.set("focusedCommentId", commentId);
  url.hash = `comment-${commentId}`;
  return url.toString();
}

function commentId(value: unknown): string | undefined {
  const parsed = Schema.decodeUnknownResult(commentIdSchema)(typeof value === "number" ? String(value) : value);
  return Result.isSuccess(parsed) ? parsed.success : undefined;
}

function stringReceipt(value: unknown, maximum: number): string | undefined {
  return typeof value === "string" && Buffer.byteLength(value, "utf8") <= maximum ? value : undefined;
}

function commentReceipt(
  context: JiraContext,
  issueKey: IssueKey,
  id: string,
  values: Record<string, unknown> = {},
): CommentReceipt {
  return {
    id,
    url: commentUrl(context, issueKey, id),
    ...(stringReceipt(values.body, MAX_COMMENT_BYTES) === undefined ? {} : { body: values.body as string }),
    ...(stringReceipt(values.created, 128) === undefined ? {} : { created: values.created as string }),
    ...(stringReceipt(values.updated, 128) === undefined ? {} : { updated: values.updated as string }),
  };
}

function receivedComment(context: JiraContext, issueKey: IssueKey, response: unknown): CommentReceipt | undefined {
  if (typeof response !== "object" || response === null || Array.isArray(response)) return undefined;
  const value = response as Record<string, unknown>;
  const id = commentId(value.id);
  return id === undefined ? undefined : commentReceipt(context, issueKey, id, value);
}

const readSavedComment = Effect.fnUntraced(function* (
  issueKey: IssueKey,
  id: string,
  options: CallOptions,
): Effect.fn.Return<Record<string, unknown>, JiraRequestError, Jira> {
  const context = yield* Jira;
  const value = record(
    yield* context.getJson(`issue/${encodeURIComponent(issueKey)}/comment/${encodeURIComponent(id)}`, options.signal),
    "saved comment",
  );
  if (commentId(value.id) !== id) throw unexpected("saved comment id did not match the requested comment");
  if (typeof value.body !== "string") throw unexpected("saved comment body was not native Jira text");
  return value;
}, jiraFailures);

const readAfter = Effect.fnUntraced(function* (
  issueKey: IssueKey,
  fields: readonly string[],
  options: CallOptions,
): Effect.fn.Return<IssueSnapshot | null, JiraRequestError, Jira> {
  return yield* Effect.catchCause(readIssueSnapshot(issueKey, fields, options), () => Effect.succeed(null));
}, jiraFailures);

function transitionSnapshotForResult(
  snapshot: IssueSnapshot | null,
  changedFields: readonly string[],
): ReturnType<typeof snapshotForMutation> {
  if (snapshot === null) return null;
  return snapshotForMutation({
    ...snapshot,
    fields: Object.fromEntries(
      changedFields
        .filter((fieldId) => Object.hasOwn(snapshot.fields, fieldId))
        .map((fieldId) => [fieldId, snapshot.fields[fieldId]]),
    ),
  });
}

const readCommentEvidence = Effect.fnUntraced(function* (
  issueKey: IssueKey,
  options: CallOptions,
): Effect.fn.Return<CommentEvidence, JiraRequestError, Jira> {
  const context = yield* Jira;
  const items: CommentEvidence["items"] = [];
  let offset = 0;
  let expectedTotal: number | undefined;
  for (let pageIndex = 0; pageIndex < MAX_COMMENT_SCAN_PAGES; pageIndex += 1) {
    const params = new URLSearchParams({
      startAt: String(offset),
      maxResults: String(COMMENT_SCAN_PAGE_SIZE),
    });
    const response = record(
      yield* context.getJson(`issue/${encodeURIComponent(issueKey)}/comment?${params}`, options.signal),
      "comment evidence page",
    );
    if (
      !Array.isArray(response.comments) ||
      !Number.isSafeInteger(response.startAt) ||
      response.startAt !== offset ||
      !Number.isSafeInteger(response.total) ||
      (response.total as number) < 0 ||
      response.comments.length > COMMENT_SCAN_PAGE_SIZE
    ) {
      return { complete: false, items };
    }
    const total = response.total as number;
    if (expectedTotal !== undefined && expectedTotal !== total) return { complete: false, items };
    expectedTotal = total;
    if (
      total > MAX_COMMENT_SCAN_PAGES * COMMENT_SCAN_PAGE_SIZE ||
      offset + response.comments.length > total ||
      (offset < total && response.comments.length === 0)
    ) {
      return { complete: false, total, items };
    }
    for (const item of response.comments) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        return { complete: false, total, items };
      }
      const comment = item as Record<string, unknown>;
      const id = commentId(comment.id);
      if (id === undefined || typeof comment.body !== "string" || byteLength(comment.body) > MAX_COMMENT_BYTES) {
        return { complete: false, total, items };
      }
      items.push({ id, body: comment.body });
    }
    offset += response.comments.length;
    if (offset === total) return { complete: true, total, items };
  }
  return { complete: false, ...(expectedTotal === undefined ? {} : { total: expectedTotal }), items };
}, jiraFailures);

function transitionUnavailable(
  message = "The selected transition is not currently available for this issue.",
): JiraError {
  return new JiraError({ kind: "transition_unavailable", message });
}

type SelectedTransition = {
  id: string;
  destinationStatus: { id: string; name?: string };
  fields: Record<string, unknown>;
};

const getSelectedTransition = Effect.fnUntraced(function* (
  issueKey: IssueKey,
  selectedId: string,
  options: CallOptions,
): Effect.fn.Return<SelectedTransition, JiraRequestError, Jira> {
  const context = yield* Jira;
  const params = new URLSearchParams({ expand: "transitions.fields" });
  const response = record(
    yield* context.getJson(`issue/${encodeURIComponent(issueKey)}/transitions?${params}`, options.signal),
    "issue transitions",
  );
  if (!Array.isArray(response.transitions) || response.transitions.length > MAX_TRANSITIONS) {
    throw unexpected("issue transitions were missing or exceeded the bounded limit");
  }
  const selected = response.transitions.filter((value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const id = Schema.decodeUnknownResult(transitionIdSchema)(
      typeof (value as Record<string, unknown>).id === "number"
        ? String((value as Record<string, unknown>).id)
        : (value as Record<string, unknown>).id,
    );
    return Result.isSuccess(id) && id.success === selectedId;
  });
  if (selected.length !== 1) throw transitionUnavailable();
  const transition = record(selected[0], "selected transition");
  const rawTarget = transition.to;
  if (typeof rawTarget !== "object" || rawTarget === null || Array.isArray(rawTarget)) {
    throw transitionUnavailable("The selected transition has no destination status id.");
  }
  const target = rawTarget as Record<string, unknown>;
  const targetId = typeof target.id === "string" || typeof target.id === "number" ? String(target.id) : "";
  if (targetId.trim().length === 0 || targetId !== targetId.trim() || Buffer.byteLength(targetId, "utf8") > 128) {
    throw transitionUnavailable("The selected transition has no valid destination status id.");
  }
  const rawFields = transition.fields === undefined || transition.fields === null ? {} : transition.fields;
  const fields = record(rawFields, "selected transition fields");
  if (Object.keys(fields).length > MAX_TRANSITIONS) {
    throw unexpected("selected transition fields exceeded the bounded limit");
  }
  return {
    id: selectedId,
    destinationStatus: {
      id: targetId,
      ...(typeof target.name === "string" && Buffer.byteLength(target.name, "utf8") <= 512
        ? { name: target.name }
        : {}),
    },
    fields,
  };
}, jiraFailures);

export const addComment = Effect.fnUntraced(function* (
  input: ToolInput<"jira_add_comment">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_add_comment">, JiraRequestError, Jira> {
  const context = yield* Jira;
  requireWrites(context);
  const startedAt = yield* currentTimestamp;
  const body = yield* nativeCommentBody(input, options);
  const before = yield* readIssueSnapshot(input.issueKey, [], options);

  const write = yield* Effect.result(
    context.sendJson("POST", `issue/${encodeURIComponent(input.issueKey)}/comment`, { body }, options.signal),
  );
  if (Result.isFailure(write)) {
    if (!isUnknownOutcome(write.failure)) return yield* Effect.fail(write.failure);
    const after = yield* readAfter(input.issueKey, [], options);
    const data: MutationData = {
      operation: "add_comment",
      outcome: "unknown",
      jiraUrl: context.baseUrl.toString(),
      issueKey: input.issueKey,
      ...(before.id === undefined ? {} : { issueId: before.id }),
      browseUrl: issueBrowseUrl(context, input.issueKey),
      changedFields: [Schema.decodeUnknownSync(fieldIdSchema)("comment")],
      before: snapshotForMutation(before),
      after: snapshotForMutation(after),
      startedAt,
      finishedAt: yield* currentTimestamp,
      message: "The comment may have been saved. Reconcile the issue comments before retrying; no retry was sent.",
      reconciliation: { action: "list_comments", issueKey: input.issueKey },
    };
    return finalizeMutation(context, "jira_add_comment", data);
  }

  const posted = receivedComment(context, input.issueKey, write.success);
  let saved: Record<string, unknown> | undefined;
  if (posted !== undefined) {
    saved = yield* Effect.catchCause(readSavedComment(input.issueKey, posted.id, options), () =>
      Effect.succeed(undefined),
    );
  }
  const after = yield* readAfter(input.issueKey, [], options);
  const savedBody = typeof saved?.body === "string" ? saved.body : undefined;
  const confirmed = posted !== undefined && savedBody === body;
  const data: MutationData = {
    operation: "add_comment",
    outcome: confirmed ? "confirmed" : "unknown",
    jiraUrl: context.baseUrl.toString(),
    issueKey: input.issueKey,
    ...(before.id === undefined ? {} : { issueId: before.id }),
    browseUrl: issueBrowseUrl(context, input.issueKey),
    changedFields: [Schema.decodeUnknownSync(fieldIdSchema)("comment")],
    before: snapshotForMutation(before),
    after: snapshotForMutation(after),
    ...(posted === undefined
      ? {}
      : {
          comment: commentReceipt(
            context,
            input.issueKey,
            posted.id,
            saved ?? {
              body,
              ...(posted.created === undefined ? {} : { created: posted.created }),
              ...(posted.updated === undefined ? {} : { updated: posted.updated }),
            },
          ),
        }),
    startedAt,
    finishedAt: yield* currentTimestamp,
    ...(!confirmed
      ? {
          message:
            posted === undefined
              ? "Jira accepted the comment request but returned no verifiable comment id. Reconcile the issue comments before retrying."
              : saved === undefined
                ? "The comment id was returned, but the saved comment could not be read back. Reconcile before retrying."
                : "The saved comment body did not match the submitted native text. Reconcile before retrying.",
          reconciliation: { action: "list_comments" as const, issueKey: input.issueKey },
        }
      : {}),
  };
  return finalizeMutation(context, "jira_add_comment", data);
}, jiraFailures);

export const transitionIssue = Effect.fnUntraced(function* (
  input: ToolInput<"jira_transition_issue">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_transition_issue">, JiraRequestError, Jira> {
  const context = yield* Jira;
  requireWrites(context);
  const startedAt = yield* currentTimestamp;
  const transition = yield* getSelectedTransition(input.issueKey, input.transitionId, options);
  const requiredFields = Object.entries(transition.fields)
    .filter(
      ([, value]) =>
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value) &&
        (value as Record<string, unknown>).required === true,
    )
    .map(([id]) => id);
  const snapshotFields = [...new Set([...Object.keys(input.fields), ...requiredFields])];
  if (snapshotFields.length > 200) throw unexpected("transition snapshot field count exceeded the bounded limit");

  const before = yield* readIssueSnapshot(input.issueKey, snapshotFields, options);
  assertExpectedUpdated(before, input.expectedUpdated);
  validateTransitionFields(
    input.fields,
    transition.fields,
    {
      ...before.fields,
      ...(before.status === null ? {} : { status: before.status }),
    },
    input.comment !== undefined,
  );
  const body = input.comment === undefined ? undefined : yield* nativeCommentBody(input.comment, options);

  let beforeComments: CommentEvidence | undefined;
  if (body !== undefined) {
    beforeComments = yield* Effect.catchCause(readCommentEvidence(input.issueKey, options), () =>
      Effect.succeed({ complete: false, items: [] }),
    );
  }

  const current = yield* readIssueSnapshot(input.issueKey, snapshotFields, options);
  assertExpectedUpdated(current, input.expectedUpdated);

  const request: Record<string, unknown> = {
    transition: { id: input.transitionId },
    ...(Object.keys(input.fields).length === 0 ? {} : { fields: input.fields }),
    ...(body === undefined ? {} : { update: { comment: [{ add: { body } }] } }),
  };
  const write = yield* Effect.result(
    context.sendJson("POST", `issue/${encodeURIComponent(input.issueKey)}/transitions`, request, options.signal),
  );
  const postOutcomeUnknown = Result.isFailure(write);
  if (postOutcomeUnknown && !isUnknownOutcome(write.failure)) return yield* Effect.fail(write.failure);

  const after = yield* readAfter(input.issueKey, snapshotFields, options);
  let savedComment: CommentReceipt | undefined;
  let commentVerified = body === undefined;
  if (body !== undefined && beforeComments?.complete === true) {
    yield* Effect.gen(function* () {
      const afterComments = yield* readCommentEvidence(input.issueKey, options);
      if (afterComments.complete) {
        const beforeIds = new Set(beforeComments.items.map((item) => item.id));
        const added = afterComments.items.filter((item) => !beforeIds.has(item.id));
        if (added.length === 1 && added[0]?.body === body) {
          const item = added[0];
          savedComment = commentReceipt(context, input.issueKey, item.id, { body: item.body });
          const rawResponse = yield* context.getJson(
            `issue/${encodeURIComponent(input.issueKey)}/comment/${encodeURIComponent(item.id)}`,
            options.signal,
          );
          const readback = record(rawResponse, "transition comment readback");
          if (commentId(readback.id) === item.id && readback.body === body) {
            savedComment = commentReceipt(context, input.issueKey, item.id, readback);
            commentVerified = true;
          } else {
            savedComment = commentReceipt(context, input.issueKey, item.id);
          }
        }
      }
    }).pipe(Effect.catchCause(() => Effect.void));
  }

  const statusConfirmed =
    after !== null && after.key === input.issueKey && after.status?.id === transition.destinationStatus.id;
  const fieldsConfirmed = after !== null && fieldsMatch(input.fields, after.fields);
  const confirmed = !postOutcomeUnknown && statusConfirmed && fieldsConfirmed && commentVerified;
  const changedFields = [
    Schema.decodeUnknownSync(fieldIdSchema)("status"),
    ...Object.keys(input.fields).map((id) => Schema.decodeUnknownSync(fieldIdSchema)(id)),
    ...(body === undefined ? [] : [Schema.decodeUnknownSync(fieldIdSchema)("comment")]),
  ];
  const message = confirmed
    ? undefined
    : !statusConfirmed
      ? "The transition was accepted or may have run, but the resulting status could not be confirmed as the selected destination. Reconcile before retrying."
      : !fieldsConfirmed
        ? "The selected destination status was observed, but requested transition fields could not be confirmed. Reconcile the issue fields before retrying."
        : body !== undefined && !commentVerified
          ? "The selected destination status was observed, but the transition comment could not be uniquely verified. Reconcile comments before retrying."
          : "The transition request outcome is unknown. Reconcile the issue before retrying.";
  const data: MutationData = {
    operation: "transition_issue",
    outcome: confirmed ? "confirmed" : "unknown",
    jiraUrl: context.baseUrl.toString(),
    issueKey: input.issueKey,
    ...(before.id === undefined ? {} : { issueId: before.id }),
    browseUrl: issueBrowseUrl(context, input.issueKey),
    changedFields,
    before: transitionSnapshotForResult(before, Object.keys(input.fields)),
    after: transitionSnapshotForResult(after, Object.keys(input.fields)),
    ...(savedComment === undefined ? {} : { comment: savedComment }),
    transitionId: transition.id,
    destinationStatus: transition.destinationStatus,
    startedAt,
    finishedAt: yield* currentTimestamp,
    concurrency: "preflight_only",
    ...(message === undefined
      ? {}
      : {
          message,
          reconciliation:
            statusConfirmed && fieldsConfirmed && body !== undefined && !commentVerified
              ? { action: "list_comments" as const, issueKey: input.issueKey }
              : { action: "read_issue" as const, issueKey: input.issueKey },
        }),
  };
  return finalizeMutation(context, "jira_transition_issue", data);
}, jiraFailures);
