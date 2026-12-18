import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import {
  jiraFailures,
  Jira,
  type JiraRequestError,
  type CallOptions,
  type Page,
  type Permission,
  type PermissionScope,
  JiraError,
} from "./core.js";
import {
  fieldIdSchema,
  outputSchemas,
  projectIdSchema,
  projectKeySchema,
  userNameSchema,
  type ToolInput,
  type ToolOutput,
} from "../schemas.js";
import {
  array,
  asNamedValue,
  compareText,
  createReadResult,
  fitsMirroredReadResult,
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
  sortByIdAndName,
} from "./response.js";
import { WRITE_TOOL_NAMES } from "./mutations.js";

const accessPermissions = [
  "BROWSE_PROJECTS",
  "CREATE_ISSUES",
  "EDIT_ISSUES",
  "DELETE_ISSUES",
  "ASSIGN_ISSUES",
  "ASSIGNABLE_USER",
  "ADD_COMMENTS",
  "TRANSITION_ISSUES",
  "LINK_ISSUES",
  "PROJECT_VIEW_ALL_WORKLOGS",
  "CREATE_ATTACHMENTS",
] as const;

const isUserName = Schema.is(userNameSchema);

export const getAccess = Effect.fnUntraced(function* (
  input: ToolInput<"jira_get_access">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_get_access">, JiraRequestError, Jira> {
  const context = yield* Jira;
  const scope: PermissionScope =
    input.issueKey !== undefined
      ? { kind: "issue", issueKey: input.issueKey }
      : input.projectKey !== undefined
        ? { kind: "project", projectKey: input.projectKey }
        : { kind: "global" };
  const permissionsParams = new URLSearchParams({ permissions: accessPermissions.join(",") });
  if (input.issueKey !== undefined) permissionsParams.set("issueKey", input.issueKey);
  if (input.projectKey !== undefined) permissionsParams.set("projectKey", input.projectKey);
  const [myselfRaw, serverRaw, permissionsRaw] = yield* Effect.all(
    [
      context.getJson("myself", options.signal),
      context.getJson("serverInfo", options.signal),
      context.getJson(`mypermissions?${permissionsParams}`, options.signal),
    ],
    { concurrency: "unbounded" },
  );
  const myself = record(myselfRaw, "myself");
  const serverInfo = record(serverRaw, "serverInfo");
  const userName = optionalString(myself.name);
  const active = typeof myself.active === "boolean" ? myself.active : undefined;
  const user = {
    displayName: optionalString(myself.displayName) ?? userName ?? "Unknown user",
    ...(userName === undefined || !isUserName(userName) ? {} : { name: userName }),
    ...(active === undefined ? {} : { active }),
  };
  const permissionResponse = record(permissionsRaw, "permissions");
  const rawPermissions = record(permissionResponse.permissions, "permissions.permissions");
  const permissions: Record<string, Permission> = {};
  for (const permissionName of accessPermissions) {
    const permission = rawPermissions[permissionName];
    if (permission === undefined) {
      permissions[permissionName] = "unknown";
    } else {
      const havePermission = record(permission, "permission").havePermission;
      permissions[permissionName] =
        typeof havePermission === "boolean" ? (havePermission ? "allowed" : "denied") : "unknown";
    }
  }
  const result = yield* createReadResult(
    {
      user,
      serverVersion: requiredString(serverInfo.version, "serverInfo.version"),
      scope,
      permissions,
    },
    context.baseUrl.toString(),
  );
  return fromUpstream(
    outputSchemas.jira_get_access,
    {
      ...result,
      capabilities: {
        writesEnabled: context.writesEnabled,
        writeTools: context.writesEnabled ? [...WRITE_TOOL_NAMES] : [],
        api: "self-managed-rest-v2",
      },
    },
    "access result",
  );
}, jiraFailures);

export const listProjects = Effect.fnUntraced(function* (
  input: ToolInput<"jira_list_projects">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_list_projects">, JiraRequestError, Jira> {
  const context = yield* Jira;
  const raw = array(yield* context.getJson("project", options.signal), "project catalog");
  let projects = raw.map((value, index) => {
    const item = record(value, `project[${index}]`);
    return {
      id: requiredId(projectIdSchema, item.id, "project.id"),
      key: requiredId(projectKeySchema, item.key, "project.key"),
      name: requiredString(item.name, "project.name"),
      type: optionalString(item.projectTypeKey) ?? "unknown",
    };
  });
  if (input.projectKey !== undefined) projects = projects.filter((project) => project.key === input.projectKey);
  projects.sort((left, right) => compareText(left.key, right.key) || compareText(left.name, right.name));
  const result = yield* createReadResult(
    pageFromArray(projects, input.startAt, input.maxResults),
    context.baseUrl.toString(),
  );
  return fromUpstream(outputSchemas.jira_list_projects, fitPageResult(result, "jira_list_projects"), "project page");
}, jiraFailures);

export const getProject = Effect.fnUntraced(function* (
  input: ToolInput<"jira_get_project">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_get_project">, JiraRequestError, Jira> {
  const context = yield* Jira;
  const [projectRaw, componentsRaw, versionsRaw] = yield* Effect.all(
    [
      context.getJson(`project/${encodeURIComponent(input.projectKey)}`, options.signal),
      input.collections.includes("components")
        ? context.getJson(`project/${encodeURIComponent(input.projectKey)}/components`, options.signal)
        : Effect.void,
      input.collections.includes("versions")
        ? context.getJson(`project/${encodeURIComponent(input.projectKey)}/versions`, options.signal)
        : Effect.void,
    ],
    { concurrency: "unbounded" },
  );
  const project = record(projectRaw, "project");
  const collections: Record<string, Page<{ id: string; name: string }>> = {};
  const issueTypesRaw = input.collections.includes("issueTypes")
    ? array(project.issueTypes, "project.issueTypes")
    : undefined;
  const components = componentsRaw === undefined ? undefined : array(componentsRaw, "project components");
  const versions = versionsRaw === undefined ? undefined : array(versionsRaw, "project versions");
  const values: Partial<Record<"issueTypes" | "components" | "versions", unknown[]>> = {
    ...(issueTypesRaw === undefined ? {} : { issueTypes: issueTypesRaw }),
    ...(components === undefined ? {} : { components }),
    ...(versions === undefined ? {} : { versions }),
  };
  for (const [name, items] of Object.entries(values)) {
    if (items === undefined) continue;
    const mapped = sortByIdAndName(items.map((value) => asNamedValue(value, `project ${name} item`)));
    collections[name] = pageFromArray(mapped, input.startAt, input.maxResults);
  }
  const output = {
    id: requiredId(projectIdSchema, project.id, "project.id"),
    key: requiredId(projectKeySchema, project.key, "project.key"),
    name: requiredString(project.name, "project.name"),
    type: optionalString(project.projectTypeKey) ?? "unknown",
    description: optionalString(project.description) ?? null,
    collections,
  };
  const result = yield* createReadResult(output, context.baseUrl.toString());
  if (!fitsMirroredReadResult(result)) {
    throw new JiraError({
      kind: "response_too_large",
      message: "The project metadata exceeds the MCP response limit. Request fewer collections or a smaller page.",
    });
  }
  return fromUpstream(outputSchemas.jira_get_project, result, "project result");
}, jiraFailures);

export const listFields = Effect.fnUntraced(function* (
  input: ToolInput<"jira_list_fields">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_list_fields">, JiraRequestError, Jira> {
  const context = yield* Jira;
  const raw = array(yield* context.getJson("field", options.signal), "field catalog");
  const filter = input.filter?.toLocaleLowerCase();
  let fields = raw.map((value) => {
    const field = record(value, "field");
    const schema =
      field.schema === undefined || field.schema === null ? null : jsonRecord(field.schema, "field.schema");
    return {
      id: requiredId(fieldIdSchema, field.id, "field.id"),
      name: requiredString(field.name, "field.name"),
      custom: requiredBoolean(field.custom, "field.custom"),
      schema,
    };
  });
  if (input.customOnly) fields = fields.filter((field) => field.custom);
  if (filter !== undefined)
    fields = fields.filter(
      (field) => field.id.toLocaleLowerCase().includes(filter) || field.name.toLocaleLowerCase().includes(filter),
    );
  fields.sort((left, right) => compareText(left.id, right.id) || compareText(left.name, right.name));
  const result = yield* createReadResult(
    pageFromArray(fields, input.startAt, input.maxResults),
    context.baseUrl.toString(),
  );
  return fromUpstream(outputSchemas.jira_list_fields, fitPageResult(result, "jira_list_fields"), "field page");
}, jiraFailures);

export const findAssignableUsers = Effect.fnUntraced(function* (
  input: ToolInput<"jira_find_assignable_users">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_find_assignable_users">, JiraRequestError, Jira> {
  const context = yield* Jira;
  const params = new URLSearchParams({
    project: input.projectKey,
    username: input.query,
    startAt: String(input.startAt),
    maxResults: String(input.maxResults),
  });
  if (input.issueKey !== undefined) params.set("issueKey", input.issueKey);
  const response = array(
    yield* context.getJson(`user/assignable/search?${params}`, options.signal),
    "assignable users",
  );
  const users = response.map((value) => {
    const user = record(value, "assignable user");
    const name = typeof user.name === "string" && isUserName(user.name) ? user.name : undefined;
    const key = typeof user.key === "string" || typeof user.key === "number" ? String(user.key) : undefined;
    if (name === undefined && key === undefined)
      throw new JiraError({
        kind: "unexpected_response",
        message: "An assignable Jira user did not include a usable identity.",
      });
    return {
      ...(name === undefined ? {} : { name }),
      ...(key === undefined || name !== undefined ? {} : { key }),
      displayName: optionalString(user.displayName) ?? name ?? key!,
      active: requiredBoolean(user.active, "assignable user active"),
    };
  });
  const result = yield* createReadResult(
    pageFromUpstream(users, input.startAt, undefined, undefined),
    context.baseUrl.toString(),
  );
  return fromUpstream(
    outputSchemas.jira_find_assignable_users,
    fitPageResult(result, "jira_find_assignable_users"),
    "assignable user page",
  );
}, jiraFailures);

export const listFavouriteFilters = Effect.fnUntraced(function* (
  input: ToolInput<"jira_list_favourite_filters">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_list_favourite_filters">, JiraRequestError, Jira> {
  const context = yield* Jira;
  const raw = array(yield* context.getJson("filter/favourite", options.signal), "favourite filters");
  const filters = raw
    .map((value) => {
      const filter = record(value, "favourite filter");
      const id = requiredString(String(filter.id ?? ""), "filter id");
      const browseUrl = new URL("secure/IssueNavigator.jspa", context.baseUrl);
      browseUrl.searchParams.set("requestId", id);
      return {
        id,
        name: requiredString(filter.name, "filter name"),
        jql: requiredString(filter.jql, "filter JQL"),
        browseUrl: browseUrl.toString(),
      };
    })
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const result = yield* createReadResult(
    pageFromArray(filters, input.startAt, input.maxResults),
    context.baseUrl.toString(),
  );
  return fromUpstream(
    outputSchemas.jira_list_favourite_filters,
    fitPageResult(result, "jira_list_favourite_filters"),
    "favourite filter page",
  );
}, jiraFailures);

export const listDashboards = Effect.fnUntraced(function* (
  input: ToolInput<"jira_list_dashboards">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_list_dashboards">, JiraRequestError, Jira> {
  const context = yield* Jira;
  const params = new URLSearchParams({ startAt: String(input.startAt), maxResults: String(input.maxResults) });
  const response = record(yield* context.getJson(`dashboard?${params}`, options.signal), "dashboard page");
  const dashboards = array(response.dashboards, "dashboards").map((value) => {
    const dashboard = record(value, "dashboard");
    const id = requiredString(String(dashboard.id ?? ""), "dashboard id");
    const browseUrl = new URL("secure/Dashboard.jspa", context.baseUrl);
    browseUrl.searchParams.set("selectPageId", id);
    return { id, name: requiredString(dashboard.name, "dashboard name"), browseUrl: browseUrl.toString() };
  });
  const total = typeof response.total === "number" ? response.total : undefined;
  const actualStartAt = typeof response.startAt === "number" ? response.startAt : input.startAt;
  const result = yield* createReadResult(
    pageFromUpstream(dashboards, actualStartAt, total, undefined),
    context.baseUrl.toString(),
  );
  return fromUpstream(
    outputSchemas.jira_list_dashboards,
    fitPageResult(result, "jira_list_dashboards"),
    "dashboard page",
  );
}, jiraFailures);
