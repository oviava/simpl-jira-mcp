# Jira MCP

A local stdio MCP server for one Jira user's personal access token. The runtime targets self-managed Jira Server and Data Center REST API v2 installations. Reads are enabled by default. Writes require an explicit opt-in.

## Run the server

Follow [How to set up the Jira MCP server](docs/setup.md) to build it and pass `JIRA_URL` and `JIRA_KEY` through your MCP host. For host-specific steps, see [Connect Jira MCP to Codex or GitHub Copilot](docs/how-to-use-with-codex-and-copilot.md).

The default server registers 19 tools for issue research, Agile boards and sprints, change-preparation metadata, worklogs, favorite filters, dashboards, attachment metadata, and bounded issue-field and comment recovery. With `JIRA_ENABLE_WRITES=true`, it also registers five narrow tools for creation, focused updates, assignment, comments, and transitions. See [Write operations](docs/writes.md) for metadata discovery, revision checks, mentions, and uncertain outcomes. Use `list_issue_activity` for comments, worklogs, remote links, or attachment metadata. See [Restrict tool discovery](docs/setup.md#restrict-tool-discovery) for per-launch filters.

[Write acceptance evidence](docs/write-acceptance.md) records the bounded live checks, generated test issues, and transition-comment compatibility limit.

## Design documents

- [Jira capability report](docs/jira-capability-report.md) records access checked on 2 October 2026.
- [MCP implementation plan](docs/mcp-implementation-plan.md) defines the tool groups and their acceptance gates.
- [MCP architecture](docs/mcp-architecture.md) defines request limits and result contracts. Its [module ownership guide](docs/mcp-architecture.md#module-ownership) maps the source files and explains where new operations belong.
- [Architecture sketches](docs/architecture/README.md) record the domain schemas and SDK contract.
- [Implementation tasks](docs/implementation-tasks.md) tracks the planned functionality.
- [Discovery evidence](docs/jira-discovery-evidence.json) records request outcomes without issue text or account identities.

Private raw API responses remain in ignored `work/discovery/` files. The temporary Python investigation scripts are not part of the runtime.
