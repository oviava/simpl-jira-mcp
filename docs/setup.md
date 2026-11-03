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

Read-only discovery lists 22 tools. Write-enabled discovery adds `jira_create_issue`, `jira_update_issue`, `jira_assign_issue`, `jira_add_comment`, and `jira_transition_issue`. Write operations also enforce the opt-in below the MCP registration layer, so a hidden tool or direct client call cannot bypass read-only mode. The server does not add deletion, bulk mutations, attachment uploads, worklog writes, or arbitrary HTTP tools.

Call `jira_get_access` to inspect the configured instance, effective capability, user, server version, and permissions for a project or issue. An enabled tool is not proof of Jira permission or human approval. The MCP host owns approval policy, and Jira remains authoritative for permissions and validators.

See [Write operations](writes.md) before enabling writes. In particular, do not repeat a timed-out mutation without reconciling its outcome.

## Check the architecture files

Run `npm run check:architecture` to check the source sketches, tool catalog, local links, and retained evidence. Run `npm run build` to type-check and compile the runtime.
