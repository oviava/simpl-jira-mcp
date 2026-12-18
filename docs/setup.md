# How to set up the Jira MCP server

Build the local server and pass its Jira connection settings through your MCP host.

## Requirements

- Node.js 24 or newer.
- An HTTPS URL for a self-managed Jira installation.
- A Jira personal access token with permission to read the projects and issues you need. Enabled writes still require the corresponding Jira permissions.

## Install dependencies and build

From the repository root, run:

```sh
npm ci
npm run build
```

The build creates `dist/index.js`.

## Configure the MCP host

Set `JIRA_URL` and `JIRA_KEY` in the host's environment for the server process. Keep the token in the host's secret store or environment manager. Do not commit it to this repository.

Configure the host to run Node with the absolute path to `dist/index.js`. For example:

```json
{
  "mcpServers": {
    "jira": {
      "command": "node",
      "args": ["/absolute/path/to/jira-mcp/dist/index.js"],
      "env": {
        "JIRA_URL": "https://jira.example.com/jira",
        "JIRA_ENABLE_WRITES": "false"
      }
    }
  }
}
```

The server reads `JIRA_URL` and `JIRA_KEY` from its process environment. `JIRA_URL` must use HTTPS and may include an installation path. The server sends `JIRA_KEY` only as a bearer token to that Jira host.

The runtime supports self-managed Jira Server and Data Center using platform REST v2, native wiki-text comments, and personal access token bearer authentication. Existing Agile reads use REST Agile v1.0. Jira Cloud REST v3, Cloud account-ID mentions, basic authentication, and OAuth are not supported. A different base URL does not imply support for another Jira edition.

The server does not load a local `.env` file automatically. A local launcher may use Node's `--env-file=/private/path/to/jira.env` option. Keep credentials outside the repository and out of shared client configuration.

## Enable writes only when needed

Leave `JIRA_ENABLE_WRITES` unset or set it to `false` for read-only mode. Set it to the exact string `true` to enable writes, then restart the MCP process and refresh tool discovery. Invalid values fail startup. There is one configured Jira instance per process; changing instances requires restarting with a different `JIRA_URL`.

Read-only discovery lists 19 tools. Write-enabled discovery adds `create_issue`, `update_issue`, `assign_issue`, `add_comment`, and `transition_issue`. Write operations also enforce the opt-in below the MCP registration layer, so a hidden tool or direct client call cannot bypass read-only mode. The server does not add deletion, bulk mutations, attachment uploads, worklog writes, or arbitrary HTTP tools.

Call `get_access` to inspect the effective capability, user, server version, and permissions for a project or issue. An enabled tool is not proof of Jira permission or human approval. The MCP host owns approval policy, and Jira remains authoritative for permissions and validators.

See [Write operations](writes.md) before enabling writes. In particular, do not repeat a timed-out mutation without reconciling its outcome.

## Restrict tool discovery

Tool registration is scoped to the process and its configured Jira token. Set `JIRA_TOOLSETS` to enable only the features this caller needs. Set `JIRA_ALLOWED_TOOLS` to a comma-separated allowlist of public tool names when the credential should have a narrower tool scope. An empty allowlist exposes zero tools. Configure these environment settings in the trusted launcher that supplies the token. Use a separate launch configuration for each token with a different scope. Jira checks resource permissions at call time.

Pass one quoted query argument after the script path to narrow a launch further. For example, this launch exposes only read tools from the selected toolsets.

```sh
node dist/index.js '?read_only=true&toolsets=issues,activity'
```

| Toolset          | Workflows                                                               |
| ---------------- | ----------------------------------------------------------------------- |
| `issues`         | JQL search, issue details, issue field recovery                         |
| `activity`       | Comments, worklogs, remote links, attachment metadata, comment recovery |
| `catalogs`       | Access checks, projects, fields, favourite filters, dashboards          |
| `agile`          | Boards, board issues, sprints                                           |
| `issue_metadata` | Create and edit metadata, assignable users, available transitions       |
| `writes`         | Create, update, assign, comment, transition                             |

The query intersects the configured allowlists and write opt-in. `read_only=false` leaves those settings in force. Unknown tool or toolset names and invalid query settings fail startup. Both discovery and dispatch use the resulting tool list.

## Check the architecture files

Run `npm run check:architecture` to check the source sketches, tool catalog, local links, and retained evidence. Run `npm run build` to type-check and compile the runtime.
