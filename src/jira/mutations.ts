import * as Schema from "effect/Schema";
import * as Predicate from "effect/Predicate";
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
  fieldIdSchema,
  issueIdSchema,
  issueKeySchema,
  issueTypeIdSchema,
  outputSchemas,
  updatedSchema,
  userNameSchema,
  type FieldId,
  type IssueKey,
  type ProjectKey,
  type ToolInput,
  type ToolOutput,
  type Updated,
} from "../schemas.js";
import { MAX_TOOL_BYTES, byteLength, record } from "./response.js";

export const WRITE_TOOL_NAMES = [
  "jira_create_issue",
  "jira_update_issue",
  "jira_assign_issue",
  "jira_add_comment",
  "jira_transition_issue",
] as const;
export type WriteToolName = (typeof WRITE_TOOL_NAMES)[number];
export type MutationOperation = "create_issue" | "update_issue" | "assign_issue" | "add_comment" | "transition_issue";

export type IssueSnapshot = {
  key: IssueKey;
  id?: string;
  updated: Updated;
  status: { id?: string; name?: string } | null;
  fields: Record<string, unknown>;
};

type MutationSnapshot = {
  updated?: Updated;
  status: { id?: string; name?: string; idTruncated?: boolean; nameTruncated?: boolean } | null;
  fields: Record<string, unknown>;
};

export type MutationData = {
  operation: MutationOperation;
  outcome: "confirmed" | "unknown";
  jiraUrl: string;
  issueKey?: IssueKey;
  issueId?: string;
  browseUrl?: string;
  changedFields: FieldId[];
  before: MutationSnapshot | null;
  after: MutationSnapshot | null;
  comment?: {
    id: string;
    url: string;
    body?: string;
    created?: string;
    updated?: string;
  };
  transitionId?: string;
  destinationStatus?: { id: string; name?: string };
  startedAt: string;
  finishedAt: string;
  concurrency?: "preflight_only";
  message?: string;
  reconciliation?: {
    action: "read_issue" | "list_comments";
    issueKey?: IssueKey;
    issueId?: string;
    projectKey?: ProjectKey;
  };
};

const MAX_METADATA_PAGES = 20;
const METADATA_PAGE_SIZE = 100;
const MAX_METADATA_ITEMS = MAX_METADATA_PAGES * METADATA_PAGE_SIZE;
const MAX_SNAPSHOT_FIELD_BYTES = 1_200;
const RESERVED_CREATE_FIELDS = new Set(["project", "issuetype", "status", "comment"]);
const RESERVED_UPDATE_FIELDS = new Set(["project", "issuetype", "status", "assignee", "comment"]);
const RESERVED_TRANSITION_FIELDS = new Set(["project", "issuetype", "status", "assignee", "comment"]);
const MAX_LOCAL_FIELD_ERRORS = 40;
const OMITTED_FIELD_ERRORS_MESSAGE =
  "Additional missing-field errors were omitted; page through current create metadata to inspect remaining required fields.";

const isFieldId = Schema.is(fieldIdSchema);
const isIssueTypeId = Schema.is(issueTypeIdSchema);

function localFieldFailure(message: string, fieldErrors?: Record<string, string>): JiraError {
  const validErrors = Object.entries(fieldErrors ?? {}).filter(
    ([fieldId, error]) => isFieldId(fieldId) && typeof error === "string",
  );
  const boundedErrors = Object.fromEntries(validErrors.slice(0, MAX_LOCAL_FIELD_ERRORS));
  return new JiraError({
    kind: "field_validation",
    message,
    source: "local_preflight",
    ...(validErrors.length === 0 ? {} : { fieldErrors: boundedErrors }),
    ...(validErrors.length > MAX_LOCAL_FIELD_ERRORS ? { messages: [OMITTED_FIELD_ERRORS_MESSAGE] } : {}),
  });
}

export function requireWrites(context: JiraContext): void {
  if (!context.writesEnabled) {
    throw new JiraError({ kind: "writes_disabled", message: "Jira writes are disabled." });
  }
}

export function issueBrowseUrl(context: JiraContext, key: IssueKey): string {
  return new URL(`browse/${encodeURIComponent(key)}`, context.baseUrl).toString();
}

export function assertExpectedUpdated(snapshot: IssueSnapshot, expected: Updated): void {
  if (snapshot.updated !== expected) {
    throw new JiraError({
      kind: "conflict",
      message: "The issue changed since it was read. Refresh it before attempting another update.",
      expectedUpdated: expected,
      observedUpdated: snapshot.updated,
    });
  }
}

export const readIssueSnapshot = Effect.fnUntraced(function* (
  issue: string,
  requestedFields: readonly string[],
  options: CallOptions,
): Effect.fn.Return<IssueSnapshot, JiraRequestError, Jira> {
  const context = yield* Jira;
  const fieldIds = [...new Set(requestedFields)];
  const params = new URLSearchParams({ fields: [...new Set(["updated", "status", ...fieldIds])].join(",") });
  const raw = record(
    yield* context.getJson(`issue/${encodeURIComponent(issue)}?${params}`, options.signal),
    "issue snapshot",
  );
  const rawFields = record(raw.fields, "issue snapshot fields");
  const key = Schema.decodeUnknownResult(issueKeySchema)(raw.key);
  if (!Result.isSuccess(key)) throw unexpected("issue snapshot key was invalid");
  const requestedKey = Schema.decodeUnknownResult(issueKeySchema)(issue);
  if (Result.isSuccess(requestedKey) && requestedKey.success !== key.success) {
    throw unexpected("issue snapshot key did not match the requested issue");
  }
  const updated = Schema.decodeUnknownResult(updatedSchema)(rawFields.updated);
  if (!Result.isSuccess(updated)) throw unexpected("issue snapshot updated timestamp was invalid");
  if (!Object.hasOwn(rawFields, "status")) throw unexpected("issue snapshot status was missing");
  const rawStatus = rawFields.status;
  let status: IssueSnapshot["status"] = null;
  if (rawStatus !== null && rawStatus !== undefined) {
    const statusObject = record(rawStatus, "issue status");
    const id =
      typeof statusObject.id === "string" || typeof statusObject.id === "number" ? String(statusObject.id) : undefined;
    const name = typeof statusObject.name === "string" ? statusObject.name : undefined;
    status = { ...(id === undefined ? {} : { id }), ...(name === undefined ? {} : { name }) };
  }
  const fields: Record<string, unknown> = {};
  for (const fieldId of fieldIds) {
    if (Object.hasOwn(rawFields, fieldId)) fields[fieldId] = rawFields[fieldId];
  }
  const id = Schema.decodeUnknownResult(issueIdSchema)(typeof raw.id === "number" ? String(raw.id) : raw.id);
  return {
    key: key.success,
    ...(Result.isSuccess(id) ? { id: id.success } : {}),
    updated: updated.success,
    status,
    fields,
  };
}, jiraFailures);

function boundedText(value: string, maxBytes: number): { value: string; truncated: boolean } {
  let bounded = "";
  let bytes = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (bytes + characterBytes > maxBytes) return { value: bounded, truncated: true };
    bounded += character;
    bytes += characterBytes;
  }
  return { value: bounded, truncated: false };
}

function statusSnapshot(status: IssueSnapshot["status"]): MutationSnapshot["status"] {
  if (status === null) return null;
  const id = status.id === undefined ? undefined : boundedText(status.id, 128);
  const name = status.name === undefined ? undefined : boundedText(status.name, 512);
  return {
    ...(id === undefined ? {} : { id: id.value, ...(id.truncated ? { idTruncated: true } : {}) }),
    ...(name === undefined ? {} : { name: name.value, ...(name.truncated ? { nameTruncated: true } : {}) }),
  };
}

function boundedValue(value: unknown): unknown {
  if (byteLength(value) <= MAX_SNAPSHOT_FIELD_BYTES) return value;
  if (typeof value === "string") {
    let preview = "";
    for (const character of value) {
      if (Buffer.byteLength(preview + character, "utf8") > 512) break;
      preview += character;
    }
    return { truncated: true, preview };
  }
  return { truncated: true };
}

export function snapshotForMutation(snapshot: IssueSnapshot | null): MutationSnapshot | null {
  if (snapshot === null) return null;
  return {
    updated: snapshot.updated,
    status: statusSnapshot(snapshot.status),
    fields: Object.fromEntries(
      Object.entries(snapshot.fields).map(([fieldId, value]) => [fieldId, boundedValue(value)]),
    ),
  };
}

// A receipt is constructed only after dispatch. Losing it is not evidence
// that the write failed, and must never prompt an automatic retry.
export function mutationReceiptTooLarge(data: {
  operation: MutationOperation;
  outcome: MutationData["outcome"];
  issueKey?: string | undefined;
  issueId?: string | undefined;
  comment?: { id: string } | undefined;
  reconciliation?: { projectKey?: string | undefined } | undefined;
}): JiraError {
  const issueKey = data.issueKey;
  const issueId = data.issueId;
  const commentId = data.comment?.id;
  const projectKey = data.reconciliation?.projectKey;
  const guidance =
    data.operation === "add_comment" || data.operation === "transition_issue"
      ? "Verify the issue and check its saved comments."
      : data.operation === "create_issue" && issueKey === undefined
        ? "Search the original project using the original submission details."
        : "Verify the issue and requested fields in Jira.";
  return new JiraError({
    kind: "response_too_large",
    operation: data.operation,
    outcome: data.outcome,
    message:
      (data.outcome === "confirmed"
        ? "Jira confirmed the mutation, but its receipt exceeds the MCP response limit. Do not repeat the write. "
        : "The mutation outcome is unknown and its receipt exceeds the MCP response limit. Do not retry without reconciling. ") +
      guidance,
    ...(issueKey === undefined ? {} : { issueKey }),
    ...(issueId === undefined || issueId.length > 128 ? {} : { issueId }),
    ...(commentId === undefined || commentId.length > 128 ? {} : { commentId }),
    ...(projectKey === undefined ? {} : { projectKey }),
  });
}

export function finalizeMutation<K extends WriteToolName>(
  context: JiraContext,
  tool: K,
  data: MutationData,
): ToolOutput<K> {
  const provenance = { jiraUrl: context.baseUrl.toString(), observedAt: data.finishedAt };
  const result = {
    data: {
      ...data,
      before: data.before,
      after: data.after,
    },
    provenance,
    omissions: [],
  };
  if (byteLength(result) > MAX_TOOL_BYTES) {
    throw mutationReceiptTooLarge(data);
  }
  const parsed = Schema.decodeUnknownResult(outputSchemas[tool])(result);
  if (!Result.isSuccess(parsed)) throw unexpected("mutation result did not match its output schema");
  return parsed.success as ToolOutput<K>;
}

function isBlank(value: unknown): boolean {
  return value === null || value === "" || (Array.isArray(value) && value.length === 0);
}

function allowedIdentities(value: unknown): string[] {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const object = value as Record<string, unknown>;
    const identities: string[] = [];
    for (const key of ["id", "key", "value", "name"]) {
      const candidate = object[key];
      if (typeof candidate === "string" || typeof candidate === "number") identities.push(String(candidate));
    }
    return identities;
  }
  return typeof value === "string" || typeof value === "number" ? [String(value)] : [];
}

function matchesAllowedValue(value: unknown, allowed: unknown): boolean {
  const expectedIdentities = allowedIdentities(value);
  const allowedIdentityValues = allowedIdentities(allowed);
  if (expectedIdentities.some((identity) => allowedIdentityValues.includes(identity))) return true;
  return JSON.stringify(value) === JSON.stringify(allowed);
}

function validateAllowedValue(
  fieldId: string,
  value: unknown,
  allowedValues: unknown[] | undefined,
  optionalField: boolean,
  errors: Record<string, string>,
): void {
  if (value === null && optionalField) return;
  if (allowedValues === undefined || allowedValues.length === 0) return;
  const values = Array.isArray(value) ? value : [value];
  if (values.some((item) => !allowedValues.some((allowed) => matchesAllowedValue(item, allowed)))) {
    errors[fieldId] = "Value is not one of the currently allowed options.";
  }
}

type FieldMetadata = {
  id: string;
  required: boolean | "unknown";
  operations: string[] | "unknown";
  allowedValues: unknown[] | "unknown";
};

function metadataField(value: unknown): FieldMetadata {
  const field = record(value, "field metadata");
  const id = Schema.decodeUnknownResult(fieldIdSchema)(field.fieldId ?? field.id);
  if (!Result.isSuccess(id)) throw unexpected("field metadata id was invalid");
  const required = field.required === true || field.required === false ? field.required : "unknown";
  const operations = Array.isArray(field.operations)
    ? field.operations.filter((item): item is string => typeof item === "string")
    : "unknown";
  const allowedValues = Array.isArray(field.allowedValues) ? field.allowedValues : "unknown";
  return { id: id.success, required, operations, allowedValues };
}

function metadataPage(
  responseValue: unknown,
  expectedStartAt: number,
  expectedTotal?: number,
): {
  values: unknown[];
  total: number;
  isLast?: boolean;
} {
  const response = record(responseValue, "metadata page");
  const startAt = response.startAt;
  const total = response.total;
  const values = response.values;
  if (
    !Number.isInteger(startAt) ||
    startAt !== expectedStartAt ||
    !Number.isInteger(total) ||
    (total as number) < 0 ||
    !Array.isArray(values)
  ) {
    throw unexpected("metadata paging evidence was incomplete");
  }
  const actualTotal = total as number;
  if (expectedTotal !== undefined && actualTotal !== expectedTotal) {
    throw unexpected("metadata total changed during pagination");
  }
  if (
    actualTotal > MAX_METADATA_ITEMS ||
    values.length > METADATA_PAGE_SIZE ||
    (expectedStartAt < actualTotal && values.length === 0) ||
    expectedStartAt + values.length > actualTotal
  ) {
    throw unexpected("metadata paging did not make bounded progress");
  }
  const isLast = typeof response.isLast === "boolean" ? response.isLast : undefined;
  if (isLast !== undefined && isLast !== expectedStartAt + values.length >= actualTotal) {
    throw unexpected("metadata isLast did not match total progress");
  }
  return { values, total: actualTotal, ...(isLast === undefined ? {} : { isLast }) };
}

const completeMetadata = Effect.fnUntraced(function* (
  basePath: string,
  options: CallOptions,
): Effect.fn.Return<unknown[], JiraRequestError, Jira> {
  const context = yield* Jira;
  const all: unknown[] = [];
  let offset = 0;
  let total: number | undefined;
  for (let pageNumber = 0; pageNumber < MAX_METADATA_PAGES; pageNumber += 1) {
    const params = new URLSearchParams({
      startAt: String(offset),
      maxResults: String(METADATA_PAGE_SIZE),
    });
    const page = metadataPage(yield* context.getJson(`${basePath}?${params}`, options.signal), offset, total);
    total ??= page.total;
    all.push(...page.values);
    offset += page.values.length;
    if (offset === total) return all;
    if (page.values.length === 0 || page.isLast === true) {
      throw unexpected("metadata pages ended before the reported total");
    }
  }
  throw unexpected("metadata exceeded the bounded page limit");
}, jiraFailures);

const createFieldsMetadata = Effect.fnUntraced(function* (
  projectKey: ProjectKey,
  issueTypeId: string,
  options: CallOptions,
): Effect.fn.Return<FieldMetadata[], JiraRequestError, Jira> {
  const types = yield* completeMetadata(`issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes`, options);
  const typeExists = types.some((value) => {
    const type = record(value, "creatable issue type");
    return isIssueTypeId(typeof type.id === "number" ? String(type.id) : type.id) && String(type.id) === issueTypeId;
  });
  if (!typeExists) throw localFieldFailure("The issue type is not currently creatable in this project.");

  const values = yield* completeMetadata(
    `issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes/${encodeURIComponent(issueTypeId)}`,
    options,
  );
  return values.map(metadataField);
}, jiraFailures);

function validateFields(
  values: Record<string, unknown>,
  metadata: FieldMetadata[],
  reserved: Set<string>,
  mode: "create" | "update" | "transition",
  existingFields: Record<string, unknown> = {},
  suppliedComment = false,
): void {
  const byId = new Map(metadata.map((field) => [field.id, field]));
  const errors: Record<string, string> = {};
  for (const fieldId of Object.keys(values)) {
    if (reserved.has(fieldId)) errors[fieldId] = "This field is not writable through this tool.";
    const field = byId.get(fieldId);
    if (field === undefined) {
      errors[fieldId] = "Field is not currently available for this issue operation.";
      continue;
    }
    if (mode !== "create" && (field.operations === "unknown" || !field.operations.includes("set"))) {
      errors[fieldId] =
        mode === "transition"
          ? "Field is not currently settable through this transition."
          : "Field is not currently settable.";
    }
    if (mode === "create" && Array.isArray(field.operations) && !field.operations.includes("set")) {
      errors[fieldId] = "Field is not currently settable during issue creation.";
    }
    if (values[fieldId] === null && field.required !== false) {
      errors[fieldId] =
        field.required === true
          ? "A required field cannot be cleared."
          : "Field requirement is unknown; null clearing is not allowed.";
      continue;
    }
    if (field.required === true && isBlank(values[fieldId])) {
      errors[fieldId] = "A required field cannot be cleared.";
      continue;
    }
    if (fieldId !== "assignee") {
      validateAllowedValue(
        fieldId,
        values[fieldId],
        field.allowedValues === "unknown" ? undefined : field.allowedValues,
        field.required === false,
        errors,
      );
    }
  }
  if (mode === "create") {
    for (const field of metadata) {
      if (field.id === "project" || field.id === "issuetype") continue;
      if (field.required === true && !Object.hasOwn(values, field.id)) {
        errors[field.id] = RESERVED_CREATE_FIELDS.has(field.id)
          ? "This required field cannot be supplied through this tool."
          : "A required field must be supplied.";
      }
    }
  } else if (mode === "transition") {
    for (const field of metadata) {
      if (field.required !== true || Object.hasOwn(values, field.id)) continue;
      if (field.id === "comment") {
        if (!suppliedComment) errors.comment = "A new comment is required for this transition.";
        continue;
      }
      const current = existingFields[field.id];
      const currentIsBlank =
        current === null ||
        current === undefined ||
        current === "" ||
        (Array.isArray(current) && current.length === 0) ||
        (typeof current === "object" &&
          current !== null &&
          !Array.isArray(current) &&
          Object.keys(current).length === 0);
      if (!Object.hasOwn(existingFields, field.id) || currentIsBlank) {
        errors[field.id] = "A required transition field must be supplied or already have a value on the issue.";
      }
    }
  }
  if (Object.keys(errors).length > 0) {
    throw localFieldFailure("The requested fields do not match current Jira metadata.", errors);
  }
}

export function validateTransitionFields(
  values: Record<string, unknown>,
  rawFields: unknown,
  existingFields: Record<string, unknown>,
  suppliedComment = false,
): void {
  if (Object.hasOwn(values, "assignee")) {
    throw localFieldFailure("Assignment is separate from transitions; use assign_issue.", {
      assignee: "Remove assignee from transition fields and use assign_issue.",
    });
  }
  const fields = record(rawFields, "transition fields");
  const metadata = Object.entries(fields).map(([id, value]) =>
    metadataField({ ...record(value, "transition field"), fieldId: id }),
  );
  validateFields(values, metadata, RESERVED_TRANSITION_FIELDS, "transition", existingFields, suppliedComment);
}

function mutationUnknown(error: unknown): boolean {
  return error instanceof JiraError && error.failure.kind === "unknown_outcome";
}

function issueIdentity(value: unknown): { key?: IssueKey; id?: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const receipt = value as Record<string, unknown>;
  const key = Schema.decodeUnknownResult(issueKeySchema)(receipt.key);
  const id = Schema.decodeUnknownResult(issueIdSchema)(
    typeof receipt.id === "number" ? String(receipt.id) : receipt.id,
  );
  return {
    ...(Result.isSuccess(key) ? { key: key.success } : {}),
    ...(Result.isSuccess(id) ? { id: id.success } : {}),
  };
}

function requestedValueMatches(expected: unknown, observed: unknown): boolean {
  const sameIdentifier = (left: unknown, right: unknown): boolean =>
    (typeof left === "string" || typeof left === "number") &&
    (typeof right === "string" || typeof right === "number") &&
    String(left) === String(right);
  if (expected === observed) return true;
  if (typeof expected === "number" && typeof observed === "number") return expected === observed;
  if (Array.isArray(expected)) {
    return (
      Array.isArray(observed) &&
      expected.length === observed.length &&
      expected.every((value, index) => requestedValueMatches(value, observed[index]))
    );
  }
  if (typeof expected === "object" && expected !== null && !Array.isArray(expected)) {
    const expectedRecord = expected as Record<string, unknown>;
    if (Object.keys(expectedRecord).length === 1 && Object.hasOwn(expectedRecord, "id")) {
      const observedId =
        typeof observed === "object" && observed !== null && !Array.isArray(observed)
          ? (observed as Record<string, unknown>).id
          : observed;
      return sameIdentifier(expectedRecord.id, observedId);
    }
    if (typeof observed !== "object" || observed === null || Array.isArray(observed)) return false;
    const observedRecord = observed as Record<string, unknown>;
    const keys = Object.keys(expectedRecord);
    return keys.every(
      (key) => Object.hasOwn(observedRecord, key) && requestedValueMatches(expectedRecord[key], observedRecord[key]),
    );
  }
  if (
    (typeof expected === "string" || typeof expected === "number") &&
    typeof observed === "object" &&
    observed !== null &&
    !Array.isArray(observed)
  ) {
    return sameIdentifier(expected, (observed as Record<string, unknown>).id);
  }
  return false;
}

export function fieldsMatch(requested: Record<string, unknown>, observed: Record<string, unknown>): boolean {
  return Object.entries(requested).every(
    ([fieldId, value]) => Object.hasOwn(observed, fieldId) && requestedValueMatches(value, observed[fieldId]),
  );
}

const unknownMutation = Effect.fnUntraced(function* (
  data: Omit<MutationData, "outcome" | "finishedAt" | "message" | "reconciliation"> & {
    message: string;
    reconciliation?: NonNullable<MutationData["reconciliation"]>;
  },
): Effect.fn.Return<MutationData> {
  return {
    ...data,
    outcome: "unknown",
    finishedAt: yield* currentTimestamp,
    message: data.message,
    ...(data.reconciliation === undefined ? {} : { reconciliation: data.reconciliation }),
  };
});

export const createIssue = Effect.fnUntraced(function* (
  input: ToolInput<"jira_create_issue">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_create_issue">, JiraRequestError, Jira> {
  const context = yield* Jira;
  requireWrites(context);
  const startedAt = yield* currentTimestamp;
  const metadata = yield* createFieldsMetadata(input.projectKey, input.issueTypeId, options);
  validateFields(input.fields, metadata, RESERVED_CREATE_FIELDS, "create");
  let resolvedAssignee: string | null | undefined;
  if (Object.hasOwn(input.fields, "assignee")) {
    const requestedAssignee = input.fields["assignee" as FieldId];
    if (requestedAssignee === null) {
      resolvedAssignee = null;
    } else if (
      Predicate.isObject(requestedAssignee) &&
      Object.keys(requestedAssignee).length === 1 &&
      typeof requestedAssignee.name === "string"
    ) {
      resolvedAssignee = yield* resolveUser(requestedAssignee.name, options);
      yield* assertAssignableToProject(input.projectKey, resolvedAssignee, options);
    } else {
      throw localFieldFailure("Assignee must be null or an object containing a native Jira username.", {
        assignee: "Supply { name } or null.",
      });
    }
  }
  const createFields = {
    ...input.fields,
    ...(resolvedAssignee === undefined
      ? {}
      : {
          assignee: resolvedAssignee === null ? null : { name: resolvedAssignee },
        }),
  };
  const body = {
    fields: {
      project: { key: input.projectKey },
      issuetype: { id: input.issueTypeId },
      ...createFields,
    },
  };

  const write = yield* Effect.result(context.sendJson("POST", "issue", body, options.signal));
  if (Result.isFailure(write)) {
    if (!mutationUnknown(write.failure)) return yield* Effect.fail(write.failure);
    const data = yield* unknownMutation({
      operation: "create_issue",
      jiraUrl: context.baseUrl.toString(),
      changedFields: Object.keys(input.fields) as FieldId[],
      before: null,
      after: null,
      startedAt,
      message: "Issue creation may have succeeded. Reconcile the project before retrying.",
      reconciliation: { action: "read_issue", projectKey: input.projectKey },
    });
    return finalizeMutation(context, "jira_create_issue", data);
  }

  const identity = issueIdentity(write.success);
  let after: IssueSnapshot | null = null;
  if (identity.key !== undefined || identity.id !== undefined) {
    after = yield* Effect.catchCause(
      readIssueSnapshot(identity.key ?? identity.id!, Object.keys(input.fields), options),
      () => Effect.succeed(null),
    );
  }
  const savedKey = identity.key ?? after?.key;
  const savedId = identity.id ?? after?.id;
  const confirmed =
    savedKey !== undefined &&
    savedId !== undefined &&
    after !== null &&
    (identity.key === undefined || identity.key === after.key) &&
    (identity.id === undefined || identity.id === after.id) &&
    fieldsMatch(input.fields, after.fields);
  const data: MutationData = confirmed
    ? {
        operation: "create_issue",
        outcome: "confirmed",
        jiraUrl: context.baseUrl.toString(),
        issueKey: savedKey,
        issueId: savedId,
        browseUrl: issueBrowseUrl(context, savedKey),
        changedFields: Object.keys(input.fields) as FieldId[],
        before: null,
        after: snapshotForMutation(after),
        startedAt,
        finishedAt: yield* currentTimestamp,
      }
    : yield* unknownMutation({
        operation: "create_issue",
        jiraUrl: context.baseUrl.toString(),
        ...(savedKey === undefined ? {} : { issueKey: savedKey }),
        ...(savedId === undefined ? {} : { issueId: savedId }),
        ...(savedKey === undefined ? {} : { browseUrl: issueBrowseUrl(context, savedKey) }),
        changedFields: Object.keys(input.fields) as FieldId[],
        before: null,
        after: snapshotForMutation(after),
        startedAt,
        message:
          "Jira accepted the create request, but the saved issue could not be fully confirmed. Reconcile before retrying.",
        reconciliation: {
          action: "read_issue",
          ...(savedKey === undefined ? {} : { issueKey: savedKey }),
          ...(savedId === undefined ? {} : { issueId: savedId }),
          ...(savedKey === undefined && savedId === undefined ? { projectKey: input.projectKey } : {}),
        },
      });
  return finalizeMutation(context, "jira_create_issue", data);
}, jiraFailures);

export const updateIssue = Effect.fnUntraced(function* (
  input: ToolInput<"jira_update_issue">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_update_issue">, JiraRequestError, Jira> {
  const context = yield* Jira;
  requireWrites(context);
  const startedAt = yield* currentTimestamp;
  const editmeta = record(
    yield* context.getJson(`issue/${encodeURIComponent(input.issueKey)}/editmeta`, options.signal),
    "edit metadata",
  );
  const fieldsObject = record(editmeta.fields, "editable fields");
  const metadata = Object.entries(fieldsObject).map(([id, value]) =>
    metadataField({ ...record(value, "editable field"), fieldId: id }),
  );
  validateFields(input.fields, metadata, RESERVED_UPDATE_FIELDS, "update");

  const before = yield* readIssueSnapshot(input.issueKey, Object.keys(input.fields), options);
  assertExpectedUpdated(before, input.expectedUpdated);
  const issueId = before.id;
  const write = yield* Effect.result(
    context.sendJson("PUT", `issue/${encodeURIComponent(input.issueKey)}`, { fields: input.fields }, options.signal),
  );
  if (Result.isFailure(write)) {
    if (!mutationUnknown(write.failure)) return yield* Effect.fail(write.failure);
    const after = yield* readAfterMutation(input.issueKey, Object.keys(input.fields), options);
    const data = yield* unknownMutation({
      operation: "update_issue",
      jiraUrl: context.baseUrl.toString(),
      issueKey: input.issueKey,
      ...(issueId === undefined ? {} : { issueId }),
      browseUrl: issueBrowseUrl(context, input.issueKey),
      changedFields: Object.keys(input.fields) as FieldId[],
      before: snapshotForMutation(before),
      after: snapshotForMutation(after),
      startedAt,
      concurrency: "preflight_only",
      message: "The update outcome is unknown. Reconcile the current issue before retrying.",
      reconciliation: { action: "read_issue", issueKey: input.issueKey },
    });
    return finalizeMutation(context, "jira_update_issue", data);
  }

  const after = yield* readAfterMutation(input.issueKey, Object.keys(input.fields), options);
  const matches =
    after !== null &&
    after.key === input.issueKey &&
    (issueId === undefined || after.id === issueId) &&
    fieldsMatch(input.fields, after.fields);
  const data: MutationData = {
    operation: "update_issue",
    outcome: matches ? "confirmed" : "unknown",
    jiraUrl: context.baseUrl.toString(),
    issueKey: input.issueKey,
    ...(issueId === undefined ? {} : { issueId }),
    browseUrl: issueBrowseUrl(context, input.issueKey),
    changedFields: Object.keys(input.fields) as FieldId[],
    before: snapshotForMutation(before),
    after: snapshotForMutation(after),
    startedAt,
    finishedAt: yield* currentTimestamp,
    concurrency: "preflight_only",
    ...(matches
      ? {}
      : {
          message: "Jira accepted the update, but requested values could not be confirmed. Reconcile before retrying.",
          reconciliation: { action: "read_issue" as const, issueKey: input.issueKey },
        }),
  };
  return finalizeMutation(context, "jira_update_issue", data);
}, jiraFailures);

const readAfterMutation = Effect.fnUntraced(function* (
  issueKey: IssueKey,
  fields: readonly string[],
  options: CallOptions,
): Effect.fn.Return<IssueSnapshot | null, JiraRequestError, Jira> {
  return yield* Effect.catchCause(readIssueSnapshot(issueKey, fields, options), () => Effect.succeed(null));
}, jiraFailures);

export const resolveUser = Effect.fnUntraced(function* (
  name: string,
  options: CallOptions,
): Effect.fn.Return<string, JiraRequestError, Jira> {
  const context = yield* Jira;
  const parsedName = Schema.decodeUnknownResult(userNameSchema)(name);
  if (!Result.isSuccess(parsedName)) throw localFieldFailure("The Jira username is not a valid user identity.");
  const userParams = new URLSearchParams({ username: parsedName.success });
  const response = yield* Effect.mapError(context.getJson(`user?${userParams}`, options.signal), (error) =>
    error instanceof JiraError && error.failure.kind === "not_found_or_hidden"
      ? localFieldFailure("The requested Jira user identity did not resolve to an active user.")
      : error,
  );
  const user = record(response, "assignee identity");
  if (user.name !== parsedName.success || user.active !== true) {
    throw localFieldFailure("The requested Jira user identity is not active or did not resolve exactly.");
  }
  return parsedName.success;
}, jiraFailures);

function containsExactActiveUser(response: unknown, name: string): boolean {
  if (!Array.isArray(response)) throw unexpected("assignable user search was not an array");
  return response.some((value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const candidate = value as Record<string, unknown>;
    return candidate.name === name && candidate.active === true;
  });
}

const assertAssignableToIssue = Effect.fnUntraced(function* (
  issueKey: IssueKey,
  name: string,
  options: CallOptions,
): Effect.fn.Return<void, JiraRequestError, Jira> {
  const context = yield* Jira;
  const assignableParams = new URLSearchParams({
    issueKey,
    username: name,
    maxResults: "100",
  });
  const response = yield* context.getJson(`user/assignable/search?${assignableParams}`, options.signal);
  if (!containsExactActiveUser(response, name)) {
    throw localFieldFailure("The requested Jira user is not assignable to this issue.", {
      assignee: "The exact active user was not returned by the issue-scoped assignability search.",
    });
  }
}, jiraFailures);

const assertAssignableToProject = Effect.fnUntraced(function* (
  projectKey: ProjectKey,
  name: string,
  options: CallOptions,
): Effect.fn.Return<void, JiraRequestError, Jira> {
  const context = yield* Jira;
  const assignableParams = new URLSearchParams({
    project: projectKey,
    username: name,
    maxResults: "100",
  });
  const response = yield* context.getJson(`user/assignable/search?${assignableParams}`, options.signal);
  if (!containsExactActiveUser(response, name)) {
    throw localFieldFailure("The requested Jira user is not assignable to this project.", {
      assignee: "The exact active user was not returned by the project-scoped assignability search.",
    });
  }
}, jiraFailures);

export const assignIssue = Effect.fnUntraced(function* (
  input: ToolInput<"jira_assign_issue">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_assign_issue">, JiraRequestError, Jira> {
  const context = yield* Jira;
  requireWrites(context);
  const startedAt = yield* currentTimestamp;
  const assignee = input.assignee === null ? null : yield* resolveUser(input.assignee.name, options);
  if (assignee !== null) yield* assertAssignableToIssue(input.issueKey, assignee, options);
  const before = yield* readIssueSnapshot(input.issueKey, ["assignee"], options);
  assertExpectedUpdated(before, input.expectedUpdated);
  const issueId = before.id;
  const write = yield* Effect.result(
    context.sendJson(
      "PUT",
      `issue/${encodeURIComponent(input.issueKey)}/assignee`,
      assignee === null ? { name: null } : { name: assignee },
      options.signal,
    ),
  );
  if (Result.isFailure(write)) {
    if (!mutationUnknown(write.failure)) return yield* Effect.fail(write.failure);
    const after = yield* readAfterMutation(input.issueKey, ["assignee"], options);
    return finalizeMutation(
      context,
      "jira_assign_issue",
      yield* unknownMutation({
        operation: "assign_issue",
        jiraUrl: context.baseUrl.toString(),
        issueKey: input.issueKey,
        ...(issueId === undefined ? {} : { issueId }),
        browseUrl: issueBrowseUrl(context, input.issueKey),
        changedFields: [Schema.decodeUnknownSync(fieldIdSchema)("assignee")],
        before: snapshotForMutation(before),
        after: snapshotForMutation(after),
        startedAt,
        concurrency: "preflight_only",
        message: "The assignment outcome is unknown. Reconcile the current assignee before retrying.",
        reconciliation: { action: "read_issue", issueKey: input.issueKey },
      }),
    );
  }

  const after = yield* readAfterMutation(input.issueKey, ["assignee"], options);
  const matches =
    after !== null &&
    requestedValueMatches(assignee === null ? null : { name: assignee }, after.fields.assignee) &&
    after.key === input.issueKey &&
    (issueId === undefined || after.id === issueId);
  const data: MutationData = {
    operation: "assign_issue",
    outcome: matches ? "confirmed" : "unknown",
    jiraUrl: context.baseUrl.toString(),
    issueKey: input.issueKey,
    ...(issueId === undefined ? {} : { issueId }),
    browseUrl: issueBrowseUrl(context, input.issueKey),
    changedFields: [Schema.decodeUnknownSync(fieldIdSchema)("assignee")],
    before: snapshotForMutation(before),
    after: snapshotForMutation(after),
    startedAt,
    finishedAt: yield* currentTimestamp,
    concurrency: "preflight_only",
    ...(matches
      ? {}
      : {
          message:
            "Jira accepted the assignment, but the saved assignee could not be confirmed. Reconcile before retrying.",
          reconciliation: { action: "read_issue" as const, issueKey: input.issueKey },
        }),
  };
  return finalizeMutation(context, "jira_assign_issue", data);
}, jiraFailures);
