import { z } from "zod/v4";
import { McpServer, type CallToolResult, type ServerContext } from "@modelcontextprotocol/server";
import {
  JiraClient,
  JiraError,
  type CallOptions,
} from "./jira.js";
import { mutationReceiptTooLarge } from "./jira/mutations.js";
import { inputSchemas, type ToolInput } from "./schemas.js";
import type { ToolScope, Toolset } from "./scope.js";

const MAX_ENCODED_RESULT_BYTES = 64 * 1024;
const MAX_TOOL_OPERATION_MS = 60_000;
const serverInfo = { name: "jira-mcp", version: "1.0.0" };
const readAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;
const createAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;
const mutationAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
} as const;

// The modern SDK adds resultType and serverInfo on the wire. Budget for those
// even on the legacy path so both protocol eras stay within the same cap.
function fitsEncodedResult(result: CallToolResult): boolean {
  return Buffer.byteLength(JSON.stringify({
    ...result,
    resultType: "complete",
    _meta: { ...result._meta, "io.modelcontextprotocol/serverInfo": serverInfo },
  }), "utf8") <= MAX_ENCODED_RESULT_BYTES;
}

function textResult(text: string, structuredContent: Record<string, unknown>, legacy: boolean, oversized?: () => JiraError): CallToolResult {
  const content = [{ type: "text" as const, text }];
  if (legacy) content.push({ type: "text", text: JSON.stringify(structuredContent) });
  const result: CallToolResult = { content, structuredContent };
  if (!fitsEncodedResult(result)) {
    return errorResult(oversized?.() ?? new JiraError({
      kind: "response_too_large",
      message: "The encoded MCP result exceeds the 64 KiB limit. Select fewer fields or a smaller page.",
    }));
  }
  return result;
}

function errorResult(error: unknown): CallToolResult {
  const failure = error instanceof JiraError ? error.failure : undefined;
  let text = failure === undefined ? "Unexpected server error." : JSON.stringify(failure);
  if (failure?.kind === "result_too_large" && failure.resource.kind === "catalog_item") {
    const { tool: _tool, ...resource } = failure.resource;
    text = JSON.stringify({ ...failure, resource });
  }
  const result: CallToolResult = { isError: true, content: [{ type: "text", text }] };
  if (fitsEncodedResult(result)) return result;
  // Upstream identifiers in an otherwise sanitized Jira error can be large.
  // Retain the safe error code and guidance if its detailed form cannot fit.
  if (error instanceof JiraError) {
    const bounded: CallToolResult = { isError: true, content: [{ type: "text", text: JSON.stringify({
      kind: error.failure.kind,
      message: error.failure.message,
      detailsOmitted: true,
    }) }] };
    if (fitsEncodedResult(bounded)) return bounded;
  }
  return { isError: true, content: [{ type: "text", text: "The Jira error details exceed the encoded MCP response limit." }] };
}

function boundedValidation<S extends z.ZodType>(schema: S) {
  return {
    "~standard": {
      ...schema["~standard"],
      validate(input: unknown) {
        const parsed = schema.safeParse(input);
        if (parsed.success) return { value: parsed.data as z.output<S> };
        return {
          issues: parsed.error.issues.slice(0, 4).map(issue => ({
            message: issue.code === "unrecognized_keys" ? "Unknown argument keys" : issue.message.slice(0, 240),
          })),
        };
      },
    },
  };
}

function compactRecord(value: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const copy = { ...value };
  for (const key of keys) {
    if (copy[key] === null) delete copy[key];
  }
  return copy;
}

function compactResult(output: Record<string, unknown>, visibleTools: ReadonlySet<string>): Record<string, unknown> {
  const { provenance: _provenance, omissions, data, ...rest } = output;
  const details = compactRecord(data as Record<string, unknown>, ["description", "author", "before", "after"]);
  if (Array.isArray(details.items)) {
    details.items = details.items.map(item => compactRecord(item, ["body", "author", "comment", "schema"]));
  }
  if (Array.isArray(omissions) && omissions.length > 0) {
    rest.omissions = omissions.map(omission => {
      const recovery = omission.recovery;
      if (typeof recovery.tool !== "string") return omission;
      const tool = recovery.tool.replace(/^jira_/, "");
      return {
        ...omission,
        recovery: visibleTools.has(tool)
          ? { ...recovery, tool }
          : { action: "unavailable", explanation: "This connection has no tool for recovering the omitted value." },
      };
    });
  }
  return { data: details, ...rest };
}

function toolHandler<I, O extends { data: object }>(
  invoke: (input: I, options: CallOptions) => Promise<O>,
  summary: (output: O) => string,
  oversized?: (output: O) => JiraError,
): (input: I, context: ServerContext, visibleTools: ReadonlySet<string>) => Promise<CallToolResult> {
  return async (input, context, visibleTools) => {
    const deadline = AbortSignal.timeout(MAX_TOOL_OPERATION_MS);
    const signal = AbortSignal.any([context.mcpReq.signal, deadline]);
    try {
      const output = await invoke(input, { signal });
      return textResult(summary(output), compactResult(output as Record<string, unknown>, visibleTools),
        context.mcpReq.envelope === undefined, oversized === undefined ? undefined : () => oversized(output));
    } catch (error) {
      if (context.mcpReq.signal.aborted) throw error;
      const hasMutationOutcome = error instanceof JiraError && (error.failure.kind === "unknown_outcome"
        || (error.failure.kind === "response_too_large" && "outcome" in error.failure));
      if (deadline.aborted && !hasMutationOutcome) {
        return errorResult(new JiraError({ kind: "timeout", message: "The Jira operation exceeded its 60-second deadline." }));
      }
      return errorResult(error);
    }
  };
}

function mutationHandler<I, O extends { data: Parameters<typeof mutationReceiptTooLarge>[0] }>(
  invoke: (input: I, options: CallOptions) => Promise<O>,
  summary: (output: O) => string,
) {
  return toolHandler(invoke, summary, output => mutationReceiptTooLarge(output.data));
}

const activitySchema = inputSchemas.jira_list_comments.extend({
  kind: z.enum(["comments", "worklogs", "remote_links", "attachments"]),
});
type ActivityResult = Awaited<ReturnType<JiraClient["listComments" | "listWorklogs" | "listRemoteLinks" | "listAttachments"]>>;

export function createServer(jira: JiraClient, writesEnabled: boolean, scope: ToolScope = {}): McpServer {
  if (writesEnabled !== jira.writesEnabled) {
    throw new Error("The server write setting must match the Jira client configuration.");
  }

  const activityReads = {
    comments: jira.listComments.bind(jira),
    worklogs: jira.listWorklogs.bind(jira),
    remote_links: jira.listRemoteLinks.bind(jira),
    attachments: jira.listAttachments.bind(jira),
  };
  const tools: Array<{
    name: string;
    toolset: Toolset;
    readOnly: boolean;
    register: (server: McpServer, visibleTools: ReadonlySet<string>) => void;
  }> = [];
  function add<S extends z.ZodType>(
    toolset: Toolset, name: string, inputSchema: S, description: string,
    annotations: typeof readAnnotations | typeof createAnnotations | typeof mutationAnnotations,
    handler: (input: z.output<S>, context: ServerContext, visibleTools: ReadonlySet<string>) => Promise<CallToolResult>,
  ): void {
    tools.push({
      name, toolset, readOnly: annotations.readOnlyHint,
      register: (server, visibleTools) => {
        server.registerTool(name, { description, inputSchema: boundedValidation(inputSchema), annotations },
          (input, context) => handler(input, context, visibleTools));
      },
    });
  }

  add("catalogs", "get_access", inputSchemas.jira_get_access, "Check the signed-in user and global, project, or issue permissions. Use this to diagnose access before a Jira operation.", readAnnotations, toolHandler(
    async (input: ToolInput<"jira_get_access">, options) => {
      const result = await jira.getAccess(input, options);
      return { ...result, capabilities: { ...result.capabilities, writesEnabled: writeTools.length > 0, writeTools } };
    },
    output => `Read ${Object.keys(output.data.permissions).length} permissions for ${output.data.scope.kind} scope.`));
  add("catalogs", "list_projects", inputSchemas.jira_list_projects, "Browse or page through visible projects. For a known project key, request project details.", readAnnotations, toolHandler(
    (input: ToolInput<"jira_list_projects">, options) => jira.listProjects(input, options),
    output => `Returned ${output.data.returnedCount} projects.`));
  add("catalogs", "get_project", inputSchemas.jira_get_project, "Get one project and its issue types, components, and versions by default.", readAnnotations, toolHandler(
    (input: ToolInput<"jira_get_project">, options) => jira.getProject(input, options),
    output => `Read project ${output.data.key} and ${Object.keys(output.data.collections).length} collections.`));
  add("catalogs", "list_fields", inputSchemas.jira_list_fields, "Find Jira field IDs by name, including custom fields. Use issue metadata to check which fields a write accepts.", readAnnotations, toolHandler(
    (input: ToolInput<"jira_list_fields">, options) => jira.listFields(input, options),
    output => `Returned ${output.data.returnedCount} fields.`));
  add("issues", "search_issues", inputSchemas.jira_search_issues, "Find issues with JQL. For a known issue key, request its details directly.", readAnnotations, toolHandler(
    (input: ToolInput<"jira_search_issues">, options) => jira.searchIssues(input, options),
    output => `Returned ${output.data.returnedCount} issues.`));
  add("issues", "get_issue", inputSchemas.jira_get_issue, "Get one issue by key, with issue links and optional changelog.", readAnnotations, toolHandler(
    (input: ToolInput<"jira_get_issue">, options) => jira.getIssue(input, options),
    output => `Read issue ${output.data.key}.`));

  add("activity", "list_issue_activity", activitySchema,
    "List one kind of activity for an issue. Attachments return metadata.",
    readAnnotations, toolHandler(
      (input: z.output<typeof activitySchema>, options): Promise<ActivityResult> => activityReads[input.kind](input, options),
      output => `Returned ${output.data.returnedCount} activity items.`));
  add("issue_metadata", "list_transitions", inputSchemas.jira_list_transitions, "Find transitions currently available on an issue and the fields each transition accepts.", readAnnotations, toolHandler(
    (input: ToolInput<"jira_list_transitions">, options) => jira.listTransitions(input, options),
    output => `Returned ${output.data.returnedCount} transitions.`));
  add("issues", "read_issue_field", inputSchemas.jira_read_issue_field, "Read one issue field in text windows, including values omitted from issue results.", readAnnotations, toolHandler(
    (input: ToolInput<"jira_read_issue_field">, options) => jira.readIssueField(input, options),
    output => `Returned ${output.data.returnedCount} code points at offset ${output.data.offset}.`));
  add("activity", "read_comment", inputSchemas.jira_read_comment, "Read one known comment in text windows, including bodies omitted from activity results.", readAnnotations, toolHandler(
    (input: ToolInput<"jira_read_comment">, options) => jira.readComment(input, options),
    output => `Returned ${output.data.returnedCount} code points at offset ${output.data.offset}.`));
  add("agile", "list_boards", inputSchemas.jira_list_boards, "Find visible Agile boards by name or type. Request board details separately to see configuration.", readAnnotations, toolHandler(
    (input: ToolInput<"jira_list_boards">, options) => jira.listBoards(input, options),
    output => `Returned ${output.data.returnedCount} boards.`));
  add("agile", "get_board", inputSchemas.jira_get_board, "Get a known Agile board and its configuration.", readAnnotations, toolHandler(
    (input: ToolInput<"jira_get_board">, options) => jira.getBoard(input, options),
    output => `Read ${output.data.type} board ${output.data.name}.`));
  add("agile", "list_board_issues", inputSchemas.jira_list_board_issues, "Page through issues visible on a known Agile board. The board determines which issues are visible.", readAnnotations, toolHandler(
    (input: ToolInput<"jira_list_board_issues">, options) => jira.listBoardIssues(input, options),
    output => `Returned ${output.data.returnedCount} board issues.`));
  add("agile", "list_sprints", inputSchemas.jira_list_sprints, "List sprints on a Scrum board. Includes all sprint states by default.", readAnnotations, toolHandler(
    (input: ToolInput<"jira_list_sprints">, options) => jira.listSprints(input, options),
    output => `Returned ${output.data.returnedCount} sprints.`));
  add("issue_metadata", "get_create_metadata", inputSchemas.jira_get_create_metadata, "List issue types for a project, or get allowed create fields when you supply an issue type.", readAnnotations, toolHandler(
    (input: ToolInput<"jira_get_create_metadata">, options) => jira.getCreateMetadata(input, options),
    output => `Read ${output.data.page.returnedCount} ${output.data.kind} metadata items.`));
  add("issue_metadata", "get_edit_metadata", inputSchemas.jira_get_edit_metadata, "Get the editable fields and allowed values for an existing issue before updating it.", readAnnotations, toolHandler(
    (input: ToolInput<"jira_get_edit_metadata">, options) => jira.getEditMetadata(input, options),
    output => `Returned ${output.data.page.returnedCount} editable fields.`));
  add("issue_metadata", "find_assignable_users", inputSchemas.jira_find_assignable_users, "Find native Jira usernames that can be assigned within a project or issue.", readAnnotations, toolHandler(
    (input: ToolInput<"jira_find_assignable_users">, options) => jira.findAssignableUsers(input, options),
    output => `Returned ${output.data.returnedCount} assignable users.`));

  add("catalogs", "list_favourite_filters", inputSchemas.jira_list_favourite_filters, "Get the current Jira user's saved favourite filters and their JQL.", readAnnotations, toolHandler(
    (input: ToolInput<"jira_list_favourite_filters">, options) => jira.listFavouriteFilters(input, options),
    output => `Returned ${output.data.returnedCount} favourite filters.`));
  add("catalogs", "list_dashboards", inputSchemas.jira_list_dashboards, "Browse dashboards visible to the current Jira user.", readAnnotations, toolHandler(
    (input: ToolInput<"jira_list_dashboards">, options) => jira.listDashboards(input, options),
    output => `Returned ${output.data.returnedCount} dashboards.`));

  add("writes", "create_issue", inputSchemas.jira_create_issue, "Create an issue using the fields allowed for its project and issue type.", createAnnotations, mutationHandler(
    (input: ToolInput<"jira_create_issue">, options) => jira.createIssue(input, options),
    output => `${output.data.outcome === "confirmed" ? "Created" : "Creation outcome unknown"} issue${output.data.issueKey === undefined ? "." : ` ${output.data.issueKey}.`}`));
  add("writes", "update_issue", inputSchemas.jira_update_issue, "Overwrite selected fields on an existing issue after checking its revision. Assignment and transitions have dedicated tools.", mutationAnnotations, mutationHandler(
    (input: ToolInput<"jira_update_issue">, options) => jira.updateIssue(input, options),
    output => `${output.data.outcome === "confirmed" ? "Updated" : "Update outcome unknown"} issue ${output.data.issueKey}.`));
  add("writes", "assign_issue", inputSchemas.jira_assign_issue, "Set or clear the assignee on an existing issue after checking its revision.", mutationAnnotations, mutationHandler(
    (input: ToolInput<"jira_assign_issue">, options) => jira.assignIssue(input, options),
    output => `${output.data.outcome === "confirmed" ? "Assigned" : "Assignment outcome unknown"} issue ${output.data.issueKey}.`));
  add("writes", "add_comment", inputSchemas.jira_add_comment, "Post a Jira wiki-text comment on an existing issue.", createAnnotations, mutationHandler(
    (input: ToolInput<"jira_add_comment">, options) => jira.addComment(input, options),
    output => `${output.data.outcome === "confirmed" ? "Added" : "Comment outcome unknown"} comment on issue ${output.data.issueKey}.`));
  add("writes", "transition_issue", inputSchemas.jira_transition_issue, "Move an issue through a currently available workflow transition. Get the transition ID from the issue's available transitions.", mutationAnnotations, mutationHandler(
    (input: ToolInput<"jira_transition_issue">, options) => jira.transitionIssue(input, options),
    output => `${output.data.outcome === "confirmed" ? "Transitioned" : "Transition outcome unknown"} issue ${output.data.issueKey}.`));

  for (const name of scope.allowedTools ?? []) {
    if (!tools.some(tool => tool.name === name)) throw new Error("JIRA_ALLOWED_TOOLS contains an unknown tool.");
  }
  const enabled = tools.filter(tool =>
    (tool.readOnly || (writesEnabled && !scope.readOnly))
    && (scope.allowedToolsets === undefined || scope.allowedToolsets.has(tool.toolset))
    && (scope.toolsets === undefined || scope.toolsets.has(tool.toolset))
    && (scope.allowedTools === undefined || scope.allowedTools.has(tool.name)));
  const writeTools = enabled.filter(tool => !tool.readOnly).map(tool => tool.name);
  const names = new Set(enabled.map(tool => tool.name));
  const instructions = [
    "Use this server for Jira Data Center and Server.",
    names.has("get_issue") && names.has("search_issues")
      ? "Use get_issue for a known issue key and search_issues for JQL." : "",
    names.has("list_issue_activity") ? "Choose an activity kind for each list_issue_activity call." : "",
    enabled.length ? "" : "This connection has no enabled tools.",
  ].filter(Boolean).join(" ");
  const server = new McpServer(serverInfo, {
    instructions,
    capabilities: { tools: { listChanged: false } },
    cacheHints: {
      "tools/list": { ttlMs: 0, cacheScope: "private" },
      "server/discover": { ttlMs: 0, cacheScope: "private" },
    },
  });
  for (const tool of enabled) tool.register(server, names);
  if (!enabled.length) {
    server.server.setRequestHandler("tools/list", () => ({ tools: [] }));
  }
  return server;
}
