import { appendFileSync } from "node:fs";

const serverOrigin = "https://jira.example.com";
const apiRoot = "/jira/rest/api/2/";
const issueKey = "SIMPL-42";
let updated = "2026-10-02T09:14:00.000+0000";
let status = { id: "3", name: "In progress" };
let nextCommentId = 930;
const comments = [];
const largeFields = Object.fromEntries(
  Array.from({ length: 50 }, (_, index) => [`customfield_${10000 + index}`, { id: "old", label: '"'.repeat(570) }]),
);
let fields = { summary: "Synthetic write fixture", assignee: null, ...largeFields };
let createdFields;
let createdId;

function json(body, statusCode = 200) {
  return new Response(JSON.stringify(body), {
    status: statusCode,
    headers: { "content-type": "application/json" },
  });
}

globalThis.fetch = async (input, init = {}) => {
  if (process.env.MOCK_JIRA_COUNTER) appendFileSync(process.env.MOCK_JIRA_COUNTER, "1");
  const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const url = new URL(rawUrl);
  const headers = new Headers(init.headers);
  if (
    url.origin !== serverOrigin ||
    headers.get("authorization") !== "Bearer test-token" ||
    init.redirect !== "manual"
  ) {
    return json({ errorMessages: ["not found"] }, 404);
  }

  const metadata = { required: false, operations: ["set"], allowedValues: [] };
  if (init.method === "GET" && url.pathname === `${apiRoot}issue/createmeta/SIMPL/issuetypes`) {
    return json({ startAt: 0, total: 1, isLast: true, values: [{ id: "10001", name: "Task" }] });
  }
  if (init.method === "GET" && url.pathname === `${apiRoot}issue/createmeta/SIMPL/issuetypes/10001`) {
    return json({ startAt: 0, total: 1, isLast: true, values: [{ fieldId: "summary", ...metadata, required: true }] });
  }
  if (init.method === "GET" && url.pathname === `${apiRoot}issue/${issueKey}/editmeta`) {
    return json({ fields: Object.fromEntries(Object.keys(fields).map((id) => [id, metadata])) });
  }
  if (init.method === "GET" && url.pathname === `${apiRoot}user`) {
    return json({ name: "test.user", active: true });
  }
  if (init.method === "GET" && url.pathname === `${apiRoot}user/assignable/search`) {
    return json([{ name: "test.user", active: true }]);
  }
  if (init.method === "POST" && url.pathname === `${apiRoot}issue`) {
    createdFields = JSON.parse(String(init.body)).fields;
    createdId = createdFields.summary === "Synthetic huge receipt" ? "1".repeat(230_000) : "10043";
    return json({ id: createdId, key: "SIMPL-43" }, 201);
  }
  if (init.method === "GET" && url.pathname === `${apiRoot}issue/SIMPL-43` && createdFields !== undefined) {
    return json({ id: createdId, key: "SIMPL-43", fields: { updated, status, ...createdFields } });
  }
  if (init.method === "PUT" && url.pathname === `${apiRoot}issue/${issueKey}`) {
    const requested = JSON.parse(String(init.body)).fields;
    if (requested.summary === "reject") {
      return json({ errors: { summary: "Synthetic rejection: use a different summary (Bearer test-token)" } }, 400);
    }
    // Jira's option readback can contain more metadata than the requested id.
    fields = {
      ...fields,
      ...Object.fromEntries(
        Object.entries(requested).map(([id, value]) => [
          id,
          Object.hasOwn(largeFields, id) ? { ...largeFields[id], ...value } : value,
        ]),
      ),
    };
    updated = "2026-10-02T09:16:00.000+0000";
    if (requested.summary === "uncertain") return json({}, 503);
    if (requested.customfield_10000?.id === "uncertain") return json({}, 503);
    return new Response(null, { status: 204 });
  }
  if (init.method === "PUT" && url.pathname === `${apiRoot}issue/${issueKey}/assignee`) {
    fields.assignee = JSON.parse(String(init.body));
    updated = "2026-10-02T09:17:00.000+0000";
    return new Response(null, { status: 204 });
  }
  if (init.method === "GET" && url.pathname === `${apiRoot}issue/${issueKey}/transitions`) {
    return json({
      transitions: [
        {
          id: "31",
          name: "Synthetic selected transition",
          to: { id: "5", name: "Selected destination" },
          fields: {},
        },
      ],
    });
  }
  if (init.method === "GET" && url.pathname === `${apiRoot}issue/${issueKey}/comment`) {
    const startAt = Number(url.searchParams.get("startAt"));
    const maxResults = Number(url.searchParams.get("maxResults"));
    return json({
      startAt,
      total: comments.length,
      comments: comments.slice(startAt, startAt + maxResults),
    });
  }
  const commentPath = new RegExp(`^${apiRoot}issue/${issueKey}/comment/([1-9][0-9]*)$`);
  const commentMatch = url.pathname.match(commentPath);
  if (init.method === "GET" && commentMatch !== null) {
    const comment = comments.find((item) => item.id === commentMatch[1]);
    return comment === undefined ? json({ errorMessages: ["not found"] }, 404) : json(comment);
  }
  if (init.method === "GET" && url.pathname === `${apiRoot}issue/${issueKey}`) {
    return json({
      id: "10042",
      key: issueKey,
      fields: {
        updated,
        status,
        ...fields,
      },
    });
  }
  if (init.method === "POST" && url.pathname === `${apiRoot}issue/${issueKey}/comment`) {
    const request = JSON.parse(String(init.body));
    const id = String(nextCommentId++);
    const saved = {
      id,
      body: request.body,
      author: { name: "test.user", displayName: "Test User" },
      created: "2026-10-02T09:14:30.000+0000",
      updated: "2026-10-02T09:14:30.000+0000",
    };
    comments.push(saved);
    return json(saved, 201);
  }
  if (init.method === "POST" && url.pathname === `${apiRoot}issue/${issueKey}/transitions`) {
    const request = JSON.parse(String(init.body));
    if (request.transition?.id !== "31") return json({ errorMessages: ["unexpected transition"] }, 400);
    status = { id: "5", name: "Selected destination" };
    updated = "2026-10-02T09:15:00.000+0000";
    return new Response(null, { status: 204 });
  }

  return json({ errorMessages: ["unexpected request"] }, 404);
};
