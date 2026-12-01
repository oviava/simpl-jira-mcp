import { JiraError } from "./core.js";
import type { ValueOmission } from "./core.js";
import {
  fieldIdSchema,
  issueIdSchema,
  issueKeySchema,
  updatedSchema,
  type FieldId,
  type IssueKey,
  type ToolOutput,
  type Updated,
} from "../schemas.js";
import { MAX_FIELD_BYTES, array, byteLength, fitsMirroredReadResult, jsonRecord, mappedUser, optionalString, record, requiredId, requiredString } from "./response.js";
import type { ReadResult } from "./core.js";

const defaultIssueFields = [
  "summary", "project", "issuetype", "status", "assignee", "reporter", "priority", "labels", "created", "updated", "description",
] as const;

export function fieldSelection(requested: FieldId[] | undefined): { jiraFields: string[]; visibleFields: Set<string> } {
  const visible: string[] = requested === undefined ? [...defaultIssueFields] : [...requested];
  const jiraFields = [...new Set([...visible, "updated", "issuelinks"])]
  return { jiraFields, visibleFields: new Set(visible) };
}

export function readIssueFields(
  rawFields: Record<string, unknown>,
  visible: Set<string>,
  issueKey: IssueKey,
  updated: Updated,
  pathPrefix: string,
  omissions: ValueOmission[],
): Record<FieldId, unknown> {
  const fields: Record<FieldId, unknown> = {};
  for (const [rawId, value] of Object.entries(rawFields)) {
    if (!visible.has(rawId)) continue;
    const parsedId = fieldIdSchema.safeParse(rawId);
    if (!parsedId.success) continue;
    if (byteLength(value) > MAX_FIELD_BYTES) {
      omissions.push({
        path: `${pathPrefix}.fields.${rawId}`,
        reason: "result_limit",
        recovery: { tool: "jira_read_issue_field", issueKey, fieldId: parsedId.data, expectedUpdated: updated },
      });
      continue;
    }
    fields[parsedId.data] = value;
  }
  return fields;
}

export function issueSummary(
  raw: unknown,
  baseUrl: URL,
  visible: Set<string>,
  path: string,
  omissions: ValueOmission[],
): ToolOutput<"jira_search_issues">["data"]["items"][number] {
  const issue = record(raw, "issue");
  const fields = record(issue.fields, "issue.fields");
  const key = requiredId(issueKeySchema, issue.key, "issue.key");
  const updated = requiredId(updatedSchema, fields.updated, "issue.fields.updated");
  const id = requiredId(issueIdSchema, issue.id, "issue.id");
  const browseUrl = new URL(`browse/${key}`, baseUrl).toString();
  return {
    id,
    key,
    browseUrl,
    updated,
    fields: readIssueFields(fields, visible, key, updated, path, omissions),
  };
}

export function fitIssueResult<T extends { fields: Record<string, unknown>; key: IssueKey; updated: Updated }>(
  result: ReadResult<T>,
): ReadResult<T> {
  let data = result.data;
  while (!fitsMirroredReadResult({ ...result, data })) {
    const candidates = Object.entries(data.fields)
      .map(([fieldId, value]) => ({ fieldId, size: byteLength(value) }))
      .sort((left, right) => right.size - left.size);
    const candidate = candidates[0];
    if (candidate === undefined) {
      throw new JiraError({
        kind: "response_too_large",
        message: "The Jira issue exceeds the MCP response limit. Select fewer fields.",
      });
    }
    const fields = { ...data.fields };
    delete fields[candidate.fieldId];
    const parsedId = fieldIdSchema.safeParse(candidate.fieldId);
    const omission: ValueOmission = {
      path: `data.fields.${candidate.fieldId}`,
      reason: "result_limit",
      recovery: parsedId.success
        ? { tool: "jira_read_issue_field", issueKey: data.key, fieldId: parsedId.data, expectedUpdated: data.updated }
        : { action: "select_fewer_fields" },
    };
    data = { ...data, fields };
    result = { ...result, omissions: [...result.omissions, omission] };
  }
  return { ...result, data };
}

export function mapIssueLinks(value: unknown): Array<{ id: string; type: string; direction: "inward" | "outward"; otherIssue: IssueKey }> {
  if (value === undefined || value === null) return [];
  return array(value, "issue links").map(item => {
    const link = record(item, "issue link");
    const type = record(link.type, "issue link type");
    const inward = link.inwardIssue;
    const outward = link.outwardIssue;
    const direction = inward !== undefined ? "inward" as const : "outward" as const;
    const other = record(inward ?? outward, "linked issue");
    return {
      id: requiredString(String(link.id ?? ""), "issue link id"),
      type: optionalString(type.name) ?? optionalString(type.inward) ?? "unknown",
      direction,
      otherIssue: requiredId(issueKeySchema, other.key, "linked issue key"),
    };
  });
}

export function mapFieldMap<T>(value: unknown, convert: (value: unknown) => T): Record<FieldId, T> {
  if (value === undefined || value === null) return {};
  const result: Record<FieldId, T> = {};
  for (const [rawId, item] of Object.entries(record(value, "field metadata"))) {
    const id = fieldIdSchema.safeParse(rawId);
    if (id.success) result[id.data] = convert(item);
  }
  return result;
}

export function mapChangelog(value: unknown): {
  requested: true;
  entries: Array<{
    id: string; created: string; author: { displayName: string; name?: string; active?: boolean } | null;
    changes: Array<{ field: string; fieldId?: FieldId; from: string | null; to: string | null }>;
  }>;
  returnedCount: number;
  startAt?: number;
  total?: number;
  completeness: "complete" | "partial" | "unknown";
  continuation: { supported: false; reason: "endpoint_unverified" };
} {
  const changelog = record(value ?? {}, "changelog");
  const histories = Array.isArray(changelog.histories) ? changelog.histories : [];
  const entries = histories.map(item => {
    const history = record(item, "history entry");
    const rawItems = Array.isArray(history.items) ? history.items : [];
    return {
      id: requiredString(String(history.id ?? ""), "history id"),
      created: requiredString(history.created, "history created"),
      author: mappedUser(history.author),
      changes: rawItems.map(changeValue => {
        const change = record(changeValue, "history change");
        const field = requiredString(change.field, "history field");
        const fieldId = optionalString(change.fieldId);
        return {
          field,
          ...(fieldId === undefined || !fieldIdSchema.safeParse(fieldId).success ? {} : { fieldId: fieldIdSchema.parse(fieldId) }),
          from: optionalString(change.from) ?? null,
          to: optionalString(change.to) ?? null,
        };
      }),
    };
  });
  const startAt = typeof changelog.startAt === "number" ? changelog.startAt : undefined;
  const total = typeof changelog.total === "number" ? changelog.total : undefined;
  const completeness = total === undefined
    ? "unknown"
    : (startAt ?? 0) + entries.length >= total ? "complete" : "partial";
  return {
    requested: true,
    entries,
    returnedCount: entries.length,
    ...(startAt === undefined ? {} : { startAt }),
    ...(total === undefined ? {} : { total }),
    completeness,
    continuation: { supported: false, reason: "endpoint_unverified" },
  };
}