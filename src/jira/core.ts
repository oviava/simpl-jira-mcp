import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { CommentId, FieldId, IssueKey, ProjectKey, ToolName, Updated } from "../schemas.js";

export type Config = {
  jiraUrl: URL;
  token: string;
  writesEnabled: boolean;
};
export interface JiraContext {
  readonly baseUrl: URL;
  readonly agileRoot: URL;
  readonly writesEnabled: boolean;
  getJson(path: string, signal: AbortSignal, root?: URL): Effect.Effect<unknown, JiraRequestError>;
  sendJson(
    method: "POST" | "PUT",
    path: string,
    body: unknown,
    callerSignal: AbortSignal,
  ): Effect.Effect<unknown, JiraRequestError>;
  getBytes(
    url: URL,
    signal: AbortSignal,
    mimeType: string,
    expectedBytes: number,
  ): Effect.Effect<Uint8Array, JiraRequestError>;
}
export class Jira extends Context.Service<Jira, JiraContext>()("jira-mcp/Jira") {}

export type CallOptions = { signal: AbortSignal };
export type Permission = "allowed" | "denied" | "unknown";
export type PermissionScope =
  | { kind: "global" }
  | { kind: "project"; projectKey: ProjectKey }
  | { kind: "issue"; issueKey: IssueKey };
export type Provenance = { jiraUrl: string; observedAt: string };
export type PageEvidence =
  | { source: "total"; total: number }
  | { source: "isLast"; isLast: boolean; total?: number }
  | { source: "catalog"; total: number }
  | { source: "unknown" };
export type Page<T> = {
  items: T[];
  startAt: number;
  returnedCount: number;
  hasMore: true | false | "unknown";
  nextStartAt?: number;
  upstream: PageEvidence;
};
export type TextRead =
  | { tool: "jira_read_issue_field"; issueKey: IssueKey; fieldId: FieldId; expectedUpdated: Updated }
  | { tool: "jira_read_comment"; issueKey: IssueKey; commentId: CommentId; expectedUpdated: Updated };
export type ValueOmission = {
  path: string;
  reason: "result_limit";
  recovery: TextRead | { action: "select_fewer_fields" } | { action: "unavailable"; explanation: string };
};
export type ReadResult<T> = {
  data: T;
  provenance: Provenance;
  omissions: ValueOmission[];
};
export type JiraFailure =
  | { kind: "invalid_input"; message: string; fields?: FieldId[] }
  | { kind: "writes_disabled"; message: string }
  | { kind: "unauthenticated" | "forbidden" | "not_found_or_hidden"; message: string }
  | {
      kind: "field_validation";
      message: string;
      source: "local_preflight" | "server";
      fieldErrors?: Record<string, string>;
      messages?: string[];
    }
  | { kind: "conflict"; message: string; expectedUpdated?: string; observedUpdated?: string }
  | { kind: "transition_unavailable"; message: string }
  | { kind: "unknown_outcome"; message: string }
  | { kind: "throttled"; message: string; retryAfterMs?: number }
  | { kind: "timeout" | "unavailable" | "unexpected_response" | "response_too_large"; message: string }
  | {
      kind: "response_too_large";
      message: string;
      operation: string;
      outcome: "confirmed" | "unknown";
      issueKey?: string;
      issueId?: string;
      commentId?: string;
      projectKey?: string;
    }
  | {
      kind: "result_too_large";
      message: string;
      resource:
        | { kind: "issue"; issueKey: IssueKey }
        | { kind: "catalog_item"; tool: ToolName; id: string; startAt: number };
      recovery?: { action: "select_fewer_fields" } | { action: "unavailable"; explanation: string };
    }
  | { kind: "source_changed" | "unsupported_value"; message: string };

export class JiraError extends Data.TaggedError("JiraError")<{
  readonly failure: JiraFailure;
  readonly message: string;
}> {
  constructor(failure: JiraFailure) {
    super({ failure, message: failure.message });
  }
}

export class JiraCancelled extends Data.TaggedError("JiraCancelled")<{ readonly reason: unknown }> {}

export type JiraRequestError = JiraError | JiraCancelled;

// Synchronous Jira projections and preflight validators raise JiraError.
export function jiraFailures<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | JiraError, R> {
  return Effect.catchDefect(effect, (defect) =>
    defect instanceof JiraError ? Effect.fail(defect) : Effect.die(defect),
  );
}

export function unexpected(detail: string): JiraError {
  return new JiraError({ kind: "unexpected_response", message: `Jira returned an unexpected response. (${detail})` });
}

export const currentTimestamp = Effect.map(DateTime.now, DateTime.formatIso);

const decodeUrl = Schema.decodeUnknownOption(Schema.URLFromString);
const writeFlags = Schema.is(Schema.Literals(["true", "false"]));

export function readConfig(env: Record<string, string | undefined>): Config {
  const rawUrl = env.JIRA_URL?.trim();
  if (rawUrl === undefined || rawUrl.length === 0) throw new Error("JIRA_URL is required.");
  const token = env.JIRA_KEY;
  if (token === undefined || token.trim().length === 0) throw new Error("JIRA_KEY is required.");

  const parsedUrl = decodeUrl(rawUrl);
  if (Option.isNone(parsedUrl)) throw new Error("JIRA_URL must be an absolute HTTPS URL.");
  const jiraUrl = parsedUrl.value;
  if (
    jiraUrl.protocol !== "https:" ||
    jiraUrl.username !== "" ||
    jiraUrl.password !== "" ||
    jiraUrl.search !== "" ||
    jiraUrl.hash !== ""
  ) {
    throw new Error("JIRA_URL must use HTTPS and cannot contain credentials, a query, or a fragment.");
  }
  jiraUrl.pathname = `${jiraUrl.pathname.replace(/\/+$/, "")}/`;
  if (jiraUrl.pathname === "//") jiraUrl.pathname = "/";

  const writeFlag = env.JIRA_ENABLE_WRITES?.trim();
  if (writeFlag !== undefined && !writeFlags(writeFlag)) {
    throw new Error("JIRA_ENABLE_WRITES must be either true or false.");
  }
  return { jiraUrl, token, writesEnabled: writeFlag === "true" };
}
