import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import assert from "node:assert/strict";
import { test } from "node:test";
import { JiraClient, JiraError, readConfig } from "../src/jira.js";
import { inputSchemas, toolInputParseOptions } from "../src/schemas.js";

type FetchHandler = (url: URL, init: RequestInit) => Promise<Response>;

function replaceFetch(handler: FetchHandler): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return handler(new URL(rawUrl), init);
  };
  return () => {
    globalThis.fetch = original;
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function client(writesEnabled = true): JiraClient {
  return new JiraClient(
    readConfig({
      JIRA_URL: "https://jira.example.com/jira",
      JIRA_KEY: "unit-test-token",
      ...(writesEnabled ? { JIRA_ENABLE_WRITES: "true" } : {}),
    }),
  );
}

const options = { signal: new AbortController().signal };
const issueKey = "SIMPL-42";
const oldUpdated = "2026-10-02T09:14:00.000+0000";
const newUpdated = "2026-10-02T09:15:00.000+0000";

function issueSnapshot(updated: string, statusId = "3", fields: Record<string, unknown> = {}): unknown {
  return {
    id: "10042",
    key: issueKey,
    fields: {
      updated,
      status: { id: statusId, name: statusId === "5" ? "Selected destination" : "In progress" },
      summary: "Current summary",
      ...fields,
    },
  };
}

function transitionFields(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    customfield_90001: {
      name: "Current field",
      required: true,
      operations: ["set"],
      allowedValues: [{ id: "701", value: "Current option" }],
    },
    ...overrides,
  };
}

function transitions(fields: Record<string, unknown> = transitionFields()): unknown {
  return {
    transitions: [
      {
        id: "31",
        name: "Caller selected transition",
        to: { id: "5", name: "Selected destination" },
        fields,
      },
    ],
  };
}

function transitionInput(overrides: Record<string, unknown> = {}): typeof inputSchemas.jira_transition_issue.Type {
  return Schema.decodeUnknownSync(
    inputSchemas.jira_transition_issue,
    toolInputParseOptions,
  )({
    issueKey,
    expectedUpdated: oldUpdated,
    transitionId: "31",
    fields: { customfield_90001: { id: "701" } },
    ...overrides,
  });
}

test("activity write inputs are bounded and transition fields default to an empty record", () => {
  assert.deepEqual(
    Schema.decodeUnknownSync(
      inputSchemas.jira_transition_issue,
      toolInputParseOptions,
    )({
      issueKey,
      expectedUpdated: oldUpdated,
      transitionId: "31",
    }).fields,
    {},
  );
  assert.equal(
    Option.isSome(
      Schema.decodeUnknownOption(
        inputSchemas.jira_add_comment,
        toolInputParseOptions,
      )({
        issueKey,
        body: "Please review",
        mentions: [{ name: "invalid]\n[~other" }],
      }),
    ),
    false,
  );
  assert.equal(
    Option.isSome(
      Schema.decodeUnknownOption(
        inputSchemas.jira_transition_issue,
        toolInputParseOptions,
      )({
        issueKey,
        expectedUpdated: oldUpdated,
        transitionId: "31",
        fields: { status: { id: "5" } },
      }),
    ),
    false,
  );
  assert.equal(
    Option.isSome(
      Schema.decodeUnknownOption(
        inputSchemas.jira_transition_issue,
        toolInputParseOptions,
      )({
        issueKey,
        expectedUpdated: oldUpdated,
        transitionId: "31",
        fields: { assignee: { name: "native-user" } },
      }),
    ),
    false,
  );
  assert.equal(
    Option.isSome(
      Schema.decodeUnknownOption(
        inputSchemas.jira_transition_issue,
        toolInputParseOptions,
      )({
        issueKey,
        expectedUpdated: oldUpdated,
        transitionId: "31",
        fields: { comment: { body: "Reserved field" } },
      }),
    ),
    false,
  );
  assert.equal(
    Option.isSome(
      Schema.decodeUnknownOption(
        inputSchemas.jira_add_comment,
        toolInputParseOptions,
      )({
        issueKey,
        body: "x".repeat(8193),
      }),
    ),
    false,
  );
});

test("mutation schemas keep nested JSON values and strip prototype keys", () => {
  const input = {
    issueKey,
    expectedUpdated: oldUpdated,
    transitionId: "31",
    fields: JSON.parse('{"__proto__":{},"customfield_90001":{"__proto__":{},"value":[null,1,"text"]}}'),
  };
  const decode = Schema.decodeUnknownSync(inputSchemas.jira_transition_issue, toolInputParseOptions);
  assert.deepEqual(decode(input).fields, { customfield_90001: { value: [null, 1, "text"] } });
  assert.throws(() => decode({ ...input, comment: { body: "A comment", extra: true } }));
  assert.throws(() => decode({ ...input, fields: { "invalid-field": 1 } }));
});

test("disabled activity writes fail before any Jira request", async () => {
  let fetchCount = 0;
  const restore = replaceFetch(async () => {
    fetchCount += 1;
    return json({});
  });
  try {
    const disabled = client(false);
    const comment = Schema.decodeUnknownSync(
      inputSchemas.jira_add_comment,
      toolInputParseOptions,
    )({ issueKey, body: "No request" });
    const transition = transitionInput();
    await assert.rejects(
      Effect.runPromise(disabled.addComment(comment, options)),
      (error) => error instanceof JiraError && error.failure.kind === "writes_disabled",
    );
    await assert.rejects(
      Effect.runPromise(disabled.transitionIssue(transition, options)),
      (error) => error instanceof JiraError && error.failure.kind === "writes_disabled",
    );
    assert.equal(fetchCount, 0);
  } finally {
    restore();
  }
});

test("comment mentions resolve exact native identities without assignability and confirm saved text", async () => {
  let assignabilityLookups = 0;
  let commentPost: Record<string, unknown> | undefined;
  let issueReads = 0;
  const body = "Please review this change.\n\n[~native-user/7]";
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname === "/jira/rest/api/2/user") {
      assert.equal(url.searchParams.get("username"), "native-user/7");
      return json({ name: "native-user/7", displayName: "Different Display Name", active: true });
    }
    if (url.pathname.endsWith("/user/assignable/search")) {
      assignabilityLookups += 1;
      return json([]);
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/comment` && init.method === "POST") {
      commentPost = JSON.parse(String(init.body)) as Record<string, unknown>;
      return json(
        { id: "903", body, created: "2026-10-02T09:14:30.000+0000", updated: "2026-10-02T09:14:30.000+0000" },
        201,
      );
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/comment/903`) {
      return json({
        id: "903",
        body,
        created: "2026-10-02T09:14:30.000+0000",
        updated: "2026-10-02T09:14:30.000+0000",
      });
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}`) {
      issueReads += 1;
      return json(issueSnapshot(issueReads === 1 ? oldUpdated : newUpdated));
    }
    return json({ errorMessages: ["unexpected request"] }, 404);
  });
  try {
    const result = await Effect.runPromise(
      client().addComment(
        Schema.decodeUnknownSync(
          inputSchemas.jira_add_comment,
          toolInputParseOptions,
        )({
          issueKey,
          body: "Please review this change.",
          mentions: [{ name: "native-user/7" }],
        }),
        options,
      ),
    );
    assert.equal(assignabilityLookups, 0);
    assert.deepEqual(commentPost, { body });
    assert.equal(result.data.operation, "add_comment");
    assert.equal(result.data.outcome, "confirmed", JSON.stringify(result.data));
    assert.equal(result.data.comment?.id, "903");
    assert.equal(result.data.comment?.body, body);
    assert.equal(result.data.comment?.created, "2026-10-02T09:14:30.000+0000");
    assert.equal(new URL(result.data.comment!.url).searchParams.get("focusedCommentId"), "903");
    assert.equal(new URL(result.data.comment!.url).hash, "#comment-903");
  } finally {
    restore();
  }
});

test("inactive mention identities and combined comment byte limits prevent a comment POST", async () => {
  let postCount = 0;
  let requestCount = 0;
  let userLookups = 0;
  const restore = replaceFetch(async (url, init) => {
    requestCount += 1;
    if (url.pathname === "/jira/rest/api/2/user") {
      userLookups += 1;
      return json({
        name: "native-user",
        displayName: userLookups === 1 ? "Inactive" : "Active",
        active: userLookups !== 1,
      });
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/comment` && init.method === "POST") {
      postCount += 1;
      return json({ id: "903" }, 201);
    }
    return json({});
  });
  try {
    await assert.rejects(
      Effect.runPromise(
        client().addComment(
          Schema.decodeUnknownSync(
            inputSchemas.jira_add_comment,
            toolInputParseOptions,
          )({
            issueKey,
            body: "Please review",
            mentions: [{ name: "native-user" }],
          }),
          options,
        ),
      ),
      (error) => error instanceof JiraError && error.failure.kind === "field_validation",
    );
    assert.equal(postCount, 0);

    await assert.rejects(
      Effect.runPromise(
        client().addComment(
          Schema.decodeUnknownSync(
            inputSchemas.jira_add_comment,
            toolInputParseOptions,
          )({
            issueKey,
            body: "x".repeat(8190),
            mentions: [{ name: "native-user" }],
          }),
          options,
        ),
      ),
      (error) =>
        error instanceof JiraError && error.failure.kind === "invalid_input" && error.failure.message.includes("8 KiB"),
    );
    assert.equal(postCount, 0);
    assert.equal(requestCount, 2);
  } finally {
    restore();
  }
});

test("a comment readback failure preserves its returned id and link as unknown", async () => {
  let issueReads = 0;
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/comment` && init.method === "POST") {
      return json({ id: "904", body: "Saved text", created: "2026-10-02T09:14:30.000+0000" }, 201);
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/comment/904`) return json({}, 404);
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}`) {
      issueReads += 1;
      return json(issueSnapshot(issueReads === 1 ? oldUpdated : newUpdated));
    }
    return json({});
  });
  try {
    const result = await Effect.runPromise(
      client().addComment(
        Schema.decodeUnknownSync(
          inputSchemas.jira_add_comment,
          toolInputParseOptions,
        )({
          issueKey,
          body: "Saved text",
        }),
        options,
      ),
    );
    assert.equal(result.data.outcome, "unknown");
    assert.equal(result.data.comment?.id, "904");
    assert.equal(result.data.comment?.url.includes("focusedCommentId=904"), true);
    assert.deepEqual(result.data.reconciliation, { action: "list_comments", issueKey });
  } finally {
    restore();
  }
});

test("a comment body change on readback remains unknown while retaining the returned id", async () => {
  let issueReads = 0;
  const restore = replaceFetch(async (url) => {
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/comment`) {
      return json({ id: "907", body: "Submitted text" }, 201);
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/comment/907`) {
      return json({ id: "907", body: "Different saved text" });
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}`) {
      issueReads += 1;
      return json(issueSnapshot(issueReads === 1 ? oldUpdated : newUpdated));
    }
    return json({});
  });
  try {
    const result = await Effect.runPromise(
      client().addComment(
        Schema.decodeUnknownSync(
          inputSchemas.jira_add_comment,
          toolInputParseOptions,
        )({
          issueKey,
          body: "Submitted text",
        }),
        options,
      ),
    );
    assert.equal(result.data.outcome, "unknown");
    assert.equal(result.data.comment?.id, "907");
    assert.equal(result.data.comment?.body, "Different saved text");
  } finally {
    restore();
  }
});

test("a lost comment POST is unknown, is not resent, and can be reconciled with a later comment page", async () => {
  let comments = [
    {
      id: "905",
      body: "Submitted once",
      author: { name: "test.user", displayName: "Test User" },
      created: "2026-10-02T09:14:30.000+0000",
      updated: "2026-10-02T09:14:30.000+0000",
    },
  ];
  let postCount = 0;
  let issueReads = 0;
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/comment` && init.method === "POST") {
      postCount += 1;
      const request = JSON.parse(String(init.body)) as { body: string };
      comments.push({
        id: "906",
        body: request.body,
        author: { name: "test.user", displayName: "Test User" },
        created: "2026-10-02T09:15:00.000+0000",
        updated: "2026-10-02T09:15:00.000+0000",
      });
      throw new Error("connection lost after server accepted the request");
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/comment` && init.method === "GET") {
      const startAt = Number(url.searchParams.get("startAt"));
      const maxResults = Number(url.searchParams.get("maxResults"));
      return json({
        startAt,
        total: comments.length,
        comments: comments.slice(startAt, startAt + maxResults),
      });
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}`) {
      issueReads += 1;
      return json(issueSnapshot(issueReads === 1 ? oldUpdated : newUpdated));
    }
    return json({});
  });
  try {
    const jira = client();
    const result = await Effect.runPromise(
      jira.addComment(
        Schema.decodeUnknownSync(
          inputSchemas.jira_add_comment,
          toolInputParseOptions,
        )({
          issueKey,
          body: "Submitted once",
        }),
        options,
      ),
    );
    assert.equal(result.data.outcome, "unknown");
    assert.equal(result.data.comment, undefined);
    assert.deepEqual(result.data.reconciliation, { action: "list_comments", issueKey });
    assert.equal(postCount, 1);
    const page = await Effect.runPromise(
      jira.listComments(
        Schema.decodeUnknownSync(
          inputSchemas.jira_list_comments,
          toolInputParseOptions,
        )({
          issueKey,
          startAt: 1,
          maxResults: 1,
        }),
        options,
      ),
    );
    assert.equal(page.data.items[0]?.id, "906");
    assert.equal(page.data.items[0]?.body, "Submitted once");
    assert.equal(postCount, 1);
  } finally {
    restore();
  }
});

test("transition uses raw current metadata, one selected ID, and a natively encoded optional comment", async () => {
  const seen: string[] = [];
  let transitionPosted = false;
  let issueReads = 0;
  let comments = [{ id: "910", body: "An older note" }];
  const commentBody = "Transition note";
  const restore = replaceFetch(async (url, init) => {
    seen.push(`${init.method ?? "GET"} ${url.pathname}${url.search}`);
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "GET") {
      assert.equal(url.searchParams.get("expand"), "transitions.fields");
      return json(transitions());
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/comment` && init.method === "GET") {
      return json({
        startAt: Number(url.searchParams.get("startAt")),
        total: comments.length,
        comments: comments.slice(Number(url.searchParams.get("startAt"))),
      });
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}` && init.method === "GET") {
      issueReads += 1;
      return json(
        issueSnapshot(
          transitionPosted && issueReads > 2 ? newUpdated : oldUpdated,
          transitionPosted && issueReads > 2 ? "5" : "3",
          {
            customfield_90001:
              transitionPosted && issueReads > 2
                ? { id: "701", value: "Current option", self: "https://jira.example.com/option/701" }
                : { id: "700" },
          },
        ),
      );
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "POST") {
      const request = JSON.parse(String(init.body)) as Record<string, unknown>;
      assert.deepEqual(request, {
        transition: { id: "31" },
        fields: { customfield_90001: { id: "701" } },
        update: { comment: [{ add: { body: commentBody } }] },
      });
      assert.equal("status" in (request.fields as Record<string, unknown>), false);
      transitionPosted = true;
      comments = [...comments, { id: "911", body: commentBody }];
      return new Response(null, { status: 204 });
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/comment/911`) {
      return json({ id: "911", body: commentBody, created: "2026-10-02T09:15:00.000+0000" });
    }
    return json({ errorMessages: ["unexpected request"] }, 404);
  });
  try {
    const result = await Effect.runPromise(
      client().transitionIssue(
        transitionInput({
          comment: { body: commentBody },
        }),
        options,
      ),
    );
    assert.equal(seen[0]?.startsWith(`GET /jira/rest/api/2/issue/${issueKey}/transitions?`), true);
    assert.equal(result.data.outcome, "confirmed", JSON.stringify(result.data));
    assert.equal(result.data.operation, "transition_issue");
    assert.equal(result.data.transitionId, "31");
    assert.deepEqual(result.data.destinationStatus, { id: "5", name: "Selected destination" });
    assert.equal(result.data.after?.status?.id, "5");
    assert.deepEqual(result.data.changedFields, ["status", "customfield_90001", "comment"]);
    assert.equal(result.data.comment?.id, "911");
    assert.equal(
      seen.filter((item) => item.startsWith(`POST /jira/rest/api/2/issue/${issueKey}/transitions`)).length,
      1,
    );
  } finally {
    restore();
  }
});

test("a transition with the destination but mismatched requested fields remains unknown", async () => {
  let issueReads = 0;
  let posted = false;
  let postCount = 0;
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "GET") {
      return json(transitions());
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}`) {
      issueReads += 1;
      const after = posted && issueReads > 2;
      return json(
        issueSnapshot(after ? newUpdated : oldUpdated, after ? "5" : "3", {
          customfield_90001: { id: after ? "700" : "699" },
        }),
      );
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "POST") {
      postCount += 1;
      posted = true;
      return new Response(null, { status: 204 });
    }
    return json({});
  });
  try {
    const result = await Effect.runPromise(client().transitionIssue(transitionInput(), options));
    assert.equal(postCount, 1);
    assert.equal(result.data.outcome, "unknown");
    assert.equal(result.data.after?.status?.id, "5");
    const observedField = Object.entries(result.data.after?.fields ?? {}).find(
      ([id]) => id === "customfield_90001",
    )?.[1] as { id?: string } | undefined;
    assert.equal(observedField?.id, "700");
    assert.match(result.data.message ?? "", /requested transition fields could not be confirmed/);
    assert.deepEqual(result.data.reconciliation, { action: "read_issue", issueKey });
  } finally {
    restore();
  }
});

test("a uniquely observed transition comment retains its id and link when direct readback returns 503", async () => {
  const body = "New transition note";
  let issueReads = 0;
  let posted = false;
  const comments = [{ id: "940", body: "Older note" }];
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "GET") {
      return json(transitions({}));
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/comment` && init.method === "GET") {
      const startAt = Number(url.searchParams.get("startAt"));
      return json({ startAt, total: comments.length, comments: comments.slice(startAt) });
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}`) {
      issueReads += 1;
      const after = posted && issueReads > 2;
      return json(issueSnapshot(after ? newUpdated : oldUpdated, after ? "5" : "3"));
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "POST") {
      posted = true;
      comments.push({ id: "941", body });
      return new Response(null, { status: 204 });
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/comment/941`) {
      return json({ errorMessages: ["temporarily unavailable"] }, 503);
    }
    return json({});
  });
  try {
    const result = await Effect.runPromise(
      client().transitionIssue(
        transitionInput({
          fields: {},
          comment: { body },
        }),
        options,
      ),
    );
    assert.equal(result.data.outcome, "unknown");
    assert.equal(result.data.after?.status?.id, "5");
    assert.equal(result.data.comment?.id, "941");
    assert.equal(result.data.comment?.body, body);
    assert.equal(new URL(result.data.comment!.url).searchParams.get("focusedCommentId"), "941");
    assert.equal(new URL(result.data.comment!.url).hash, "#comment-941");
    assert.deepEqual(result.data.reconciliation, { action: "list_comments", issueKey });
  } finally {
    restore();
  }
});

test("required transition fields may use existing values but missing or disallowed values are rejected", async () => {
  let postCount = 0;
  let issueReads = 0;
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "GET") {
      return json(transitions(transitionFields()));
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}`) {
      issueReads += 1;
      return json(
        issueSnapshot(oldUpdated, issueReads > 2 ? "5" : "3", {
          customfield_90001: { id: "701" },
        }),
      );
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "POST") {
      postCount += 1;
      const request = JSON.parse(String(init.body)) as Record<string, unknown>;
      assert.equal("fields" in request, false);
      return new Response(null, { status: 204 });
    }
    return json({});
  });
  try {
    const result = await Effect.runPromise(client().transitionIssue(transitionInput({ fields: {} }), options));
    assert.equal(result.data.outcome, "confirmed");
    assert.equal(postCount, 1);
  } finally {
    restore();
  }

  let invalidPostCount = 0;
  let existingValue: unknown = { id: "700" };
  const invalidRestore = replaceFetch(async (url, init) => {
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "GET") {
      return json(transitions());
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}`) {
      return json(issueSnapshot(oldUpdated, "3", { customfield_90001: existingValue }));
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "POST") {
      invalidPostCount += 1;
      return new Response(null, { status: 204 });
    }
    return json({});
  });
  try {
    await assert.rejects(
      Effect.runPromise(
        client().transitionIssue(
          transitionInput({
            fields: { customfield_90001: { id: "not-current" } },
          }),
          options,
        ),
      ),
      (error) =>
        error instanceof JiraError &&
        error.failure.kind === "field_validation" &&
        error.failure.source === "local_preflight",
    );
    assert.equal(invalidPostCount, 0);

    existingValue = null;
    await assert.rejects(
      Effect.runPromise(client().transitionIssue(transitionInput({ fields: {} }), options)),
      (error) =>
        error instanceof JiraError &&
        error.failure.kind === "field_validation" &&
        error.failure.source === "local_preflight",
    );
    assert.equal(invalidPostCount, 0);
  } finally {
    invalidRestore();
  }
});

test("unavailable transitions and stale revisions send no mutation", async () => {
  let postCount = 0;
  let transitionsAvailable = false;
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "GET") {
      return json(transitionsAvailable ? transitions() : { transitions: [] });
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}`) {
      return json(issueSnapshot(newUpdated, "3", { customfield_90001: { id: "700" } }));
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "POST") {
      postCount += 1;
      return new Response(null, { status: 204 });
    }
    return json({});
  });
  try {
    await assert.rejects(
      Effect.runPromise(client().transitionIssue(transitionInput(), options)),
      (error) => error instanceof JiraError && error.failure.kind === "transition_unavailable",
    );
    transitionsAvailable = true;
    await assert.rejects(
      Effect.runPromise(client().transitionIssue(transitionInput(), options)),
      (error) => error instanceof JiraError && error.failure.kind === "conflict",
    );
    assert.equal(postCount, 0);
  } finally {
    restore();
  }
});

test("the immediate pre-transition revision recheck blocks a newly stale request", async () => {
  let issueReads = 0;
  let postCount = 0;
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "GET") {
      return json(transitions());
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}`) {
      issueReads += 1;
      return json(
        issueSnapshot(issueReads === 1 ? oldUpdated : newUpdated, "3", {
          customfield_90001: { id: "700" },
        }),
      );
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "POST") {
      postCount += 1;
      return new Response(null, { status: 204 });
    }
    return json({});
  });
  try {
    await assert.rejects(
      Effect.runPromise(client().transitionIssue(transitionInput(), options)),
      (error) => error instanceof JiraError && error.failure.kind === "conflict",
    );
    assert.equal(issueReads, 2);
    assert.equal(postCount, 0);
  } finally {
    restore();
  }
});

test("server transition validators remain visible when optional comment metadata is absent", async () => {
  let postCount = 0;
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "GET") {
      return json(transitions({}));
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/comment` && init.method === "GET") {
      return json({ startAt: 0, total: 0, comments: [] });
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}`) {
      return json(issueSnapshot(oldUpdated, "3"));
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "POST") {
      postCount += 1;
      return json(
        {
          errorMessages: ["Add a comment to explain this transition."],
          errors: { comment: "A comment is required." },
        },
        400,
      );
    }
    return json({});
  });
  try {
    await assert.rejects(
      Effect.runPromise(
        client().transitionIssue(
          transitionInput({
            fields: {},
            comment: { body: "Transition note" },
          }),
          options,
        ),
      ),
      (error) =>
        error instanceof JiraError &&
        error.failure.kind === "field_validation" &&
        error.failure.source === "server" &&
        error.failure.fieldErrors?.comment === "A comment is required." &&
        error.failure.messages?.[0] === "Add a comment to explain this transition.",
    );
    assert.equal(postCount, 1);
  } finally {
    restore();
  }
});

test("required comment metadata is satisfied only by this request's optional comment", async () => {
  const commentBody = "New transition comment";
  let issueReads = 0;
  let posted = false;
  const comments = [{ id: "930", body: "Old issue comment" }];
  const requiredCommentTransitionFields = {
    comment: { name: "Comment", required: true, operations: ["add"], allowedValues: [] },
  };
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "GET") {
      return json(transitions(requiredCommentTransitionFields));
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/comment` && init.method === "GET") {
      const startAt = Number(url.searchParams.get("startAt"));
      return json({ startAt, total: comments.length, comments: comments.slice(startAt) });
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}`) {
      issueReads += 1;
      const issueComments = comments.map(({ id, body }) => ({ id, body }));
      return json(
        issueSnapshot(posted && issueReads > 2 ? newUpdated : oldUpdated, posted && issueReads > 2 ? "5" : "3", {
          comment: { comments: issueComments, maxResults: issueComments.length, total: issueComments.length },
        }),
      );
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "POST") {
      const request = JSON.parse(String(init.body)) as Record<string, unknown>;
      assert.deepEqual(request, {
        transition: { id: "31" },
        update: { comment: [{ add: { body: commentBody } }] },
      });
      posted = true;
      comments.push({ id: "931", body: commentBody });
      return new Response(null, { status: 204 });
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/comment/931`) {
      return json({ id: "931", body: commentBody });
    }
    return json({});
  });
  try {
    const result = await Effect.runPromise(
      client().transitionIssue(
        transitionInput({
          fields: {},
          comment: { body: commentBody },
        }),
        options,
      ),
    );
    assert.equal(result.data.outcome, "confirmed");
    assert.equal(result.data.comment?.id, "931");
    assert.equal(posted, true);
  } finally {
    restore();
  }

  let postCount = 0;
  let issueReadsWithoutComment = 0;
  const omittedRestore = replaceFetch(async (url, init) => {
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "GET") {
      return json(transitions(requiredCommentTransitionFields));
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}`) {
      issueReadsWithoutComment += 1;
      return json(
        issueSnapshot(oldUpdated, "3", {
          comment: { comments: [{ id: "932", body: "Old issue comment" }], maxResults: 1, total: 1 },
        }),
      );
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "POST") {
      postCount += 1;
      return new Response(null, { status: 204 });
    }
    return json({});
  });
  try {
    await assert.rejects(
      Effect.runPromise(client().transitionIssue(transitionInput({ fields: {} }), options)),
      (error) =>
        error instanceof JiraError &&
        error.failure.kind === "field_validation" &&
        error.failure.source === "local_preflight" &&
        error.failure.fieldErrors?.comment === "A new comment is required for this transition.",
    );
    assert.equal(issueReadsWithoutComment, 1);
    assert.equal(postCount, 0);
  } finally {
    omittedRestore();
  }
});

test("transition status mismatches and lost POST outcomes remain unknown with observed state", async () => {
  let postMode: "mismatch" | "lost" = "mismatch";
  let postCount = 0;
  let issueReads = 0;
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "GET") {
      return json(transitions({}));
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}`) {
      issueReads += 1;
      const after = issueReads > 2;
      return json(issueSnapshot(after ? newUpdated : oldUpdated, "3"));
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "POST") {
      postCount += 1;
      if (postMode === "lost") throw new Error("connection lost");
      return new Response(null, { status: 204 });
    }
    return json({});
  });
  try {
    const jira = client();
    const mismatch = await Effect.runPromise(jira.transitionIssue(transitionInput({ fields: {} }), options));
    assert.equal(mismatch.data.outcome, "unknown");
    assert.equal(mismatch.data.transitionId, "31");
    assert.equal(mismatch.data.after?.status?.id, "3");

    postMode = "lost";
    issueReads = 0;
    const lost = await Effect.runPromise(jira.transitionIssue(transitionInput({ fields: {} }), options));
    assert.equal(lost.data.outcome, "unknown");
    assert.equal(lost.data.transitionId, "31");
    assert.equal(lost.data.after?.status?.id, "3");
    assert.equal(postCount, 2);
  } finally {
    restore();
  }
});

test("a transition POST timeout after dispatch returns an unknown mutation receipt", async () => {
  const controller = new AbortController();
  let postCount = 0;
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "GET") {
      return json(transitions({}));
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}`) {
      return json(issueSnapshot(oldUpdated, "3"));
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "POST") {
      postCount += 1;
      setTimeout(() => controller.abort(), 5);
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      });
    }
    return json({});
  });
  try {
    const result = await Effect.runPromise(
      client().transitionIssue(transitionInput({ fields: {} }), { signal: controller.signal }),
    );
    assert.equal(result.data.outcome, "unknown");
    assert.equal(result.data.transitionId, "31");
    assert.equal(result.data.after, null);
    assert.equal(postCount, 1);
  } finally {
    restore();
  }
});

test("an older identical comment is not attributed to a transition", async () => {
  const body = "Same text";
  let issueReads = 0;
  let commentReads = 0;
  let postCount = 0;
  const existing = [{ id: "920", body }];
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "GET") {
      return json(transitions({}));
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/comment` && init.method === "GET") {
      commentReads += 1;
      return json({ startAt: 0, total: 1, comments: existing });
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}`) {
      issueReads += 1;
      return json(issueSnapshot(issueReads > 2 ? newUpdated : oldUpdated, issueReads > 2 ? "5" : "3"));
    }
    if (url.pathname === `/jira/rest/api/2/issue/${issueKey}/transitions` && init.method === "POST") {
      postCount += 1;
      return new Response(null, { status: 204 });
    }
    return json({});
  });
  try {
    const result = await Effect.runPromise(
      client().transitionIssue(
        transitionInput({
          fields: {},
          comment: { body },
        }),
        options,
      ),
    );
    assert.equal(postCount, 1);
    assert.equal(commentReads, 2);
    assert.equal(result.data.after?.status?.id, "5");
    assert.equal(result.data.outcome, "unknown");
    assert.equal(result.data.comment, undefined);
    assert.equal(result.data.reconciliation?.action, "list_comments");
  } finally {
    restore();
  }
});
