import * as z from "zod/v4";
import { JiraError, unexpected } from "./core.js";
import type { CallOptions, JiraContext, ValueOmission } from "./core.js";
import { boardIdSchema, outputSchemas, type ToolInput, type ToolOutput } from "../schemas.js";
import {
  MAX_TOOL_BYTES,
  array,
  byteLength,
  createReadResult,
  fitPageResult,
  fromUpstream,
  jsonRecord,
  optionalString,
  pageFromAgile,
  record,
  requiredId,
  requiredNumber,
  requiredString,
} from "./response.js";
import { fieldSelection, issueSummary } from "./issue-projection.js";

export async function listBoards(
  context: JiraContext,
  input: ToolInput<"jira_list_boards">,
  options: CallOptions,
): Promise<ToolOutput<"jira_list_boards">> {
  const params = new URLSearchParams({ startAt: String(input.startAt), maxResults: String(input.maxResults) });
  if (input.name !== undefined) params.set("name", input.name);
  if (input.type !== undefined) params.set("type", input.type);
  const response = record(await context.getJson(`board?${params}`, options.signal, context.agileRoot), "board page");
  const boards = array(response.values, "boards").map(mapBoard);
  const result = createReadResult(pageFromAgile(boards, response, input.startAt), context.baseUrl.toString());
  return fromUpstream(outputSchemas.jira_list_boards, fitPageResult(result, "jira_list_boards"), "board page");
}

export async function getBoard(
  context: JiraContext,
  input: ToolInput<"jira_get_board">,
  options: CallOptions,
): Promise<ToolOutput<"jira_get_board">> {
  const raw = record(await context.getJson(`board/${input.boardId}/configuration`, options.signal, context.agileRoot), "board configuration");
  const { id: _id, name: _name, type: _type, ...configurationRaw } = raw;
  const data = { ...mapBoard(raw), configuration: jsonRecord(configurationRaw, "board configuration") };
  const result = createReadResult(data, context.baseUrl.toString());
  if (byteLength(result) > MAX_TOOL_BYTES) {
    throw new JiraError({ kind: "response_too_large", message: "The board configuration exceeds the MCP response limit." });
  }
  return fromUpstream(outputSchemas.jira_get_board, result, "board detail");
}

export async function listBoardIssues(
  context: JiraContext,
  input: ToolInput<"jira_list_board_issues">,
  options: CallOptions,
): Promise<ToolOutput<"jira_list_board_issues">> {
  const selection = fieldSelection(input.fields);
  const params = new URLSearchParams({
    startAt: String(input.startAt),
    maxResults: String(input.maxResults),
    fields: selection.jiraFields.join(","),
  });
  const response = record(await context.getJson(`board/${input.boardId}/issue?${params}`, options.signal, context.agileRoot), "board issue page");
  const omissions: ValueOmission[] = [];
  const issues = array(response.issues, "board issues").map((value, index) =>
    issueSummary(value, context.baseUrl, selection.visibleFields, `data.items[${index}]`, omissions));
  const result = createReadResult(pageFromAgile(issues, response, input.startAt), context.baseUrl.toString(), omissions);
  return fromUpstream(outputSchemas.jira_list_board_issues, fitPageResult(result, "jira_list_board_issues"), "board issue page");
}

export async function listSprints(
  context: JiraContext,
  input: ToolInput<"jira_list_sprints">,
  options: CallOptions,
): Promise<ToolOutput<"jira_list_sprints">> {
  const boardRaw = record(await context.getJson(`board/${input.boardId}/configuration`, options.signal, context.agileRoot), "board configuration");
  if (mapBoard(boardRaw).type !== "scrum") {
    throw new JiraError({ kind: "unsupported_value", message: "This Kanban board does not support sprint reads." });
  }
  const params = new URLSearchParams({ startAt: String(input.startAt), maxResults: String(input.maxResults) });
  if (input.state !== undefined) params.set("state", input.state.join(","));
  const response = record(await context.getJson(`board/${input.boardId}/sprint?${params}`, options.signal, context.agileRoot), "sprint page");
  const sprints = array(response.values, "sprints").map(value => {
    const sprint = record(value, "sprint");
    const rawState = optionalString(sprint.state)?.toLocaleLowerCase();
    if (rawState !== "active" && rawState !== "future" && rawState !== "closed") throw unexpected("sprint.state was invalid");
    const id = requiredNumber(sprint.id, "sprint.id");
    if (!Number.isInteger(id) || id <= 0) throw unexpected("sprint.id was invalid");
    const startDate = optionalString(sprint.startDate);
    const endDate = optionalString(sprint.endDate);
    const completeDate = optionalString(sprint.completeDate);
    const goal = optionalString(sprint.goal);
    return {
      id,
      name: requiredString(sprint.name, "sprint.name"),
      state: rawState,
      ...(startDate === undefined ? {} : { startDate }),
      ...(endDate === undefined ? {} : { endDate }),
      ...(completeDate === undefined ? {} : { completeDate }),
      ...(goal === undefined ? {} : { goal }),
    };
  });
  const result = createReadResult(pageFromAgile(sprints, response, input.startAt), context.baseUrl.toString());
  return fromUpstream(outputSchemas.jira_list_sprints, fitPageResult(result, "jira_list_sprints"), "sprint page");
}

function mapBoard(value: unknown): { id: z.output<typeof boardIdSchema>; name: string; type: "scrum" | "kanban" } {
  const board = record(value, "board");
  const type = optionalString(board.type)?.toLocaleLowerCase();
  if (type !== "scrum" && type !== "kanban") throw unexpected("board.type was not scrum or kanban");
  return {
    id: requiredId(boardIdSchema, board.id, "board.id"),
    name: requiredString(board.name, "board.name"),
    type,
  };
}