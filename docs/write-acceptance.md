# Write acceptance evidence

Live checks ran on 3 November 2026 against the configured self-managed Jira 10.3.26 instance, using platform REST v2 through the real stdio MCP server and the official MCP client. The user selected the SIMPL project and authorized at most one Epic, Task, Story, and Bug. No real product issues were changed.

## Generated test issues

| Type  | Issue                                                            | Relationship            |
| ----- | ---------------------------------------------------------------- | ----------------------- |
| Epic  | [SIMPL-36146](https://jira.simplprogramme.eu/browse/SIMPL-36146) | Parent test epic        |
| Task  | [SIMPL-36147](https://jira.simplprogramme.eu/browse/SIMPL-36147) | Linked to the test epic |
| Story | [SIMPL-36148](https://jira.simplprogramme.eu/browse/SIMPL-36148) | Linked to the test epic |
| Bug   | [SIMPL-36149](https://jira.simplprogramme.eu/browse/SIMPL-36149) | Linked to the test epic |

Creation used current project/type metadata, including required custom-field options and the discovered epic relationship field. All four saved issues were read back. Their summaries, descriptions, and labels identify them as disposable MCP acceptance tests.

## Live results

| Check                                       | Result                                                                                                                                                                                                                                                                         |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Read-only stdio discovery and scoped access | Passed. The original 22 read tools remained available and reported the configured instance.                                                                                                                                                                                    |
| Write-enabled discovery                     | Passed. The five additional tools had write annotations, and access reporting agreed with discovery.                                                                                                                                                                           |
| Create all four types                       | Passed. Saved IDs, keys, browse URLs, and supplied field values were confirmed.                                                                                                                                                                                                |
| Group Bug, Task, and Story under the Epic   | Passed. Each saved epic relationship was read back.                                                                                                                                                                                                                            |
| Focused update                              | Passed. A Task summary replacement preserved its description and labels.                                                                                                                                                                                                       |
| Stale update                                | Passed. An old expected timestamp returned a conflict and did not overwrite the summary.                                                                                                                                                                                       |
| Assignment and explicit unassignment        | Passed. The authenticated identity was resolved and assigned, then unassigned, with readback after each operation.                                                                                                                                                             |
| Native mention and retry reconciliation     | Passed. Standalone comment [144779](https://jira.simplprogramme.eu/browse/SIMPL-36147?focusedCommentId=144779#comment-144779) contained a native self-mention and was found through existing comment reads. The mention did not assign the issue.                              |
| Transition with fields and comment          | Passed on the Story. Caller-selected transition `911` used an explicitly selected allowed resolution `10100`. Destination status `10115` and native comment [144833](https://jira.simplprogramme.eu/browse/SIMPL-36148?focusedCommentId=144833#comment-144833) were read back. |
| Missing transition-comment effect           | Correctly reported unknown. On the Task, transition `891` reached status `10213`, but Jira did not save its optional comment. The tool did not claim confirmation or retry.                                                                                                    |

## Transition comment compatibility

The Task transition exposed no transition fields. Jira accepted the standard `update.comment` request while applying only the status change. Read-only reconciliation confirmed the status history and the missing comment. The workflow's administrative screen configuration was not inspected.

A separate transition exposing resolution metadata on the generated Story saved both the selected resolution and the native comment. This is an installation/workflow constraint, not a reason to hardcode workflow IDs or send a second comment mutation automatically. The implementation submits the standard REST v2 payload and verifies the effects.

The caller must inspect an unknown result before deciding what to do next. Neither a successful HTTP response nor metadata that omits a comment requirement proves that Jira saved the comment.

## Verification scope

Synthetic regression tests cover disabled and hidden writes, metadata paging, custom values, required fields, sparse updates, identity/assignability separation, stale state, validator feedback, saved-comment readback, mismatched effects, unknown outcomes, no automatic mutation retries, response bounds, and credential-safe failures. Modern and legacy stdio tests exercise effective discovery and write execution.

The existing strict TypeScript build runs as part of `npm test`. `npm run check:architecture` checks catalog names, documentation links, and historical sketches. The intended interactive Codex/Copilot host and Node.js 24 were not run in this session; the available runtime was Node.js 26.12.0. Attachment content-route acceptance remains outside this change.

The final integrated check passed all 65 tests and the architecture check. The real MCP process was then restarted to recheck discovery, stale-update rejection, saved epic relationships, and read-only reconciliation of the uncertain Task transition. Existing receipts prevented duplicate creation, comments, assignment, or transitions during this final check.

Implementation, repair, and fresh-context review used `gpt-6-luna` workers. The lead retained design, review acceptance, integration, and live verification. Review findings received focused regression tests; this was same-model worker review, not independent model diversity.

The organization excludes the existing environment example from access. It was not read or modified. Generic configuration is documented in [Setup](setup.md), with operational behavior in [Write operations](writes.md).

## Cleanup

After final verification, cleanup checked each issue's generated summary and label before sending one deletion request. Jira returned HTTP 403 for all four issues, consistent with the project-scoped `DELETE_ISSUES` denial. All four test issues remain under the generated Epic. No deletion tool was added to the MCP server.
