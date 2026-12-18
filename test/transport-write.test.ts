import * as Effect from "effect/Effect";
import assert from "node:assert/strict";
import { test } from "node:test";
import { JiraCancelled, JiraError, readConfig } from "../src/jira/core.js";
import { JiraTransport } from "../src/jira/transport.js";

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

function transport(writesEnabled = true): JiraTransport {
  return new JiraTransport(
    readConfig({
      JIRA_URL: "https://jira.example.com/jira",
      JIRA_KEY: "unit-test-pat",
      JIRA_ENABLE_WRITES: writesEnabled ? "true" : "false",
    }),
  );
}

const signal = () => new AbortController().signal;
const jsonResponse = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });

test("disabled mutations are rejected before fetch and mutation paths stay under the configured API root", async () => {
  let requests = 0;
  const restore = replaceFetch(async () => {
    requests += 1;
    return new Response(null, { status: 204 });
  });
  try {
    const disabled = transport(false);
    assert.equal(disabled.writesEnabled, false);
    await assert.rejects(
      Effect.runPromise(disabled.sendJson("POST", "issue", {}, signal())),
      (error) => error instanceof JiraError && error.failure.kind === "writes_disabled",
    );
    assert.equal(requests, 0);

    const enabled = transport();
    assert.equal(enabled.writesEnabled, true);
    await Effect.runPromise(enabled.sendJson("POST", "issue", {}, signal()));
    assert.equal(requests, 1);
    for (const path of [
      "/rest/api/2/issue",
      "../issue",
      "%2e%2e/issue",
      "https://elsewhere.example/issue",
      "issue?expand=names",
    ]) {
      await assert.rejects(
        Effect.runPromise(enabled.sendJson("POST", path, {}, signal())),
        (error) => error instanceof JiraError && error.failure.kind === "invalid_input",
      );
    }
    assert.equal(requests, 1);
  } finally {
    restore();
  }
});

test("POST and PUT send one JSON request using the configured installation path", async () => {
  const requests: Array<{ url: URL; init: RequestInit }> = [];
  const restore = replaceFetch(async (url, init) => {
    requests.push({ url, init });
    return jsonResponse({ accepted: true });
  });
  try {
    const client = transport();
    assert.deepEqual(
      await Effect.runPromise(client.sendJson("POST", "issue", { fields: { summary: "Created" } }, signal())),
      {
        accepted: true,
      },
    );
    assert.deepEqual(
      await Effect.runPromise(client.sendJson("PUT", "issue/SIMPL-42", { fields: { summary: "Updated" } }, signal())),
      {
        accepted: true,
      },
    );
    assert.equal(requests.length, 2);
    assert.deepEqual(
      requests.map((request) => request.init.method),
      ["POST", "PUT"],
    );
    assert.deepEqual(
      requests.map((request) => request.url.pathname),
      ["/jira/rest/api/2/issue", "/jira/rest/api/2/issue/SIMPL-42"],
    );
    assert.deepEqual(
      requests.map((request) => JSON.parse(String(request.init.body))),
      [{ fields: { summary: "Created" } }, { fields: { summary: "Updated" } }],
    );
    for (const { init } of requests) {
      const headers = new Headers(init.headers);
      assert.equal(headers.get("authorization"), "Bearer unit-test-pat");
      assert.equal(headers.get("content-type"), "application/json");
      assert.equal(headers.get("accept"), "application/json");
      assert.equal(headers.has("traceparent"), false);
      assert.equal(headers.has("b3"), false);
      assert.equal(init.redirect, "manual");
    }
  } finally {
    restore();
  }
});

test("204 responses resolve without attempting to parse a body", async () => {
  const restore = replaceFetch(async () => new Response(null, { status: 204 }));
  try {
    assert.equal(await Effect.runPromise(transport().sendJson("PUT", "issue/SIMPL-42", {}, signal())), undefined);
  } finally {
    restore();
  }
});

test("server validation feedback is useful, redacted, and bounded", async () => {
  const restore = replaceFetch(async () =>
    jsonResponse(
      {
        errorMessages: ["The value is invalid.", "Authorization: Bearer hidden-header-secret", "unit-test-pat"],
        errors: {
          summary: "Choose another value.",
          customfield_12345: "https://alice:password@jira.example.com/private",
          sensitive: "unit-test-pat",
          large: "x".repeat(20_000),
        },
      },
      422,
    ),
  );
  try {
    await assert.rejects(Effect.runPromise(transport().sendJson("POST", "issue", {}, signal())), (error) => {
      assert.ok(error instanceof JiraError);
      assert.equal(error.failure.kind, "field_validation");
      if (error.failure.kind !== "field_validation") return false;
      assert.equal(error.failure.source, "server");
      assert.ok(error.failure.messages?.includes("The value is invalid."));
      assert.equal(error.failure.fieldErrors?.summary, "Choose another value.");
      const serialized = JSON.stringify(error.failure);
      assert.ok(Buffer.byteLength(serialized, "utf8") <= 12 * 1024);
      for (const secret of ["unit-test-pat", "hidden-header-secret", "alice:password"]) {
        assert.equal(serialized.includes(secret), false);
      }
      assert.match(serialized, /\[redacted\]/);
      return true;
    });
  } finally {
    restore();
  }
});

test("400 and 422 responses both use the server field-validation contract", async () => {
  for (const status of [400, 422]) {
    const restore = replaceFetch(async () => jsonResponse({ errorMessages: ["Invalid value."] }, status));
    try {
      await assert.rejects(
        Effect.runPromise(transport().sendJson("POST", "issue", {}, signal())),
        (error) =>
          error instanceof JiraError &&
          error.failure.kind === "field_validation" &&
          error.failure.source === "server" &&
          error.failure.messages?.[0] === "Invalid value.",
      );
    } finally {
      restore();
    }
  }
});

test("authentication, permission, hidden-resource, conflict, and throttling responses retain their contracts without retrying", async () => {
  for (const [status, kind] of [
    [401, "unauthenticated"],
    [403, "forbidden"],
    [404, "not_found_or_hidden"],
    [409, "conflict"],
    [429, "throttled"],
  ] as const) {
    let requests = 0;
    const restore = replaceFetch(async () => {
      requests += 1;
      return new Response(null, { status });
    });
    try {
      await assert.rejects(
        Effect.runPromise(transport().sendJson("PUT", "issue/SIMPL-42", {}, signal())),
        (error) => error instanceof JiraError && error.failure.kind === kind,
      );
      assert.equal(requests, 1, `${status} must not be retried`);
    } finally {
      restore();
    }
  }
});

test("network errors, timeout, redirects, server errors, and malformed success responses have explicit unknown outcomes", async () => {
  const scenarios: Array<{ name: string; handler: FetchHandler }> = [
    {
      name: "network error",
      handler: async () => {
        throw new Error("unit-test-pat");
      },
    },
    {
      name: "redirect",
      handler: async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } }),
    },
    {
      name: "server error",
      handler: async () => new Response(null, { status: 503 }),
    },
    {
      name: "malformed success response",
      handler: async () => new Response("not JSON", { headers: { "content-type": "application/json" } }),
    },
  ];

  for (const scenario of scenarios) {
    let requests = 0;
    const restore = replaceFetch(async (url, init) => {
      requests += 1;
      assert.equal(init.redirect, "manual");
      return scenario.handler(url, init);
    });
    try {
      await assert.rejects(
        Effect.runPromise(transport().sendJson("POST", "issue", {}, signal())),
        (error) => error instanceof JiraError && error.failure.kind === "unknown_outcome",
        scenario.name,
      );
      assert.equal(requests, 1, `${scenario.name} must not be retried`);
    } finally {
      restore();
    }
  }

  const timeoutDescriptor = Object.getOwnPropertyDescriptor(AbortSignal, "timeout");
  const timeoutController = new AbortController();
  Object.defineProperty(AbortSignal, "timeout", {
    configurable: true,
    value: () => timeoutController.signal,
  });
  let timeoutRequests = 0;
  const restoreTimeoutFetch = replaceFetch(async (_url, init) => {
    timeoutRequests += 1;
    return await new Promise<Response>((_resolve, reject) => {
      const requestSignal = init.signal as AbortSignal;
      requestSignal.addEventListener("abort", () => reject(requestSignal.reason), { once: true });
      setImmediate(() => timeoutController.abort(new DOMException("timed out", "TimeoutError")));
    });
  });
  try {
    await assert.rejects(
      Effect.runPromise(transport().sendJson("PUT", "issue/SIMPL-42", {}, signal())),
      (error) => error instanceof JiraError && error.failure.kind === "unknown_outcome",
      "timeout after dispatch",
    );
    assert.equal(timeoutRequests, 1);
  } finally {
    restoreTimeoutFetch();
    if (timeoutDescriptor === undefined) delete (AbortSignal as { timeout?: unknown }).timeout;
    else Object.defineProperty(AbortSignal, "timeout", timeoutDescriptor);
  }

  const callerController = new AbortController();
  let cancellationRequests = 0;
  const restoreCancellationFetch = replaceFetch(async (_url, init) => {
    cancellationRequests += 1;
    return await new Promise<Response>((_resolve, reject) => {
      const requestSignal = init.signal as AbortSignal;
      requestSignal.addEventListener("abort", () => reject(requestSignal.reason), { once: true });
      setImmediate(() => callerController.abort());
    });
  });
  try {
    await assert.rejects(
      Effect.runPromise(transport().sendJson("POST", "issue", {}, callerController.signal)),
      (error) => error instanceof JiraError && error.failure.kind === "unknown_outcome",
      "caller cancellation after dispatch",
    );
    assert.equal(cancellationRequests, 1);
  } finally {
    restoreCancellationFetch();
  }
});

test("cancellation while queued does not dispatch a mutation", async () => {
  const releases: Array<(response: Response) => void> = [];
  let requests = 0;
  let resolveEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    resolveEntered = resolve;
  });
  const restore = replaceFetch(async () => {
    requests += 1;
    if (requests === 4) resolveEntered();
    return await new Promise<Response>((resolve) => {
      releases.push(resolve);
    });
  });
  try {
    const client = transport();
    const active = Array.from({ length: 4 }, () => Effect.runPromise(client.sendJson("POST", "issue", {}, signal())));
    await entered;
    const queuedController = new AbortController();
    const queued = Effect.runPromise(client.sendJson("POST", "issue", {}, queuedController.signal));
    queuedController.abort();
    await assert.rejects(
      queued,
      (error) => error instanceof JiraCancelled && error.reason === queuedController.signal.reason,
    );
    assert.equal(requests, 4);

    for (const release of releases) release(new Response(null, { status: 204 }));
    await Promise.all(active);
    assert.equal(requests, 4);
  } finally {
    restore();
  }
});

test("streamed JSON and attachments stop at their size limits without Content-Length", async () => {
  const client = transport();
  const attachmentUrl = new URL("secure/attachment/90001", client.baseUrl);
  const cases = [
    {
      contentType: "application/json",
      limit: 8 * 1024 * 1024,
      read: () => client.getJson("project", signal()),
    },
    {
      contentType: "text/plain",
      limit: 128 * 1024,
      read: () => client.getBytes(attachmentUrl, signal(), "text/plain", 128 * 1024),
    },
  ];

  for (const { contentType, limit, read } of cases) {
    let chunks = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          chunks += 1;
          if (chunks === 1) controller.enqueue(new Uint8Array(limit));
          else if (chunks === 2) controller.enqueue(new Uint8Array(1));
          else controller.close();
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const restore = replaceFetch(
      async () =>
        new Response(body, {
          headers: { "content-type": contentType },
        }),
    );
    try {
      await assert.rejects(
        Effect.runPromise(read()),
        (error) => error instanceof JiraError && error.failure.kind === "response_too_large",
      );
      assert.equal(chunks, 2);
      assert.equal(cancelled, true);
      assert.equal(body.locked, false);
    } finally {
      restore();
    }
  }
});
