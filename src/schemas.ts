import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const url = Schema.String.check(Schema.makeFilter((value) => URL.canParse(value) || "Invalid URL"));
const nonnegativeInt = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
);
const positiveInt = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER));

function defaulted<S extends Schema.Top>(schema: S, value: S["Encoded"]) {
  return Schema.annotateEncoded<Schema.withDecodingDefaultKey<S>>({ default: value })(
    Schema.withDecodingDefaultKey(Effect.succeed(value))(schema),
  );
}

const array = <S extends Schema.Top>(item: S) => Schema.mutable(Schema.Array(item));

export const toolInputParseOptions = { onExcessProperty: "error" } as const;

export const issueKeySchema = Schema.String.check(Schema.isMaxLength(255))
  .check(Schema.isPattern(/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/u))
  .pipe(Schema.brand("IssueKey"));
export const projectKeySchema = Schema.String.check(Schema.isMaxLength(255))
  .check(Schema.isPattern(/^[A-Z][A-Z0-9_]*$/u))
  .pipe(Schema.brand("ProjectKey"));
const fieldIdPattern = /^[A-Za-z][A-Za-z0-9_]*$/u;
export const fieldIdSchema = Schema.String.check(Schema.isMaxLength(100), Schema.isPattern(fieldIdPattern)).pipe(
  Schema.brand("FieldId"),
);
export const issueIdSchema = Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/u)).pipe(Schema.brand("IssueId"));
export const projectIdSchema = Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/u)).pipe(Schema.brand("ProjectId"));
export const commentIdSchema = Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/u)).pipe(Schema.brand("CommentId"));
export const transitionIdSchema = Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/u)).pipe(
  Schema.brand("TransitionId"),
);
export const issueTypeIdSchema = Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/u)).pipe(
  Schema.brand("IssueTypeId"),
);
export const boardIdSchema = positiveInt.pipe(Schema.brand("BoardId"));
export const attachmentIdSchema = Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/u)).pipe(
  Schema.brand("AttachmentId"),
);
export const updatedSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)).pipe(
  Schema.brand("Updated"),
);
export const userNameSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)).pipe(
  Schema.brand("UserName"),
);

const page = {
  startAt: defaulted(nonnegativeInt, 0),
  maxResults: defaulted(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(100)), 20),
};
const fields = Schema.optionalKey(array(fieldIdSchema).check(Schema.isMinLength(1), Schema.isMaxLength(50)));
const defaultCollections = ["issueTypes", "components", "versions"] as const;
export type Json = Schema.Json;
function jsonRecord<K extends Schema.Record.Key & Schema.Codec<string>>(key: K, value: Schema.Codec<Json>) {
  const record = Schema.Record(key, value);
  return record.pipe(
    Schema.middlewareDecoding<typeof record, never>((decoded) =>
      Effect.map(
        decoded,
        Option.map((object) => {
          // Preserve the wire decoder's treatment of this key in JSON records.
          if (!Object.hasOwn(object, "__proto__")) return object;
          const copy = { ...object };
          Reflect.deleteProperty(copy, "__proto__");
          return copy;
        }),
      ),
    ),
  );
}

const jsonSchema: Schema.Codec<Json> = Schema.suspend(() =>
  Schema.Union([
    Schema.Null,
    Schema.Boolean,
    Schema.Finite,
    Schema.String,
    Schema.Array(jsonSchema),
    jsonRecord(Schema.String, jsonSchema),
  ]),
).annotate({ identifier: "__schema0" });

const mutationFieldId = Schema.String.check(
  Schema.isMaxLength(100),
  Schema.makeFilter((key) => key === "__proto__" || fieldIdPattern.test(key), {
    toJsonSchema: () => ({ pattern: fieldIdPattern.source }),
  }),
).pipe(Schema.brand("FieldId"));

export const mutationFieldsSchema = jsonRecord(mutationFieldId, jsonSchema).check(
  Schema.makeFilter((value) => {
    const fields = Object.values(value);
    if (fields.length > 50) return "At most 50 fields may be written";
    const issues: string[] = [];
    if (Buffer.byteLength(JSON.stringify(value), "utf8") > 48 * 1024) {
      issues.push("The fields object must not exceed 48 KiB");
    }
    let nodes = 0;
    let tooDeep = false;
    const visit = (item: Json, depth: number): void => {
      nodes += 1;
      if (nodes > 3000) return;
      if (depth > 8) {
        tooDeep = true;
        return;
      }
      if (item !== null && typeof item === "object") {
        for (const child of Object.values(item)) visit(child, depth + 1);
      }
    };
    for (const field of fields) visit(field, 1);
    if (nodes > 3000) issues.push("The fields object contains too many values");
    else if (tooDeep) issues.push("The fields object must not be nested more than 8 levels");
    return issues;
  }),
);

function reservedFieldIssues(value: object, reserved: readonly string[]): Schema.FilterIssue[] {
  return reserved
    .filter((key) => Object.hasOwn(value, key))
    .map((key) => ({
      path: [key],
      issue: `${key} is not writable through this tool`,
    }));
}

const assigneeSchema = Schema.NullOr(Schema.Struct({ name: userNameSchema }));
const parseAssignee = Schema.decodeUnknownOption(assigneeSchema, toolInputParseOptions);

const createMutationFields = mutationFieldsSchema.check(
  Schema.makeFilter((value) => {
    const issues = reservedFieldIssues(value, ["project", "issuetype", "status", "comment"]);
    if (Object.hasOwn(value, "assignee") && Option.isNone(parseAssignee((value as Record<string, Json>).assignee))) {
      issues.push({
        path: ["assignee"],
        issue: "Assignee must be null or an object containing only the native Jira username in name",
      });
    }
    return issues;
  }),
);

const updateMutationFields = mutationFieldsSchema.check(
  Schema.makeFilter((value) => {
    if (Object.keys(value).length === 0) return "At least one field is required";
    return reservedFieldIssues(value, ["project", "issuetype", "status", "assignee", "comment"]);
  }),
);

const mentionNameSchema = userNameSchema.check(
  Schema.makeFilter(
    (value) =>
      // oxlint-disable-next-line eslint/no-control-regex -- Reject literal control characters in wiki mentions.
      (!/[[\]\r\n\x00-\x1f\x7f]/u.test(value) && !value.includes("\\")) ||
      "Mention usernames cannot contain wiki syntax delimiters or control characters",
  ),
);
const commentInputSchema = Schema.Struct({
  body: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8192)),
  mentions: Schema.optionalKey(array(Schema.Struct({ name: mentionNameSchema })).check(Schema.isMaxLength(20))),
});
const transitionFields = mutationFieldsSchema.check(
  Schema.makeFilter((value) => {
    const issues = reservedFieldIssues(value, ["project", "issuetype", "status", "comment"]);
    if (Object.hasOwn(value, "assignee")) {
      issues.push({ path: ["assignee"], issue: "Transition fields cannot set assignee. Use assign_issue." });
    }
    return issues;
  }),
);

export const inputSchemas = {
  jira_get_access: Schema.Struct({
    projectKey: Schema.optionalKey(projectKeySchema),
    issueKey: Schema.optionalKey(issueKeySchema),
  }).check(
    Schema.makeFilter(
      (value) =>
        value.projectKey === undefined || value.issueKey === undefined || "Choose projectKey or issueKey, not both",
    ),
  ),
  jira_list_projects: Schema.Struct({ projectKey: Schema.optionalKey(projectKeySchema), ...page }),
  jira_get_project: Schema.Struct({
    projectKey: projectKeySchema,
    ...page,
    collections: defaulted(
      array(Schema.Literals(defaultCollections)).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
      [...defaultCollections],
    ),
  }),
  jira_list_fields: Schema.Struct({
    filter: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    customOnly: defaulted(Schema.Boolean, false),
    ...page,
  }),
  jira_search_issues: Schema.Struct({
    jql: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8000)),
    fields,
    ...page,
  }),
  jira_get_issue: Schema.Struct({
    issueKey: issueKeySchema,
    fields,
    includeChangelog: defaulted(Schema.Boolean, false),
  }),
  jira_list_comments: Schema.Struct({ issueKey: issueKeySchema, ...page }),
  jira_list_remote_links: Schema.Struct({ issueKey: issueKeySchema, ...page }),
  jira_list_transitions: Schema.Struct({ issueKey: issueKeySchema, ...page }),
  jira_read_issue_field: Schema.Struct({
    issueKey: issueKeySchema,
    fieldId: fieldIdSchema,
    offset: defaulted(nonnegativeInt, 0),
    length: defaulted(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(8000)), 4000),
    expectedUpdated: Schema.optionalKey(updatedSchema),
  }).check(
    Schema.makeFilter(
      (value) =>
        value.offset === 0 ||
        value.expectedUpdated !== undefined ||
        "expectedUpdated is required after the first text window",
    ),
  ),
  jira_read_comment: Schema.Struct({
    issueKey: issueKeySchema,
    commentId: commentIdSchema,
    offset: defaulted(nonnegativeInt, 0),
    length: defaulted(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(8000)), 4000),
    expectedUpdated: Schema.optionalKey(updatedSchema),
  }).check(
    Schema.makeFilter(
      (value) =>
        value.offset === 0 ||
        value.expectedUpdated !== undefined ||
        "expectedUpdated is required after the first text window",
    ),
  ),
  jira_list_boards: Schema.Struct({
    name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    type: Schema.optionalKey(Schema.Literals(["scrum", "kanban"])),
    ...page,
  }),
  jira_get_board: Schema.Struct({ boardId: boardIdSchema }),
  jira_list_board_issues: Schema.Struct({ boardId: boardIdSchema, fields, ...page }),
  jira_list_sprints: Schema.Struct({
    boardId: boardIdSchema,
    state: Schema.optionalKey(
      array(Schema.Literals(["active", "future", "closed"])).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
    ),
    ...page,
  }),
  jira_get_create_metadata: Schema.Struct({
    projectKey: projectKeySchema,
    issueTypeId: Schema.optionalKey(issueTypeIdSchema),
    ...page,
  }),
  jira_get_edit_metadata: Schema.Struct({ issueKey: issueKeySchema, ...page }),
  jira_find_assignable_users: Schema.Struct({
    projectKey: projectKeySchema,
    issueKey: Schema.optionalKey(issueKeySchema),
    query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    ...page,
  }),
  jira_list_worklogs: Schema.Struct({ issueKey: issueKeySchema, ...page }),
  jira_list_favourite_filters: Schema.Struct({ ...page }),
  jira_list_dashboards: Schema.Struct({ ...page }),
  jira_list_attachments: Schema.Struct({ issueKey: issueKeySchema, ...page }),
  // Implemented for direct callers and synthetic safety coverage; not registered until the byte-content gate passes.
  jira_read_attachment: Schema.Struct({ issueKey: issueKeySchema, attachmentId: attachmentIdSchema }),
  jira_create_issue: Schema.Struct({
    projectKey: projectKeySchema,
    issueTypeId: issueTypeIdSchema,
    fields: createMutationFields,
  }),
  jira_update_issue: Schema.Struct({
    issueKey: issueKeySchema,
    expectedUpdated: updatedSchema,
    fields: updateMutationFields,
  }),
  jira_assign_issue: Schema.Struct({
    issueKey: issueKeySchema,
    expectedUpdated: updatedSchema,
    assignee: assigneeSchema,
  }),
  jira_add_comment: Schema.Struct({
    issueKey: issueKeySchema,
    ...commentInputSchema.fields,
  }),
  jira_transition_issue: Schema.Struct({
    issueKey: issueKeySchema,
    expectedUpdated: updatedSchema,
    transitionId: transitionIdSchema,
    fields: defaulted(transitionFields, {}),
    comment: Schema.optionalKey(commentInputSchema),
  }),
} as const;

export type ToolName = keyof typeof inputSchemas;
export type ToolInput<K extends ToolName> = (typeof inputSchemas)[K]["Type"];

const provenanceSchema = Schema.Struct({ jiraUrl: url, observedAt: Schema.String.check(Schema.isMinLength(1)) });
const pageEvidenceSchema = Schema.Union([
  Schema.Struct({ source: Schema.Literal("total"), total: nonnegativeInt }),
  Schema.Struct({
    source: Schema.Literal("isLast"),
    isLast: Schema.Boolean,
    total: Schema.optional(nonnegativeInt),
  }),
  Schema.Struct({ source: Schema.Literal("catalog"), total: nonnegativeInt }),
  Schema.Struct({ source: Schema.Literal("unknown") }),
]);
const pageSchema = <S extends Schema.Top>(item: S) => {
  const fields = {
    items: array(item),
    startAt: nonnegativeInt,
    returnedCount: nonnegativeInt,
    upstream: pageEvidenceSchema,
  };
  return Schema.Union([
    Schema.Struct({ ...fields, hasMore: Schema.Literal(true), nextStartAt: nonnegativeInt }),
    Schema.Struct({ ...fields, hasMore: Schema.Literal(false), nextStartAt: Schema.optional(Schema.Never) }),
    Schema.Struct({ ...fields, hasMore: Schema.Literal("unknown"), nextStartAt: Schema.optional(Schema.Never) }),
  ]);
};
const namedValueSchema = Schema.Struct({ id: Schema.String, name: Schema.String });
const projectSummarySchema = Schema.Struct({
  id: projectIdSchema,
  key: projectKeySchema,
  name: Schema.String,
  type: Schema.String,
});
const fieldDefinitionSchema = Schema.Struct({
  id: fieldIdSchema,
  name: Schema.String,
  custom: Schema.Boolean,
  schema: Schema.NullOr(Schema.Record(Schema.String, jsonSchema)),
});
const issueSummarySchema = Schema.Struct({
  id: issueIdSchema,
  key: issueKeySchema,
  browseUrl: url,
  updated: updatedSchema,
  fields: Schema.Record(fieldIdSchema, Schema.Unknown),
});
const issueLinkSchema = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  direction: Schema.Literals(["inward", "outward"]),
  otherIssue: issueKeySchema,
});
const historyEntrySchema = Schema.Struct({
  id: Schema.String,
  created: Schema.String,
  author: Schema.NullOr(
    Schema.Struct({
      displayName: Schema.String,
      name: Schema.optional(userNameSchema),
      active: Schema.optional(Schema.Boolean),
    }),
  ),
  changes: array(
    Schema.Struct({
      field: Schema.String,
      fieldId: Schema.optional(fieldIdSchema),
      from: Schema.NullOr(Schema.String),
      to: Schema.NullOr(Schema.String),
    }),
  ),
});
const changelogSchema = Schema.Union([
  Schema.Struct({ requested: Schema.Literal(false) }),
  Schema.Struct({
    requested: Schema.Literal(true),
    entries: array(historyEntrySchema),
    returnedCount: nonnegativeInt,
    startAt: Schema.optional(nonnegativeInt),
    total: Schema.optional(nonnegativeInt),
    completeness: Schema.Literals(["complete", "partial", "unknown"]),
    continuation: Schema.Struct({ supported: Schema.Literal(false), reason: Schema.Literal("endpoint_unverified") }),
  }),
]);
const issueSchema = Schema.Struct({
  ...issueSummarySchema.fields,
  names: Schema.Record(fieldIdSchema, Schema.String),
  schemas: Schema.Record(fieldIdSchema, Schema.Record(Schema.String, jsonSchema)),
  links: array(issueLinkSchema),
  changelog: changelogSchema,
});
const userSummarySchema = Schema.Struct({
  displayName: Schema.String,
  name: Schema.optional(userNameSchema),
  active: Schema.optional(Schema.Boolean),
});
const accessSchema = Schema.Struct({
  user: userSummarySchema,
  serverVersion: Schema.String,
  scope: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("global") }),
    Schema.Struct({ kind: Schema.Literal("project"), projectKey: projectKeySchema }),
    Schema.Struct({ kind: Schema.Literal("issue"), issueKey: issueKeySchema }),
  ]),
  permissions: Schema.Record(Schema.String, Schema.Literals(["allowed", "denied", "unknown"])),
});
const accessCapabilitiesSchema = Schema.Struct({
  writesEnabled: Schema.Boolean,
  writeTools: array(Schema.String),
  api: Schema.Literal("self-managed-rest-v2"),
});
const projectSchema = Schema.Struct({
  ...projectSummarySchema.fields,
  description: Schema.NullOr(Schema.String),
  collections: Schema.Struct({
    issueTypes: Schema.optional(pageSchema(namedValueSchema)),
    components: Schema.optional(pageSchema(namedValueSchema)),
    versions: Schema.optional(pageSchema(namedValueSchema)),
  }),
});
const commentSchema = Schema.Struct({
  id: commentIdSchema,
  issueKey: issueKeySchema,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.NullOr(userSummarySchema),
  created: Schema.String,
  updated: updatedSchema,
});
const remoteLinkSchema = Schema.Struct({ id: Schema.String, title: Schema.String, url: url });
const fieldMetadataSchema = Schema.Struct({
  id: fieldIdSchema,
  name: Schema.String,
  required: Schema.Union([Schema.Boolean, Schema.Literal("unknown")]),
  schema: Schema.NullOr(Schema.Record(Schema.String, jsonSchema)),
  operations: Schema.Union([array(Schema.String), Schema.Literal("unknown")]),
  allowedValues: Schema.Union([array(Schema.Unknown), Schema.Literal("unknown")]),
  defaultValue: Schema.optional(Schema.Unknown),
});
const transitionSchema = Schema.Struct({
  id: transitionIdSchema,
  name: Schema.String,
  targetStatus: namedValueSchema,
  fields: array(fieldMetadataSchema),
});
const boardSchema = Schema.Struct({
  id: boardIdSchema,
  name: Schema.String,
  type: Schema.Literals(["scrum", "kanban"]),
});
const boardDetailSchema = Schema.Struct({
  ...boardSchema.fields,
  configuration: Schema.Record(Schema.String, jsonSchema),
});
const sprintSchema = Schema.Struct({
  id: positiveInt,
  name: Schema.String,
  state: Schema.Literals(["active", "future", "closed"]),
  startDate: Schema.optional(Schema.String),
  endDate: Schema.optional(Schema.String),
  completeDate: Schema.optional(Schema.String),
  goal: Schema.optional(Schema.String),
});
const createMetadataSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("issueTypes"),
    projectKey: projectKeySchema,
    page: pageSchema(Schema.Struct({ id: issueTypeIdSchema, name: Schema.String })),
  }),
  Schema.Struct({
    kind: Schema.Literal("fields"),
    projectKey: projectKeySchema,
    issueTypeId: issueTypeIdSchema,
    page: pageSchema(fieldMetadataSchema),
  }),
]);
const assignableUserSchema = Schema.Struct({
  name: Schema.optional(userNameSchema),
  key: Schema.optional(Schema.String),
  displayName: Schema.String,
  active: Schema.Boolean,
}).check(Schema.makeFilter((user) => user.name !== undefined || user.key !== undefined));
const worklogSchema = Schema.Struct({
  id: Schema.String,
  author: Schema.NullOr(userSummarySchema),
  started: Schema.String,
  timeSpentSeconds: nonnegativeInt,
  comment: Schema.NullOr(Schema.String),
});
const filterSchema = Schema.Struct({ id: Schema.String, name: Schema.String, jql: Schema.String, browseUrl: url });
const dashboardSchema = Schema.Struct({ id: Schema.String, name: Schema.String, browseUrl: url });
const attachmentSchema = Schema.Struct({
  id: attachmentIdSchema,
  filename: Schema.String,
  mimeType: Schema.String,
  sizeBytes: nonnegativeInt,
  created: Schema.String,
});
const textWindowFields = {
  text: Schema.String,
  encoding: Schema.Literals(["plain", "json"]),
  offset: nonnegativeInt,
  returnedCount: nonnegativeInt,
  totalCodePoints: nonnegativeInt,
  updated: updatedSchema,
};
const textWindowSchema = Schema.Union([
  Schema.Struct({ ...textWindowFields, complete: Schema.Literal(true), nextOffset: Schema.optional(Schema.Never) }),
  Schema.Struct({ ...textWindowFields, complete: Schema.Literal(false), nextOffset: nonnegativeInt }),
]);
const attachmentContentSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("text"), mimeType: Schema.String, text: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("image"), mimeType: Schema.String, base64: Schema.String }),
]);
const omissionSchema = Schema.Struct({
  path: Schema.String,
  reason: Schema.Literal("result_limit"),
  recovery: Schema.Union([
    Schema.Struct({
      tool: Schema.Literal("jira_read_issue_field"),
      issueKey: issueKeySchema,
      fieldId: fieldIdSchema,
      expectedUpdated: updatedSchema,
    }),
    Schema.Struct({
      tool: Schema.Literal("jira_read_comment"),
      issueKey: issueKeySchema,
      commentId: commentIdSchema,
      expectedUpdated: updatedSchema,
    }),
    Schema.Struct({ action: Schema.Literal("select_fewer_fields") }),
    Schema.Struct({ action: Schema.Literal("unavailable"), explanation: Schema.String }),
  ]),
});
const readResultSchema = <T extends Schema.Top>(data: T) =>
  Schema.Struct({
    data,
    provenance: provenanceSchema,
    omissions: array(omissionSchema),
  });
const mutationSnapshotSchema = Schema.Struct({
  updated: Schema.optional(updatedSchema),
  status: Schema.NullOr(
    Schema.Struct({
      id: Schema.optional(Schema.String),
      name: Schema.optional(Schema.String),
      idTruncated: Schema.optional(Schema.Boolean),
      nameTruncated: Schema.optional(Schema.Boolean),
    }),
  ),
  fields: Schema.Record(fieldIdSchema, Schema.Unknown),
});
const mutationDataSchema = Schema.Struct({
  operation: Schema.Literals(["create_issue", "update_issue", "assign_issue", "add_comment", "transition_issue"]),
  outcome: Schema.Literals(["confirmed", "unknown"]),
  jiraUrl: url,
  issueKey: Schema.optional(issueKeySchema),
  issueId: Schema.optional(issueIdSchema),
  browseUrl: Schema.optional(url),
  changedFields: array(fieldIdSchema),
  before: Schema.NullOr(mutationSnapshotSchema),
  after: Schema.NullOr(mutationSnapshotSchema),
  comment: Schema.optional(
    Schema.Struct({
      id: commentIdSchema,
      url: url.check(Schema.isMaxLength(4096)),
      body: Schema.optional(Schema.String.check(Schema.isMaxLength(8192))),
      created: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
      updated: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
    }),
  ),
  transitionId: Schema.optional(transitionIdSchema),
  destinationStatus: Schema.optional(
    Schema.Struct({
      id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
      name: Schema.optional(Schema.String.check(Schema.isMaxLength(512))),
    }),
  ),
  startedAt: Schema.String.check(Schema.isMinLength(1)),
  finishedAt: Schema.String.check(Schema.isMinLength(1)),
  concurrency: Schema.optional(Schema.Literal("preflight_only")),
  message: Schema.optional(Schema.String),
  reconciliation: Schema.optional(
    Schema.Struct({
      action: Schema.Literals(["read_issue", "list_comments"]),
      issueKey: Schema.optional(issueKeySchema),
      issueId: Schema.optional(issueIdSchema),
      projectKey: Schema.optional(projectKeySchema),
    }).check(Schema.makeFilter((value) => value.action !== "list_comments" || value.issueKey !== undefined)),
  ),
});
const mutationResultSchema = readResultSchema(mutationDataSchema);

export const outputSchemas = {
  jira_get_access: Schema.Struct({ ...readResultSchema(accessSchema).fields, capabilities: accessCapabilitiesSchema }),
  jira_list_projects: readResultSchema(pageSchema(projectSummarySchema)),
  jira_get_project: readResultSchema(projectSchema),
  jira_list_fields: readResultSchema(pageSchema(fieldDefinitionSchema)),
  jira_search_issues: readResultSchema(pageSchema(issueSummarySchema)),
  jira_get_issue: readResultSchema(issueSchema),
  jira_list_comments: readResultSchema(pageSchema(commentSchema)),
  jira_list_remote_links: readResultSchema(pageSchema(remoteLinkSchema)),
  jira_list_transitions: readResultSchema(pageSchema(transitionSchema)),
  jira_read_issue_field: readResultSchema(textWindowSchema),
  jira_read_comment: readResultSchema(textWindowSchema),
  jira_list_boards: readResultSchema(pageSchema(boardSchema)),
  jira_get_board: readResultSchema(boardDetailSchema),
  jira_list_board_issues: readResultSchema(pageSchema(issueSummarySchema)),
  jira_list_sprints: readResultSchema(pageSchema(sprintSchema)),
  jira_get_create_metadata: readResultSchema(createMetadataSchema),
  jira_get_edit_metadata: readResultSchema(
    Schema.Struct({ issueKey: issueKeySchema, page: pageSchema(fieldMetadataSchema) }),
  ),
  jira_find_assignable_users: readResultSchema(pageSchema(assignableUserSchema)),
  jira_list_worklogs: readResultSchema(pageSchema(worklogSchema)),
  jira_list_favourite_filters: readResultSchema(pageSchema(filterSchema)),
  jira_list_dashboards: readResultSchema(pageSchema(dashboardSchema)),
  jira_list_attachments: readResultSchema(pageSchema(attachmentSchema)),
  jira_read_attachment: readResultSchema(attachmentContentSchema),
  jira_create_issue: mutationResultSchema,
  jira_update_issue: mutationResultSchema,
  jira_assign_issue: mutationResultSchema,
  jira_add_comment: mutationResultSchema,
  jira_transition_issue: mutationResultSchema,
} as const;

export type ToolOutput<K extends ToolName> = (typeof outputSchemas)[K]["Type"];
export type IssueKey = typeof issueKeySchema.Type;
export type ProjectKey = typeof projectKeySchema.Type;
export type FieldId = typeof fieldIdSchema.Type;
export type Updated = typeof updatedSchema.Type;
export type CommentId = typeof commentIdSchema.Type;
export type JsonValue = Json;
