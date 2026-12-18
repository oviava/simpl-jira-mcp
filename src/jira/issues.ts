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
import { outputSchemas, updatedSchema, type ToolInput, type ToolOutput } from "../schemas.js";
import {
  array,
  compareText,
  createReadResult,
  fitsMirroredReadResult,
  fitPageResult,
  fromUpstream,
  jsonRecord,
  makeTextWindow,
  optionalString,
  pageFromArray,
  pageFromUpstream,
  record,
  requiredId,
  requiredString,
} from "./response.js";
import {
  fieldSelection,
  fitIssueResult,
  issueSummary,
  mapChangelog,
  mapFieldMap,
  mapIssueLinks,
} from "./issue-projection.js";

export const searchIssues = Effect.fnUntraced(function* (
  input: ToolInput<"jira_search_issues">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_search_issues">, JiraRequestError, Jira> {
  const context = yield* Jira;
  const selection = fieldSelection(input.fields);
  const params = new URLSearchParams({
    jql: input.jql,
    startAt: String(input.startAt),
    maxResults: String(input.maxResults),
    fields: selection.jiraFields.join(","),
  });
  const response = record(yield* context.getJson(`search?${params}`, options.signal), "search response");
  const rawIssues = array(response.issues, "search.issues");
  const omissions: ValueOmission[] = [];
  const issues = rawIssues.map((value, index) =>
    issueSummary(value, context.baseUrl, selection.visibleFields, `data.items[${index}]`, omissions),
  );
  const total = typeof response.total === "number" ? response.total : undefined;
  const result = yield* createReadResult(
    pageFromUpstream(issues, input.startAt, total, undefined),
    context.baseUrl.toString(),
    omissions,
  );
  return fromUpstream(
    outputSchemas.jira_search_issues,
    fitPageResult(result, "jira_search_issues"),
    "issue search page",
  );
}, jiraFailures);

export const getIssue = Effect.fnUntraced(function* (
  input: ToolInput<"jira_get_issue">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_get_issue">, JiraRequestError, Jira> {
  const context = yield* Jira;
  const selection = fieldSelection(input.fields);
  const params = new URLSearchParams({
    fields: selection.jiraFields.join(","),
    expand: input.includeChangelog ? "names,schema,changelog" : "names,schema",
  });
  const raw = record(
    yield* context.getJson(`issue/${encodeURIComponent(input.issueKey)}?${params}`, options.signal),
    "issue response",
  );
  const rawFields = record(raw.fields, "issue.fields");
  const omissions: ValueOmission[] = [];
  const summary = issueSummary(raw, context.baseUrl, selection.visibleFields, "data", omissions);
  const links = mapIssueLinks(rawFields.issuelinks);
  const names = mapFieldMap(raw.names, (value) => requiredString(value, "field name"));
  const schemas = mapFieldMap(raw.schema, (value) => jsonRecord(value, "field schema"));
  const changelog = input.includeChangelog ? mapChangelog(raw.changelog) : { requested: false as const };
  let result = yield* createReadResult(
    { ...summary, names, schemas, links, changelog },
    context.baseUrl.toString(),
    omissions,
  );
  result = yield* fitIssueResult(result);
  return fromUpstream(outputSchemas.jira_get_issue, result, "issue detail");
}, jiraFailures);

export const readIssueField = Effect.fnUntraced(function* (
  input: ToolInput<"jira_read_issue_field">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_read_issue_field">, JiraRequestError, Jira> {
  const context = yield* Jira;
  const params = new URLSearchParams({ fields: `updated,${input.fieldId}` });
  const response = record(
    yield* context.getJson(`issue/${encodeURIComponent(input.issueKey)}?${params}`, options.signal),
    "issue field response",
  );
  const fields = record(response.fields, "issue field data");
  const updated = requiredId(updatedSchema, fields.updated, "issue updated");
  if (input.expectedUpdated !== undefined && updated !== input.expectedUpdated) {
    throw new JiraError({
      kind: "source_changed",
      message: "The issue changed between text windows. Restart the read at offset zero.",
    });
  }
  if (!Object.hasOwn(fields, input.fieldId)) {
    throw new JiraError({ kind: "invalid_input", message: "Jira did not return the requested field for this issue." });
  }
  const rawValue = fields[input.fieldId];
  const result = yield* createReadResult(
    makeTextWindow(rawValue, updated, input.offset, input.length),
    context.baseUrl.toString(),
  );
  if (!fitsMirroredReadResult(result))
    throw new JiraError({
      kind: "response_too_large",
      message: "The requested text window exceeds the MCP response limit. Request a shorter window.",
    });
  return fromUpstream(outputSchemas.jira_read_issue_field, result, "issue field window");
}, jiraFailures);

export const listRemoteLinks = Effect.fnUntraced(function* (
  input: ToolInput<"jira_list_remote_links">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_list_remote_links">, JiraRequestError, Jira> {
  const context = yield* Jira;
  const raw = array(
    yield* context.getJson(`issue/${encodeURIComponent(input.issueKey)}/remotelink`, options.signal),
    "remote links",
  );
  const links = raw
    .map((value) => {
      const link = record(value, "remote link");
      const object = record(link.object, "remote link object");
      const url = requiredString(object.url, "remote link URL");
      if (!isHttpUrl(url)) throw unexpected("remote link URL was invalid");
      return {
        id: requiredString(String(link.id ?? ""), "remote link id"),
        title: optionalString(object.title) ?? url,
        url,
      };
    })
    .sort((left, right) => compareText(left.id, right.id) || compareText(left.title, right.title));
  const result = yield* createReadResult(
    pageFromArray(links, input.startAt, input.maxResults),
    context.baseUrl.toString(),
  );
  return fromUpstream(
    outputSchemas.jira_list_remote_links,
    fitPageResult(result, "jira_list_remote_links"),
    "remote link page",
  );
}, jiraFailures);

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}
