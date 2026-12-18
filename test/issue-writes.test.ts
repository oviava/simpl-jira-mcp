import * as Effect from "effect/Effect";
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
const issueKey = "SIMPL-42" as const;
const oldUpdated = "2026-10-02T09:14:00.000+0000";
const newUpdated = "2026-10-02T09:15:00.000+0000";

function metadataFixture() {
  const types = Array.from({ length: 101 }, (_value, index) => ({
    id: String(10000 + index),
    name: `Type ${index}`,
  }));
  types[100] = { id: "10101", name: "Current type" };
  const fields = Array.from({ length: 101 }, (_value, index) => ({
    fieldId: `customfield_${90000 + index}`,
    name: `Current field ${index}`,
    required: false,
    schema: { type: index === 1 ? "array" : "string" },
    operations: ["set"],
    allowedValues:
      index === 0 ? [{ id: "blue", value: "Blue" }] : index === 1 ? [{ id: "701", name: "Current sprint" }] : [],
  }));
  fields.unshift({
    fieldId: "summary",
    name: "Summary",
    required: true,
    schema: { type: "string" },
    operations: ["set"],
    allowedValues: [],
  });
  return { types, fields };
}

function page(values: unknown[], url: URL, mismatchOffset = false): Response {
  const startAt = Number(url.searchParams.get("startAt"));
  const maxResults = Number(url.searchParams.get("maxResults"));
  const pageValues = values.slice(startAt, startAt + maxResults);
  const responseStartAt = mismatchOffset && startAt > 0 ? startAt - 1 : startAt;
  return json({
    startAt: responseStartAt,
    total: values.length,
    isLast: startAt + pageValues.length >= values.length,
    values: pageValues,
  });
}

function snapshot(key: string, updated: string, fields: Record<string, unknown> = {}): unknown {
  return {
    id: "10042",
    key,
    fields: {
      updated,
      status: { id: "3", name: "In progress" },
      summary: "Current summary",
      assignee: null,
      ...fields,
    },
  };
}

test("disabled direct writes fail before any Jira request", async () => {
  let fetchCount = 0;
  const restore = replaceFetch(async () => {
    fetchCount += 1;
    return json({});
  });
  try {
    const disabled = client(false);
    const create = Schema.decodeUnknownSync(
      inputSchemas.jira_create_issue,
      toolInputParseOptions,
    )({
      projectKey: "SIMPL",
      issueTypeId: "10101",
      fields: { summary: "New" },
    });
    const update = Schema.decodeUnknownSync(
      inputSchemas.jira_update_issue,
      toolInputParseOptions,
    )({
      issueKey,
      expectedUpdated: oldUpdated,
      fields: { summary: "New" },
    });
    const assign = Schema.decodeUnknownSync(
      inputSchemas.jira_assign_issue,
      toolInputParseOptions,
    )({
      issueKey,
      expectedUpdated: oldUpdated,
      assignee: null,
    });
    for (const operation of [
      () => Effect.runPromise(disabled.createIssue(create, options)),
      () => Effect.runPromise(disabled.updateIssue(update, options)),
      () => Effect.runPromise(disabled.assignIssue(assign, options)),
    ]) {
      await assert.rejects(
        operation,
        (error) => error instanceof JiraError && error.failure.kind === "writes_disabled",
      );
    }
    assert.equal(fetchCount, 0);
  } finally {
    restore();
  }
});

test("create validates complete paginated project/type metadata and confirms saved custom fields", async () => {
  const { types, fields } = metadataFixture();
  const requestedPages: Array<{ path: string; startAt: number }> = [];
  let createdBody: Record<string, unknown> | undefined;
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname.endsWith("/issue/createmeta/SIMPL/issuetypes")) {
      requestedPages.push({ path: "types", startAt: Number(url.searchParams.get("startAt")) });
      return page(types, url);
    }
    if (url.pathname.endsWith("/issue/createmeta/SIMPL/issuetypes/10101")) {
      requestedPages.push({ path: "fields", startAt: Number(url.searchParams.get("startAt")) });
      return page(fields, url);
    }
    if (url.pathname === "/jira/rest/api/2/issue" && init.method === "POST") {
      createdBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return json({ id: "10042", key: issueKey }, 201);
    }
    if (url.pathname.endsWith(`/issue/${issueKey}`) && init.method === "GET") {
      const requested = url.searchParams.get("fields")?.split(",") ?? [];
      assert.deepEqual(requested, ["updated", "status", "summary", "customfield_90000", "customfield_90001"]);
      return json(
        snapshot(issueKey, newUpdated, {
          summary: "Created issue",
          customfield_90000: { id: "blue", value: "Blue" },
          customfield_90001: { id: "701", name: "Current sprint" },
        }),
      );
    }
    return json({ errorMessages: ["unexpected request"] }, 404);
  });
  try {
    const result = await Effect.runPromise(
      client().createIssue(
        Schema.decodeUnknownSync(
          inputSchemas.jira_create_issue,
          toolInputParseOptions,
        )({
          projectKey: "SIMPL",
          issueTypeId: "10101",
          fields: {
            summary: "Created issue",
            customfield_90000: { id: "blue" },
            customfield_90001: 701,
          },
        }),
        options,
      ),
    );
    assert.deepEqual(requestedPages, [
      { path: "types", startAt: 0 },
      { path: "types", startAt: 100 },
      { path: "fields", startAt: 0 },
      { path: "fields", startAt: 100 },
    ]);
    assert.deepEqual(createdBody, {
      fields: {
        project: { key: "SIMPL" },
        issuetype: { id: "10101" },
        summary: "Created issue",
        customfield_90000: { id: "blue" },
        customfield_90001: 701,
      },
    });
    assert.equal(result.data.outcome, "confirmed");
    assert.equal(result.data.issueKey, issueKey);
    assert.equal(result.data.issueId, "10042");
    assert.equal(result.data.browseUrl, `https://jira.example.com/jira/browse/${issueKey}`);
    assert.deepEqual(result.data.after?.fields, {
      summary: "Created issue",
      customfield_90000: { id: "blue", value: "Blue" },
      customfield_90001: { id: "701", name: "Current sprint" },
    });
  } finally {
    restore();
  }
});

test("create resolves required assignee and verifies project-scoped assignability before POST", async () => {
  const types = [{ id: "10101", name: "Current type" }];
  const fields = [
    { fieldId: "summary", name: "Summary", required: true, operations: ["set"], allowedValues: [] },
    { fieldId: "assignee", name: "Assignee", required: true, operations: ["set"], allowedValues: "unknown" },
  ];
  const requests: string[] = [];
  let projectAssignable = true;
  let writeCount = 0;
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname.endsWith("/issue/createmeta/SIMPL/issuetypes")) return page(types, url);
    if (url.pathname.endsWith("/issue/createmeta/SIMPL/issuetypes/10101")) return page(fields, url);
    if (url.pathname.endsWith("/user")) {
      requests.push("resolve");
      assert.equal(url.searchParams.get("username"), "native-user/7");
      return json({ name: "native-user/7", active: true });
    }
    if (url.pathname.endsWith("/user/assignable/search")) {
      requests.push("project-assignability");
      assert.equal(url.searchParams.get("project"), "SIMPL");
      assert.equal(url.searchParams.get("username"), "native-user/7");
      assert.equal(url.searchParams.has("issueKey"), false);
      return json(projectAssignable ? [{ name: "native-user/7", active: true }] : []);
    }
    if (url.pathname === "/jira/rest/api/2/issue" && init.method === "POST") {
      requests.push("create");
      writeCount += 1;
      const body = JSON.parse(String(init.body)) as { fields: Record<string, unknown> };
      assert.deepEqual(body.fields.assignee, { name: "native-user/7" });
      return json({ id: "10042", key: issueKey }, 201);
    }
    if (url.pathname.endsWith(`/issue/${issueKey}`) && init.method === "GET") {
      requests.push("readback");
      return json(
        snapshot(issueKey, newUpdated, {
          summary: "New issue",
          assignee: { name: "native-user/7", displayName: "Example Person" },
        }),
      );
    }
    return json({}, 404);
  });
  try {
    const jira = client();
    const input = Schema.decodeUnknownSync(
      inputSchemas.jira_create_issue,
      toolInputParseOptions,
    )({
      projectKey: "SIMPL",
      issueTypeId: "10101",
      fields: { summary: "New issue", assignee: { name: "native-user/7" } },
    });
    const result = await Effect.runPromise(jira.createIssue(input, options));
    assert.equal(result.data.outcome, "confirmed");
    assert.deepEqual(requests, ["resolve", "project-assignability", "create", "readback"]);

    projectAssignable = false;
    await assert.rejects(
      Effect.runPromise(jira.createIssue(input, options)),
      (error) =>
        error instanceof JiraError &&
        error.failure.kind === "field_validation" &&
        error.failure.source === "local_preflight",
    );
    assert.equal(writeCount, 1);
  } finally {
    restore();
  }
});

test("create rejects missing required fields, unknown options, and incomplete metadata before POST", async () => {
  const { types, fields } = metadataFixture();
  let writeCount = 0;
  let mismatchPaging = false;
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname.endsWith("/issue/createmeta/SIMPL/issuetypes")) return page(types, url);
    if (url.pathname.endsWith("/issue/createmeta/SIMPL/issuetypes/10101")) {
      return page(fields, url, mismatchPaging);
    }
    if (url.pathname.endsWith("/issue") && init.method === "POST") {
      writeCount += 1;
      return json({ id: "10042", key: issueKey }, 201);
    }
    return json({}, 404);
  });
  try {
    const jira = client();
    const missingRequired = Schema.decodeUnknownSync(
      inputSchemas.jira_create_issue,
      toolInputParseOptions,
    )({
      projectKey: "SIMPL",
      issueTypeId: "10101",
      fields: {},
    });
    await assert.rejects(
      Effect.runPromise(jira.createIssue(missingRequired, options)),
      (error) =>
        error instanceof JiraError &&
        error.failure.kind === "field_validation" &&
        error.failure.source === "local_preflight",
    );

    const badOption = Schema.decodeUnknownSync(
      inputSchemas.jira_create_issue,
      toolInputParseOptions,
    )({
      projectKey: "SIMPL",
      issueTypeId: "10101",
      fields: { summary: "New", customfield_90000: { id: "not-current" } },
    });
    await assert.rejects(
      Effect.runPromise(jira.createIssue(badOption, options)),
      (error) => error instanceof JiraError && error.failure.kind === "field_validation",
    );

    mismatchPaging = true;
    const completeInput = Schema.decodeUnknownSync(
      inputSchemas.jira_create_issue,
      toolInputParseOptions,
    )({
      projectKey: "SIMPL",
      issueTypeId: "10101",
      fields: { summary: "New" },
    });
    await assert.rejects(
      Effect.runPromise(jira.createIssue(completeInput, options)),
      (error) => error instanceof JiraError && error.failure.kind === "unexpected_response",
    );
    assert.equal(writeCount, 0);
  } finally {
    restore();
  }
});

test("required metadata errors are capped and direct callers to the paged create metadata", async () => {
  const types = [{ id: "10101", name: "Current type" }];
  const fields = Array.from({ length: 2_000 }, (_value, index) => ({
    fieldId: `customfield_${index + 1}`,
    name: `Required field ${index + 1}`,
    required: true,
    schema: { type: "string" },
    operations: ["set"],
    allowedValues: [],
  }));
  let writeCount = 0;
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname.endsWith("/issue/createmeta/SIMPL/issuetypes")) return page(types, url);
    if (url.pathname.endsWith("/issue/createmeta/SIMPL/issuetypes/10101")) return page(fields, url);
    if (url.pathname.endsWith("/issue") && init.method === "POST") {
      writeCount += 1;
      return json({ id: "10042", key: issueKey }, 201);
    }
    return json({}, 404);
  });
  try {
    await assert.rejects(
      Effect.runPromise(
        client().createIssue(
          Schema.decodeUnknownSync(
            inputSchemas.jira_create_issue,
            toolInputParseOptions,
          )({
            projectKey: "SIMPL",
            issueTypeId: "10101",
            fields: {},
          }),
          options,
        ),
      ),
      (error) =>
        error instanceof JiraError &&
        error.failure.kind === "field_validation" &&
        error.failure.source === "local_preflight" &&
        Object.keys(error.failure.fieldErrors ?? {}).length === 40 &&
        error.failure.messages?.[0]?.includes("page through current create metadata") &&
        Buffer.byteLength(JSON.stringify(error.failure), "utf8") < 256 * 1024,
    );
    assert.equal(writeCount, 0);
  } finally {
    restore();
  }
});

test("updates use edit metadata, check revision, and send only requested fields", async () => {
  let updateBody: unknown;
  let issueReads = 0;
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname.endsWith(`/issue/${issueKey}/editmeta`)) {
      return json({
        fields: {
          summary: { required: true, operations: ["set"], allowedValues: [] },
          customfield_90000: { required: false, operations: ["set"], allowedValues: [] },
          status: { required: false, operations: ["set"], allowedValues: [] },
        },
      });
    }
    if (url.pathname.endsWith(`/issue/${issueKey}`) && init.method === "GET") {
      issueReads += 1;
      return json(
        snapshot(issueKey, issueReads === 1 ? oldUpdated : newUpdated, {
          summary: issueReads === 1 ? "Current summary" : "Only this changed",
        }),
      );
    }
    if (url.pathname.endsWith(`/issue/${issueKey}`) && init.method === "PUT") {
      updateBody = JSON.parse(String(init.body));
      return new Response(null, { status: 204 });
    }
    return json({}, 404);
  });
  try {
    const result = await Effect.runPromise(
      client().updateIssue(
        Schema.decodeUnknownSync(
          inputSchemas.jira_update_issue,
          toolInputParseOptions,
        )({
          issueKey,
          expectedUpdated: oldUpdated,
          fields: { summary: "Only this changed" },
        }),
        options,
      ),
    );
    assert.deepEqual(updateBody, { fields: { summary: "Only this changed" } });
    assert.equal(result.data.outcome, "confirmed");
    assert.equal(result.data.concurrency, "preflight_only");
    assert.deepEqual(result.data.before?.fields, { summary: "Current summary" });
    assert.deepEqual(result.data.after?.fields, { summary: "Only this changed" });
  } finally {
    restore();
  }
});

test("optional select fields can be cleared with sparse null updates", async () => {
  let updateBody: unknown;
  let issueReads = 0;
  let writeCount = 0;
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname.endsWith(`/issue/${issueKey}/editmeta`)) {
      return json({
        fields: {
          summary: { required: true, operations: ["set"], allowedValues: [] },
          customfield_90000: {
            required: false,
            operations: ["set"],
            allowedValues: [{ id: "blue", value: "Blue" }],
          },
        },
      });
    }
    if (url.pathname.endsWith(`/issue/${issueKey}`) && init.method === "GET") {
      issueReads += 1;
      return json(
        snapshot(issueKey, issueReads === 1 ? oldUpdated : newUpdated, {
          customfield_90000: issueReads === 1 ? { id: "blue", value: "Blue" } : null,
        }),
      );
    }
    if (url.pathname.endsWith(`/issue/${issueKey}`) && init.method === "PUT") {
      writeCount += 1;
      updateBody = JSON.parse(String(init.body));
      return new Response(null, { status: 204 });
    }
    return json({}, 404);
  });
  try {
    const jira = client();
    const result = await Effect.runPromise(
      jira.updateIssue(
        Schema.decodeUnknownSync(
          inputSchemas.jira_update_issue,
          toolInputParseOptions,
        )({
          issueKey,
          expectedUpdated: oldUpdated,
          fields: { customfield_90000: null },
        }),
        options,
      ),
    );
    assert.deepEqual(updateBody, { fields: { customfield_90000: null } });
    assert.equal(result.data.outcome, "confirmed");
    assert.equal(Object.keys(result.data.after?.fields ?? {}).length, 1);
    const clearedValue = Object.entries(result.data.after?.fields ?? {}).find(
      ([fieldId]) => fieldId === "customfield_90000",
    )?.[1];
    assert.equal(clearedValue, null);
    assert.equal(writeCount, 1);

    await assert.rejects(
      Effect.runPromise(
        jira.updateIssue(
          Schema.decodeUnknownSync(
            inputSchemas.jira_update_issue,
            toolInputParseOptions,
          )({
            issueKey,
            expectedUpdated: oldUpdated,
            fields: { summary: null },
          }),
          options,
        ),
      ),
      (error) =>
        error instanceof JiraError &&
        error.failure.kind === "field_validation" &&
        error.failure.source === "local_preflight",
    );
    assert.equal(writeCount, 1);
  } finally {
    restore();
  }
});

test("stale updates and reserved status edits are rejected before mutation", async () => {
  let updateCount = 0;
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname.endsWith(`/issue/${issueKey}/editmeta`)) {
      return json({ fields: { summary: { required: true, operations: ["set"], allowedValues: [] } } });
    }
    if (url.pathname.endsWith(`/issue/${issueKey}`) && init.method === "GET") {
      return json(snapshot(issueKey, newUpdated));
    }
    if (init.method === "PUT") {
      updateCount += 1;
      return new Response(null, { status: 204 });
    }
    return json({}, 404);
  });
  try {
    const stale = Schema.decodeUnknownSync(
      inputSchemas.jira_update_issue,
      toolInputParseOptions,
    )({
      issueKey,
      expectedUpdated: oldUpdated,
      fields: { summary: "Overwrite" },
    });
    await assert.rejects(
      Effect.runPromise(client().updateIssue(stale, options)),
      (error) =>
        error instanceof JiraError &&
        error.failure.kind === "conflict" &&
        error.failure.expectedUpdated === oldUpdated &&
        error.failure.observedUpdated === newUpdated,
    );
    assert.throws(() =>
      Schema.decodeUnknownSync(
        inputSchemas.jira_update_issue,
        toolInputParseOptions,
      )({
        issueKey,
        expectedUpdated: oldUpdated,
        fields: { status: "Done" },
      }),
    );
    assert.throws(() =>
      Schema.decodeUnknownSync(
        inputSchemas.jira_update_issue,
        toolInputParseOptions,
      )({
        issueKey,
        expectedUpdated: oldUpdated,
        fields: { assignee: { name: "native-user/7" } },
      }),
    );
    const createAssignee = Schema.decodeUnknownSync(
      inputSchemas.jira_create_issue,
      toolInputParseOptions,
    )({
      projectKey: "SIMPL",
      issueTypeId: "10101",
      fields: { assignee: { name: "native-user/7" } },
    });
    assert.deepEqual(createAssignee.fields, { assignee: { name: "native-user/7" } });
    assert.throws(() =>
      Schema.decodeUnknownSync(
        inputSchemas.jira_create_issue,
        toolInputParseOptions,
      )({
        projectKey: "SIMPL",
        issueTypeId: "10101",
        fields: { assignee: { displayName: "Example" } },
      }),
    );
    assert.equal(updateCount, 0);
  } finally {
    restore();
  }
});

test("a successful update receipt is unknown when readback differs from the requested value", async () => {
  let issueReads = 0;
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname.endsWith(`/issue/${issueKey}/editmeta`)) {
      return json({ fields: { summary: { required: false, operations: ["set"], allowedValues: [] } } });
    }
    if (url.pathname.endsWith(`/issue/${issueKey}`) && init.method === "GET") {
      issueReads += 1;
      return json(
        snapshot(issueKey, issueReads === 1 ? oldUpdated : newUpdated, { summary: "Jira-normalized-differently" }),
      );
    }
    if (url.pathname.endsWith(`/issue/${issueKey}`) && init.method === "PUT") {
      return new Response(null, { status: 204 });
    }
    return json({}, 404);
  });
  try {
    const result = await Effect.runPromise(
      client().updateIssue(
        Schema.decodeUnknownSync(
          inputSchemas.jira_update_issue,
          toolInputParseOptions,
        )({
          issueKey,
          expectedUpdated: oldUpdated,
          fields: { summary: "Requested summary" },
        }),
        options,
      ),
    );
    assert.equal(result.data.outcome, "unknown");
    assert.equal(result.data.issueId, "10042");
    assert.ok(result.data.message?.includes("could not be confirmed"));
  } finally {
    restore();
  }
});

test("assignment resolves the exact active username, checks issue assignability, and supports unassign", async () => {
  const writes: unknown[] = [];
  let identityReads = 0;
  let assignedName: string | null = null;
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname.endsWith("/user")) {
      identityReads += 1;
      assert.equal(url.searchParams.get("username"), "native-user/7");
      return json({ name: "native-user/7", active: true, displayName: "Example Person" });
    }
    if (url.pathname.endsWith("/user/assignable/search")) {
      assert.equal(url.searchParams.get("issueKey"), issueKey);
      assert.equal(url.searchParams.get("username"), "native-user/7");
      return json([{ name: "native-user/7", active: true, displayName: "Example Person" }]);
    }
    if (url.pathname.endsWith(`/issue/${issueKey}`) && init.method === "GET") {
      return json(
        snapshot(issueKey, oldUpdated, {
          assignee: assignedName === null ? null : { name: assignedName, displayName: "Example Person" },
        }),
      );
    }
    if (url.pathname.endsWith(`/issue/${issueKey}/assignee`) && init.method === "PUT") {
      const body = JSON.parse(String(init.body)) as { name: string | null };
      writes.push(body);
      assignedName = body.name;
      return new Response(null, { status: 204 });
    }
    return json({}, 404);
  });
  try {
    const jira = client();
    const assigned = await Effect.runPromise(
      jira.assignIssue(
        Schema.decodeUnknownSync(
          inputSchemas.jira_assign_issue,
          toolInputParseOptions,
        )({
          issueKey,
          expectedUpdated: oldUpdated,
          assignee: { name: "native-user/7" },
        }),
        options,
      ),
    );
    assert.equal(assigned.data.outcome, "confirmed");
    assert.deepEqual(writes[0], { name: "native-user/7" });

    const unassigned = await Effect.runPromise(
      jira.assignIssue(
        Schema.decodeUnknownSync(
          inputSchemas.jira_assign_issue,
          toolInputParseOptions,
        )({
          issueKey,
          expectedUpdated: oldUpdated,
          assignee: null,
        }),
        options,
      ),
    );
    assert.equal(unassigned.data.outcome, "confirmed");
    assert.deepEqual(writes[1], { name: null });
    assert.equal(identityReads, 1);
  } finally {
    restore();
  }
});

test("assignment rejects a username that does not match the issue-scoped assignable identity", async () => {
  let writeCount = 0;
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname.endsWith("/user")) return json({ name: "native-user/7", active: true });
    if (url.pathname.endsWith("/user/assignable/search")) {
      return json([{ name: "different-user", active: true }]);
    }
    if (init.method === "PUT") writeCount += 1;
    return json(snapshot(issueKey, oldUpdated));
  });
  try {
    await assert.rejects(
      Effect.runPromise(
        client().assignIssue(
          Schema.decodeUnknownSync(
            inputSchemas.jira_assign_issue,
            toolInputParseOptions,
          )({
            issueKey,
            expectedUpdated: oldUpdated,
            assignee: { name: "native-user/7" },
          }),
          options,
        ),
      ),
      (error) =>
        error instanceof JiraError &&
        error.failure.kind === "field_validation" &&
        error.failure.source === "local_preflight",
    );
    assert.equal(writeCount, 0);
  } finally {
    restore();
  }
});

test("assignable-user reads never disguise a Jira key as a username", async () => {
  const restore = replaceFetch(async (url) => {
    if (url.pathname.endsWith("/user/assignable/search")) {
      return json([{ key: "server-key", displayName: "Example Person", active: true }]);
    }
    return json({}, 404);
  });
  try {
    const result = await Effect.runPromise(
      client().findAssignableUsers(
        Schema.decodeUnknownSync(
          inputSchemas.jira_find_assignable_users,
          toolInputParseOptions,
        )({
          projectKey: "SIMPL",
          query: "Example",
        }),
        options,
      ),
    );
    assert.deepEqual(result.data.items, [
      {
        key: "server-key",
        displayName: "Example Person",
        active: true,
      },
    ]);
    assert.equal("name" in result.data.items[0]!, false);
  } finally {
    restore();
  }
});

test("large field snapshots are compacted without losing the mutation receipt", async () => {
  const { types, fields } = metadataFixture();
  const requestedFields = Object.fromEntries(
    Array.from({ length: 20 }, (_value, index) => [`customfield_${90002 + index}`, "x".repeat(2_000)]),
  );
  let savedFields: Record<string, unknown> | undefined;
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname.endsWith("/issue/createmeta/SIMPL/issuetypes")) return page(types, url);
    if (url.pathname.endsWith("/issue/createmeta/SIMPL/issuetypes/10101")) return page(fields, url);
    if (url.pathname.endsWith("/issue") && init.method === "POST") {
      const body = JSON.parse(String(init.body)) as { fields: Record<string, unknown> };
      savedFields = body.fields;
      return json({ id: "10042", key: issueKey }, 201);
    }
    if (url.pathname.endsWith(`/issue/${issueKey}`) && init.method === "GET") {
      return json(snapshot(issueKey, newUpdated, savedFields ?? {}));
    }
    return json({}, 404);
  });
  try {
    const result = await Effect.runPromise(
      client().createIssue(
        Schema.decodeUnknownSync(
          inputSchemas.jira_create_issue,
          toolInputParseOptions,
        )({
          projectKey: "SIMPL",
          issueTypeId: "10101",
          fields: { summary: "Bounded snapshot", ...requestedFields },
        }),
        options,
      ),
    );
    assert.equal(result.data.outcome, "confirmed");
    const compacted = Object.entries(result.data.after?.fields ?? {}).find(
      ([fieldId]) => fieldId === "customfield_90002",
    )?.[1];
    assert.deepEqual(compacted, { truncated: true, preview: "x".repeat(512) });
    assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") < 220 * 1024);
  } finally {
    restore();
  }
});

test("unknown mutation outcomes are explicit, bounded, and never retried", async () => {
  const { types, fields } = metadataFixture();
  let postCount = 0;
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname.endsWith("/issue/createmeta/SIMPL/issuetypes")) return page(types, url);
    if (url.pathname.endsWith("/issue/createmeta/SIMPL/issuetypes/10101")) return page(fields, url);
    if (url.pathname.endsWith("/issue") && init.method === "POST") {
      postCount += 1;
      throw new Error("connection closed after request dispatch");
    }
    return json({});
  });
  try {
    const result = await Effect.runPromise(
      client().createIssue(
        Schema.decodeUnknownSync(
          inputSchemas.jira_create_issue,
          toolInputParseOptions,
        )({
          projectKey: "SIMPL",
          issueTypeId: "10101",
          fields: { summary: "New" },
        }),
        options,
      ),
    );
    assert.equal(postCount, 1);
    assert.equal(result.data.outcome, "unknown");
    assert.equal(result.data.issueKey, undefined);
    assert.equal(result.data.reconciliation?.projectKey, "SIMPL");
    assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") < 256 * 1024);
  } finally {
    restore();
  }
});

test("creation receipt IDs survive malformed-receipt readback failures", async () => {
  const { types, fields } = metadataFixture();
  const restore = replaceFetch(async (url, init) => {
    if (url.pathname.endsWith("/issue/createmeta/SIMPL/issuetypes")) return page(types, url);
    if (url.pathname.endsWith("/issue/createmeta/SIMPL/issuetypes/10101")) return page(fields, url);
    if (url.pathname.endsWith("/issue") && init.method === "POST") return json({ id: "10042" }, 201);
    if (url.pathname.endsWith("/issue/10042")) return json({ errorMessages: ["unavailable"] }, 503);
    return json({}, 404);
  });
  try {
    const result = await Effect.runPromise(
      client().createIssue(
        Schema.decodeUnknownSync(
          inputSchemas.jira_create_issue,
          toolInputParseOptions,
        )({
          projectKey: "SIMPL",
          issueTypeId: "10101",
          fields: { summary: "New" },
        }),
        options,
      ),
    );
    assert.equal(result.data.outcome, "unknown");
    assert.equal(result.data.issueId, "10042");
    assert.equal(result.data.issueKey, undefined);
    assert.deepEqual(result.data.reconciliation, {
      action: "read_issue",
      issueId: "10042",
    });
  } finally {
    restore();
  }
});
