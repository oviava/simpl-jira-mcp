import { JiraTransport } from "./jira/transport.js";
import type { CallOptions, Config, JiraContext } from "./jira/core.js";
import * as issues from "./jira/issues.js";
import * as activity from "./jira/activity.js";
import * as activityMutations from "./jira/activity-mutations.js";
import * as catalogs from "./jira/catalogs.js";
import * as metadata from "./jira/metadata.js";
import * as agile from "./jira/agile.js";
import * as attachments from "./jira/attachments.js";
import * as mutations from "./jira/mutations.js";
import type { ToolInput, ToolOutput } from "./schemas.js";

export { JiraError, readConfig } from "./jira/core.js";
export type {
  Config,
  CallOptions,
  Permission,
  PermissionScope,
  Provenance,
  PageEvidence,
  Page,
  TextRead,
  ValueOmission,
  ReadResult,
  JiraFailure,
} from "./jira/core.js";

export class JiraClient {
  readonly #transport: JiraContext;

  constructor(config: Config) {
    this.#transport = new JiraTransport(config);
  }

  get writesEnabled(): boolean {
    return this.#transport.writesEnabled;
  }

  async getAccess(input: ToolInput<"jira_get_access">, options: CallOptions): Promise<ToolOutput<"jira_get_access">> {
    return catalogs.getAccess(this.#transport, input, options);
  }

  async listProjects(input: ToolInput<"jira_list_projects">, options: CallOptions): Promise<ToolOutput<"jira_list_projects">> {
    return catalogs.listProjects(this.#transport, input, options);
  }

  async getProject(input: ToolInput<"jira_get_project">, options: CallOptions): Promise<ToolOutput<"jira_get_project">> {
    return catalogs.getProject(this.#transport, input, options);
  }

  async listFields(input: ToolInput<"jira_list_fields">, options: CallOptions): Promise<ToolOutput<"jira_list_fields">> {
    return catalogs.listFields(this.#transport, input, options);
  }

  async searchIssues(input: ToolInput<"jira_search_issues">, options: CallOptions): Promise<ToolOutput<"jira_search_issues">> {
    return issues.searchIssues(this.#transport, input, options);
  }

  async getIssue(input: ToolInput<"jira_get_issue">, options: CallOptions): Promise<ToolOutput<"jira_get_issue">> {
    return issues.getIssue(this.#transport, input, options);
  }

  async listComments(input: ToolInput<"jira_list_comments">, options: CallOptions): Promise<ToolOutput<"jira_list_comments">> {
    return activity.listComments(this.#transport, input, options);
  }

  async readComment(input: ToolInput<"jira_read_comment">, options: CallOptions): Promise<ToolOutput<"jira_read_comment">> {
    return activity.readComment(this.#transport, input, options);
  }

  async listRemoteLinks(input: ToolInput<"jira_list_remote_links">, options: CallOptions): Promise<ToolOutput<"jira_list_remote_links">> {
    return issues.listRemoteLinks(this.#transport, input, options);
  }

  async listTransitions(input: ToolInput<"jira_list_transitions">, options: CallOptions): Promise<ToolOutput<"jira_list_transitions">> {
    return metadata.listTransitions(this.#transport, input, options);
  }

  async readIssueField(input: ToolInput<"jira_read_issue_field">, options: CallOptions): Promise<ToolOutput<"jira_read_issue_field">> {
    return issues.readIssueField(this.#transport, input, options);
  }

  async listBoards(input: ToolInput<"jira_list_boards">, options: CallOptions): Promise<ToolOutput<"jira_list_boards">> {
    return agile.listBoards(this.#transport, input, options);
  }

  async getBoard(input: ToolInput<"jira_get_board">, options: CallOptions): Promise<ToolOutput<"jira_get_board">> {
    return agile.getBoard(this.#transport, input, options);
  }

  async listBoardIssues(input: ToolInput<"jira_list_board_issues">, options: CallOptions): Promise<ToolOutput<"jira_list_board_issues">> {
    return agile.listBoardIssues(this.#transport, input, options);
  }

  async listSprints(input: ToolInput<"jira_list_sprints">, options: CallOptions): Promise<ToolOutput<"jira_list_sprints">> {
    return agile.listSprints(this.#transport, input, options);
  }

  async getCreateMetadata(input: ToolInput<"jira_get_create_metadata">, options: CallOptions): Promise<ToolOutput<"jira_get_create_metadata">> {
    return metadata.getCreateMetadata(this.#transport, input, options);
  }

  async getEditMetadata(input: ToolInput<"jira_get_edit_metadata">, options: CallOptions): Promise<ToolOutput<"jira_get_edit_metadata">> {
    return metadata.getEditMetadata(this.#transport, input, options);
  }

  async findAssignableUsers(input: ToolInput<"jira_find_assignable_users">, options: CallOptions): Promise<ToolOutput<"jira_find_assignable_users">> {
    return catalogs.findAssignableUsers(this.#transport, input, options);
  }

  async listWorklogs(input: ToolInput<"jira_list_worklogs">, options: CallOptions): Promise<ToolOutput<"jira_list_worklogs">> {
    return activity.listWorklogs(this.#transport, input, options);
  }

  async listFavouriteFilters(input: ToolInput<"jira_list_favourite_filters">, options: CallOptions): Promise<ToolOutput<"jira_list_favourite_filters">> {
    return catalogs.listFavouriteFilters(this.#transport, input, options);
  }

  async listDashboards(input: ToolInput<"jira_list_dashboards">, options: CallOptions): Promise<ToolOutput<"jira_list_dashboards">> {
    return catalogs.listDashboards(this.#transport, input, options);
  }

  async listAttachments(input: ToolInput<"jira_list_attachments">, options: CallOptions): Promise<ToolOutput<"jira_list_attachments">> {
    return attachments.listAttachments(this.#transport, input, options);
  }

  async readAttachment(input: ToolInput<"jira_read_attachment">, options: CallOptions): Promise<ToolOutput<"jira_read_attachment">> {
    return attachments.readAttachment(this.#transport, input, options);
  }

  async createIssue(input: ToolInput<"jira_create_issue">, options: CallOptions): Promise<ToolOutput<"jira_create_issue">> {
    return mutations.createIssue(this.#transport, input, options);
  }

  async updateIssue(input: ToolInput<"jira_update_issue">, options: CallOptions): Promise<ToolOutput<"jira_update_issue">> {
    return mutations.updateIssue(this.#transport, input, options);
  }

  async assignIssue(input: ToolInput<"jira_assign_issue">, options: CallOptions): Promise<ToolOutput<"jira_assign_issue">> {
    return mutations.assignIssue(this.#transport, input, options);
  }

  async addComment(input: ToolInput<"jira_add_comment">, options: CallOptions): Promise<ToolOutput<"jira_add_comment">> {
    return activityMutations.addComment(this.#transport, input, options);
  }

  async transitionIssue(input: ToolInput<"jira_transition_issue">, options: CallOptions): Promise<ToolOutput<"jira_transition_issue">> {
    return activityMutations.transitionIssue(this.#transport, input, options);
  }
}
