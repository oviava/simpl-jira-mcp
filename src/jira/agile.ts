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
import { boardIdSchema, outputSchemas, type ToolInput, type ToolOutput } from "../schemas.js";
import {
  array,
  createReadResult,
  fitsMirroredReadResult,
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

export const listBoards = Effect.fnUntraced(function* (
  input: ToolInput<"jira_list_boards">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_list_boards">, JiraRequestError, Jira> {
  const context = yield* Jira;
  const params = new URLSearchParams({ startAt: String(input.startAt), maxResults: String(input.maxResults) });
  if (input.name !== undefined) params.set("name", input.name);
  if (input.type !== undefined) params.set("type", input.type);
  const response = record(yield* context.getJson(`board?${params}`, options.signal, context.agileRoot), "board page");
  const boards = array(response.values, "boards").map(mapBoard);
  const result = yield* createReadResult(pageFromAgile(boards, response, input.startAt), context.baseUrl.toString());
  return fromUpstream(outputSchemas.jira_list_boards, fitPageResult(result, "jira_list_boards"), "board page");
}, jiraFailures);

export const getBoard = Effect.fnUntraced(function* (
  input: ToolInput<"jira_get_board">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_get_board">, JiraRequestError, Jira> {
  const context = yield* Jira;
  const raw = record(
    yield* context.getJson(`board/${input.boardId}/configuration`, options.signal, context.agileRoot),
    "board configuration",
  );
  const { id: _id, name: _name, type: _type, ...configurationRaw } = raw;
  const data = { ...mapBoard(raw), configuration: jsonRecord(configurationRaw, "board configuration") };
  const result = yield* createReadResult(data, context.baseUrl.toString());
  if (!fitsMirroredReadResult(result)) {
    throw new JiraError({
      kind: "response_too_large",
      message: "The board configuration exceeds the MCP response limit.",
    });
  }
  return fromUpstream(outputSchemas.jira_get_board, result, "board detail");
}, jiraFailures);

export const listBoardIssues = Effect.fnUntraced(function* (
  input: ToolInput<"jira_list_board_issues">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_list_board_issues">, JiraRequestError, Jira> {
  const context = yield* Jira;
  const selection = fieldSelection(input.fields);
  const params = new URLSearchParams({
    startAt: String(input.startAt),
    maxResults: String(input.maxResults),
    fields: selection.jiraFields.join(","),
  });
  const response = record(
    yield* context.getJson(`board/${input.boardId}/issue?${params}`, options.signal, context.agileRoot),
    "board issue page",
  );
  const omissions: ValueOmission[] = [];
  const issues = array(response.issues, "board issues").map((value, index) =>
    issueSummary(value, context.baseUrl, selection.visibleFields, `data.items[${index}]`, omissions),
  );
  const result = yield* createReadResult(
    pageFromAgile(issues, response, input.startAt),
    context.baseUrl.toString(),
    omissions,
  );
  return fromUpstream(
    outputSchemas.jira_list_board_issues,
    fitPageResult(result, "jira_list_board_issues"),
    "board issue page",
  );
}, jiraFailures);

export const listSprints = Effect.fnUntraced(function* (
  input: ToolInput<"jira_list_sprints">,
  options: CallOptions,
): Effect.fn.Return<ToolOutput<"jira_list_sprints">, JiraRequestError, Jira> {
  const context = yield* Jira;
  const boardRaw = record(
    yield* context.getJson(`board/${input.boardId}/configuration`, options.signal, context.agileRoot),
    "board configuration",
  );
  if (mapBoard(boardRaw).type !== "scrum") {
    throw new JiraError({ kind: "unsupported_value", message: "This Kanban board does not support sprint reads." });
  }
  const params = new URLSearchParams({ startAt: String(input.startAt), maxResults: String(input.maxResults) });
  if (input.state !== undefined) params.set("state", input.state.join(","));
  const response = record(
    yield* context.getJson(`board/${input.boardId}/sprint?${params}`, options.signal, context.agileRoot),
    "sprint page",
  );
  const sprints = array(response.values, "sprints").map((value) => {
    const sprint = record(value, "sprint");
    const rawState = optionalString(sprint.state)?.toLocaleLowerCase();
    if (rawState !== "active" && rawState !== "future" && rawState !== "closed")
      throw unexpected("sprint.state was invalid");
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
  const result = yield* createReadResult(pageFromAgile(sprints, response, input.startAt), context.baseUrl.toString());
  return fromUpstream(outputSchemas.jira_list_sprints, fitPageResult(result, "jira_list_sprints"), "sprint page");
}, jiraFailures);

function mapBoard(value: unknown): { id: typeof boardIdSchema.Type; name: string; type: "scrum" | "kanban" } {
  const board = record(value, "board");
  const type = optionalString(board.type)?.toLocaleLowerCase();
  if (type !== "scrum" && type !== "kanban") throw unexpected("board.type was not scrum or kanban");
  return {
    id: requiredId(boardIdSchema, board.id, "board.id"),
    name: requiredString(board.name, "board.name"),
    type,
  };
}
