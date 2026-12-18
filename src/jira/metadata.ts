import { jiraFailures, Jira, type CallOptions, type JiraRequestError } from "./core.js";
import * as Effect from "effect/Effect";
import {
  fieldIdSchema,
  issueTypeIdSchema,
  outputSchemas,
  transitionIdSchema,
  type FieldId,
  type JsonValue,
  type ToolInput,
  type ToolOutput,
} from "../schemas.js";
import {
  array,
  asNamedValue,
  compareText,
  createReadResult,
  fitNestedPageResult,
  fitPageResult,
  fromUpstream,
  jsonRecord,
  optionalString,
  pageFromArray,
  pageFromUpstream,
  record,
  requiredBoolean,
  requiredId,
  requiredString,
} from "./response.js";

export const listTransitions = Effect.fnUntraced(function* (
  input: ToolInput<"jira_list_transitions">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_list_transitions">, JiraRequestError, Jira> {
  const context = yield* Jira;
  const params = new URLSearchParams({ expand: "transitions.fields" });
  const response = record(
    yield* context.getJson(`issue/${encodeURIComponent(input.issueKey)}/transitions?${params}`, options.signal),
    "transitions response",
  );
  const rawTransitions = array(response.transitions, "transitions");
  const transitions = rawTransitions
    .map((value) => {
      const transition = record(value, "transition");
      const target = asNamedValue(transition.to, "transition target");
      const fields =
        transition.fields === undefined || transition.fields === null
          ? []
          : Object.entries(record(transition.fields, "transition fields"))
              .map(([id, field]) => {
                const mapped = mapFieldMetadata({ ...record(field, "transition field"), fieldId: id });
                return mapped;
              })
              .sort((left, right) => compareText(left.id, right.id));
      return {
        id: requiredId(transitionIdSchema, transition.id, "transition.id"),
        name: requiredString(transition.name, "transition.name"),
        targetStatus: target,
        fields,
      };
    })
    .sort((left, right) => compareText(left.id, right.id) || compareText(left.name, right.name));
  const result = yield* createReadResult(
    pageFromArray(transitions, input.startAt, input.maxResults),
    context.baseUrl.toString(),
  );
  return fromUpstream(
    outputSchemas.jira_list_transitions,
    fitPageResult(result, "jira_list_transitions"),
    "transition page",
  );
}, jiraFailures);

export const getCreateMetadata = Effect.fnUntraced(function* (
  input: ToolInput<"jira_get_create_metadata">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_get_create_metadata">, JiraRequestError, Jira> {
  const context = yield* Jira;
  const params = new URLSearchParams({ startAt: String(input.startAt), maxResults: String(input.maxResults) });
  const projectKey = encodeURIComponent(input.projectKey);
  const path =
    input.issueTypeId === undefined
      ? `issue/createmeta/${projectKey}/issuetypes?${params}`
      : `issue/createmeta/${projectKey}/issuetypes/${encodeURIComponent(input.issueTypeId)}?${params}`;
  const response = record(yield* context.getJson(path, options.signal), "create metadata page");
  const rawValues = array(response.values, "create metadata values");
  const startAt = typeof response.startAt === "number" ? response.startAt : input.startAt;
  const total = typeof response.total === "number" ? response.total : undefined;
  const data =
    input.issueTypeId === undefined
      ? {
          kind: "issueTypes" as const,
          projectKey: input.projectKey,
          page: pageFromUpstream(
            rawValues.map((value) => {
              const issueType = record(value, "creatable issue type");
              return {
                id: requiredId(issueTypeIdSchema, issueType.id, "issue type id"),
                name: requiredString(issueType.name, "issue type name"),
              };
            }),
            startAt,
            total,
            undefined,
          ),
        }
      : {
          kind: "fields" as const,
          projectKey: input.projectKey,
          issueTypeId: input.issueTypeId,
          page: pageFromUpstream(rawValues.map(mapFieldMetadata), startAt, total, undefined),
        };
  const result = yield* createReadResult(data, context.baseUrl.toString());
  return fromUpstream(
    outputSchemas.jira_get_create_metadata,
    fitNestedPageResult(result, "jira_get_create_metadata"),
    "create metadata",
  );
}, jiraFailures);

export const getEditMetadata = Effect.fnUntraced(function* (
  input: ToolInput<"jira_get_edit_metadata">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_get_edit_metadata">, JiraRequestError, Jira> {
  const context = yield* Jira;
  const response = record(
    yield* context.getJson(`issue/${encodeURIComponent(input.issueKey)}/editmeta`, options.signal),
    "edit metadata",
  );
  const fields = Object.entries(record(response.fields, "editable fields"))
    .map(([id, value]) => mapFieldMetadata({ ...record(value, "editable field"), fieldId: id }))
    .sort((left, right) => compareText(left.id, right.id));
  const result = yield* createReadResult(
    { issueKey: input.issueKey, page: pageFromArray(fields, input.startAt, input.maxResults) },
    context.baseUrl.toString(),
  );
  return fromUpstream(
    outputSchemas.jira_get_edit_metadata,
    fitNestedPageResult(result, "jira_get_edit_metadata"),
    "edit metadata",
  );
}, jiraFailures);

function mapFieldMetadata(value: unknown): {
  id: FieldId;
  name: string;
  required: boolean | "unknown";
  schema: Record<string, JsonValue> | null;
  operations: string[] | "unknown";
  allowedValues: unknown[] | "unknown";
  defaultValue?: unknown;
} {
  const field = record(value, "field metadata");
  const id = requiredId(fieldIdSchema, field.fieldId ?? field.id, "field metadata.id");
  const schema =
    field.schema === null || field.schema === undefined ? null : jsonRecord(field.schema, "field metadata.schema");
  const required =
    field.required === undefined || field.required === null
      ? "unknown"
      : requiredBoolean(field.required, "field metadata.required");
  const operations =
    field.operations === undefined || field.operations === null
      ? "unknown"
      : array(field.operations, "field metadata.operations").map((item) => requiredString(item, "field operation"));
  const allowedValues =
    field.allowedValues === undefined || field.allowedValues === null
      ? "unknown"
      : array(field.allowedValues, "field metadata.allowedValues");
  return {
    id,
    name: optionalString(field.name) ?? id,
    required,
    schema,
    operations,
    allowedValues,
    ...(Object.hasOwn(field, "defaultValue") ? { defaultValue: field.defaultValue } : {}),
  };
}
