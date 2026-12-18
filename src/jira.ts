import * as Effect from "effect/Effect";
import { Jira, type JiraRequestError, type CallOptions, type Config, type JiraContext } from "./jira/core.js";
import { JiraTransport } from "./jira/transport.js";
import * as issues from "./jira/issues.js";
import * as activity from "./jira/activity.js";
import * as activityMutations from "./jira/activity-mutations.js";
import * as catalogs from "./jira/catalogs.js";
import * as metadata from "./jira/metadata.js";
import * as agile from "./jira/agile.js";
import * as attachments from "./jira/attachments.js";
import * as mutations from "./jira/mutations.js";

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

  #provide<I, O>(operation: (input: I, options: CallOptions) => Effect.Effect<O, JiraRequestError, Jira>) {
    return (input: I, options: CallOptions) => Effect.provideService(operation(input, options), Jira, this.#transport);
  }

  readonly getAccess = this.#provide(catalogs.getAccess);
  readonly listProjects = this.#provide(catalogs.listProjects);
  readonly getProject = this.#provide(catalogs.getProject);
  readonly listFields = this.#provide(catalogs.listFields);
  readonly searchIssues = this.#provide(issues.searchIssues);
  readonly getIssue = this.#provide(issues.getIssue);
  readonly listComments = this.#provide(activity.listComments);
  readonly readComment = this.#provide(activity.readComment);
  readonly listRemoteLinks = this.#provide(issues.listRemoteLinks);
  readonly listTransitions = this.#provide(metadata.listTransitions);
  readonly readIssueField = this.#provide(issues.readIssueField);
  readonly listBoards = this.#provide(agile.listBoards);
  readonly getBoard = this.#provide(agile.getBoard);
  readonly listBoardIssues = this.#provide(agile.listBoardIssues);
  readonly listSprints = this.#provide(agile.listSprints);
  readonly getCreateMetadata = this.#provide(metadata.getCreateMetadata);
  readonly getEditMetadata = this.#provide(metadata.getEditMetadata);
  readonly findAssignableUsers = this.#provide(catalogs.findAssignableUsers);
  readonly listWorklogs = this.#provide(activity.listWorklogs);
  readonly listFavouriteFilters = this.#provide(catalogs.listFavouriteFilters);
  readonly listDashboards = this.#provide(catalogs.listDashboards);
  readonly listAttachments = this.#provide(attachments.listAttachments);
  readonly readAttachment = this.#provide(attachments.readAttachment);
  readonly createIssue = this.#provide(mutations.createIssue);
  readonly updateIssue = this.#provide(mutations.updateIssue);
  readonly assignIssue = this.#provide(mutations.assignIssue);
  readonly addComment = this.#provide(activityMutations.addComment);
  readonly transitionIssue = this.#provide(activityMutations.transitionIssue);
}
