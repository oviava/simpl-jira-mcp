# Write operations

Writes are off by default. Set `JIRA_ENABLE_WRITES=true` in the server process environment to advertise and execute the five write tools. Restart the process and refresh discovery after changing the flag. The configured HTTPS `JIRA_URL`, including its installation path, scopes every operation. `JIRA_KEY` is a personal access token sent as a bearer token only to that instance, without following redirects.

The supported target is self-managed Jira Server or Data Center with platform REST v2 and native wiki-text comments. Jira Cloud REST v3 and account-ID mention documents are not supported. Jira permissions and workflow validators still decide whether a request succeeds.

## Discover before submitting

Use the existing research tools rather than copying IDs from another installation:

- `get_access` reports the effective write capability, authenticated user, server version, and permissions for the requested scope.
- `get_create_metadata` lists current issue types, then required fields, schemas, allowed values, and any server-reported defaults for a project and issue type. Follow every metadata page.
- `get_edit_metadata` reports the fields currently editable on a particular issue.
- `find_assignable_users` searches identities assignable in the target project or issue. An identity is not a display name.
- `list_transitions` reports transitions currently available to the authenticated user for that issue, their destination statuses, and transition field metadata.

Callers supply explicit fields using the current Jira field IDs and wire values from metadata. Standard and custom fields use the same path. Team, sprint, epic relationship, and other custom fields are supported when the installation exposes them in the applicable metadata and accepts their values. The server does not choose field mappings or infer options from display names.

Metadata is a preflight aid, not a promise of acceptance. Validators may require fields or comments that metadata omitted. Server validation feedback remains available to the caller.

Some self-managed workflows accept a transition request but ignore its optional comment. This occurred in live acceptance on a transition that exposed no field metadata. The tool verifies both effects and reports an unknown outcome if the selected status is observed but the comment cannot be established. It never silently posts a second comment. Live examples and the acceptance scope are in [Write acceptance evidence](write-acceptance.md).

## Narrow tools

| Tool               | Purpose                                                                                                                 |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `create_issue`     | Create one caller-selected issue type with explicit fields. Return its saved ID, key, and browse URL.                   |
| `update_issue`     | Replace only the explicitly requested editable fields. Do not send unrelated values.                                    |
| `assign_issue`     | Assign a resolved, assignable identity, or explicitly unassign.                                                         |
| `add_comment`      | Save a bounded native comment with optional real mentions and read it back.                                             |
| `transition_issue` | Execute one caller-selected available transition, with its fields and optional comment, then read the resulting status. |

Use assignment for assignee changes and transitions for status changes, not ordinary field updates. Mentioning someone does not assign the issue. Native self-managed mentions use the resolved login identity in `[~username]`, not the display name. Mention lookup and assignability are separate checks.

Creation can include `fields.assignee` as `{ "name": "native-login" }` or explicit `null` when the current metadata allows it. The server verifies project-scoped assignability for a supplied user. Later assignment uses issue-scoped assignability.

The caller owns workflow choices. The MCP server never chooses transition routes, chains transitions, interprets status names as business policy, or selects a default resolution.

## Revision checks and results

Read the issue immediately before planning a change. Updates, assignment, and transitions require the observed `updated` value as `expectedUpdated`. The operation fetches fresh metadata and rechecks the issue before dispatch. A mismatch returns a conflict rather than silently proceeding.

This timestamp check is not an atomic server-side compare-and-swap. Another actor can change the issue between the check and the write. Readback records the observed state; it does not prove that no concurrent update happened.

Mutation results identify the configured instance, operation, issue, requested fields, observed before and after values, timestamps, and saved issue or comment IDs when known. Results are bounded and omit unrelated issue data. A local validation result is not a server-confirmed mutation.

Large snapshot values use an explicit `truncated` marker rather than returning a full field. Recover the selected field through `get_issue` or the bounded `read_issue_field` windows. The receipt and saved identifiers remain available even when a snapshot value needs a separate read. If the receipt itself cannot fit within the MCP response limit of 64 KiB, the tool returns a bounded `response_too_large` error with the operation, known outcome, and available bounded identifiers. `outcome: confirmed` means the mutation succeeded despite the delivery error; do not repeat it. `outcome: unknown` requires reconciliation before any retry.

## Retry and reconciliation

The transport never automatically retries a mutation. A timeout, connection loss, cancellation after dispatch, malformed success response, or failed readback may leave the outcome unknown. A server may have applied the request even when the caller did not receive confirmation.

Do not treat an unknown outcome as a failed write and immediately resubmit:

1. Read the issue and its selected fields with `get_issue`. Request changelog data when useful, and respect its reported completeness.
2. Read a known comment ID with `read_comment`. To locate a comment whose response was lost, page through `list_issue_activity` with `kind: "comments"` and compare the saved body, author, and creation time with the original submission.
3. For an uncertain create, search using the original project, issue type, summary, and submission time. Use a caller-chosen unique label or text marker if reliable correlation matters.
4. Decide whether the observed state establishes success before attempting another mutation.

No persistent retry ledger, idempotency guarantee, multi-step delivery state, or handoff policy is implemented here. Those belong to the consuming agent or skill.

Failures distinguish disabled writes, authentication or permission denial, stale state, unavailable transitions, field validation, and unknown outcomes. Validation feedback is bounded and credentials are excluded from errors.
