import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpBody, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import {
  JiraCancelled,
  JiraError,
  jiraFailures,
  type Config,
  type JiraContext,
  type JiraRequestError,
} from "./core.js";
import { readAttachmentBody, readJsonBody } from "./bodies.js";

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_CONCURRENT_REQUESTS = 4;
const MAX_READ_RETRIES = 2;
const MAX_TOTAL_RETRY_DELAY_MS = 5_000;

type HttpAttempt<T = unknown> =
  | { kind: "success"; value: T }
  | { kind: "failure"; status: number; retryAfter: string | null }
  | { kind: "retry"; status: number; retryAfter: string | null };

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The MCP request was cancelled.", "AbortError");
}

function isRetryable(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

function parseRetryAfter(header: string | null, now: number): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (/^[0-9]+$/.test(trimmed)) {
    const milliseconds = Number(trimmed) * 1000;
    return Number.isFinite(milliseconds) ? Math.min(Number.MAX_SAFE_INTEGER, milliseconds) : Number.MAX_SAFE_INTEGER;
  }
  const date = Date.parse(trimmed);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

function retryDelay(header: string | null, attempt: number, now: number): number {
  return parseRetryAfter(header, now) ?? 250 * 2 ** attempt;
}

function abortWhen(signal: AbortSignal): Effect.Effect<never, JiraCancelled> {
  return Effect.callback((resume) => {
    const onAbort = () => resume(Effect.fail(new JiraCancelled({ reason: abortReason(signal) })));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", onAbort));
  });
}

function withAbort<A, E>(effect: Effect.Effect<A, E>, signal: AbortSignal): Effect.Effect<A, E | JiraCancelled> {
  return Effect.suspend(() => {
    if (signal.aborted) return Effect.fail(new JiraCancelled({ reason: abortReason(signal) }));
    return Effect.raceFirst(effect, abortWhen(signal));
  });
}

function cancelBody(response: Response): Effect.Effect<void> {
  return Effect.tryPromise({
    try: () => response.body?.cancel() ?? Promise.resolve(),
    catch: () => undefined,
  }).pipe(Effect.ignore);
}

function requestError(error: unknown, callerSignal: AbortSignal, timeoutSignal: AbortSignal): JiraRequestError {
  if (callerSignal.aborted) return new JiraCancelled({ reason: abortReason(callerSignal) });
  if (timeoutSignal.aborted) return new JiraError({ kind: "timeout", message: "The Jira request timed out." });
  if (error instanceof JiraError) return error;
  return new JiraError({ kind: "unavailable", message: "Jira could not be reached." });
}

function mapHttpFailure(status: number, retryAfter: string | null, now: number): JiraError {
  if (status === 400)
    return new JiraError({
      kind: "invalid_input",
      message: "Jira rejected the request. Check the JQL, field names, and values.",
    });
  if (status === 401)
    return new JiraError({ kind: "unauthenticated", message: "Jira rejected the configured personal access token." });
  if (status === 403)
    return new JiraError({ kind: "forbidden", message: "The Jira user does not have access to this operation." });
  if (status === 404)
    return new JiraError({
      kind: "not_found_or_hidden",
      message: "The Jira issue or resource was not found or is hidden from this user.",
    });
  if (status === 429) {
    const delayMs = parseRetryAfter(retryAfter, now);
    return new JiraError({
      kind: "throttled",
      message: "Jira is throttling requests. Retry after the indicated delay.",
      ...(delayMs === undefined ? {} : { retryAfterMs: delayMs }),
    });
  }
  if (status >= 500) return new JiraError({ kind: "unavailable", message: "Jira is temporarily unavailable." });
  return new JiraError({ kind: "unexpected_response", message: "Jira returned an unexpected HTTP response." });
}

const MAX_VALIDATION_BYTES = 12 * 1024;
const MAX_VALIDATION_ITEMS = 40;
const MAX_VALIDATION_TEXT_BYTES = 2 * 1024;

function sanitizeValidationText(value: string, token: string): string {
  let sanitized = value
    .replace(
      /\b(?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:(?:bearer|basic)\s+)?[^"'\s,;}]+/gi,
      "authorization: [redacted]",
    )
    .replace(/\b(?:bearer|basic)\s+[A-Za-z0-9._~+/-]+=*/gi, "[redacted]")
    .replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@/gi, "https://[redacted]@");
  if (token.length > 0) sanitized = sanitized.split(token).join("[redacted]");

  let bounded = "";
  let bytes = 0;
  for (const character of sanitized) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (bytes + characterBytes > MAX_VALIDATION_TEXT_BYTES) break;
    bounded += character;
    bytes += characterBytes;
  }
  return bounded;
}

function validationText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value.join("; ");
  return undefined;
}

function validationFailure(body: unknown, token: string): JiraError {
  const base = {
    kind: "field_validation" as const,
    message: "Jira rejected one or more requested field values.",
    source: "server" as const,
  };
  const bodyRecord = Predicate.isObject(body) ? body : undefined;
  const rawMessages = Array.isArray(bodyRecord?.errorMessages)
    ? bodyRecord.errorMessages.filter((message): message is string => typeof message === "string")
    : [];
  if (rawMessages.length === 0 && typeof bodyRecord?.message === "string") rawMessages.push(bodyRecord.message);

  const messages: string[] = [];
  for (const rawMessage of rawMessages.slice(0, MAX_VALIDATION_ITEMS)) {
    const candidateMessages = [...messages, sanitizeValidationText(rawMessage, token)];
    if (Buffer.byteLength(JSON.stringify({ ...base, messages: candidateMessages }), "utf8") > MAX_VALIDATION_BYTES)
      break;
    messages.push(candidateMessages[candidateMessages.length - 1]!);
  }

  const entries: Array<[string, string]> = [];
  const rawErrors = Predicate.isObject(bodyRecord?.errors) ? bodyRecord.errors : {};
  for (const [rawKey, rawValue] of Object.entries(rawErrors).slice(0, MAX_VALIDATION_ITEMS)) {
    const text = validationText(rawValue);
    if (text === undefined) continue;
    const key = sanitizeValidationText(rawKey, token);
    if (key.length === 0 || entries.some(([existingKey]) => existingKey === key)) continue;
    const candidateEntries = [...entries, [key, sanitizeValidationText(text, token)] as [string, string]];
    const candidate = {
      ...base,
      ...(messages.length === 0 ? {} : { messages }),
      fieldErrors: Object.fromEntries(candidateEntries),
    };
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") > MAX_VALIDATION_BYTES) break;
    entries.push(candidateEntries[candidateEntries.length - 1]!);
  }

  return new JiraError({
    ...base,
    ...(messages.length === 0 ? {} : { messages }),
    ...(entries.length === 0 ? {} : { fieldErrors: Object.fromEntries(entries) }),
  });
}

function mutationPath(apiRoot: URL, path: string): URL {
  const invalidPath = () =>
    new JiraError({
      kind: "invalid_input",
      message: "The Jira mutation path must be relative to the configured Jira REST API root.",
    });
  if (
    path.length === 0 ||
    path.startsWith("/") ||
    path.includes("\\") ||
    path.includes("?") ||
    path.includes("#") ||
    // oxlint-disable-next-line eslint/no-control-regex -- Reject literal control characters in mutation paths.
    /[\u0000-\u001f]/.test(path) ||
    /^[a-z][a-z0-9+.-]*:/i.test(path)
  ) {
    throw invalidPath();
  }
  for (const segment of path.split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw invalidPath();
    }
    if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) throw invalidPath();
  }

  const url = new URL(path, apiRoot);
  if (
    url.origin !== apiRoot.origin ||
    !url.pathname.startsWith(apiRoot.pathname) ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw invalidPath();
  }
  return url;
}

function unknownMutationOutcome(): JiraError {
  return new JiraError({
    kind: "unknown_outcome",
    message: "The Jira mutation outcome is unknown. Reconcile the issue before retrying.",
  });
}

export class JiraTransport implements JiraContext {
  readonly baseUrl: URL;
  readonly agileRoot: URL;
  readonly writesEnabled: boolean;
  readonly #apiRoot: URL;
  readonly #token: string;
  readonly #semaphore = Semaphore.makeUnsafe(MAX_CONCURRENT_REQUESTS);

  constructor(config: Config) {
    this.baseUrl = new URL(config.jiraUrl);
    if (!this.baseUrl.pathname.endsWith("/")) this.baseUrl.pathname += "/";
    this.#apiRoot = new URL(`${this.baseUrl.pathname.replace(/\/+$/, "")}/rest/api/2/`, this.baseUrl.origin);
    this.agileRoot = new URL(`${this.baseUrl.pathname.replace(/\/+$/, "")}/rest/agile/1.0/`, this.baseUrl.origin);
    this.#token = config.token;
    this.writesEnabled = config.writesEnabled;
  }

  getJson(path: string, signal: AbortSignal, root: URL = this.#apiRoot) {
    return Effect.suspend(() => this.#getResource(new URL(path, root), signal, "application/json", readJsonBody));
  }

  getBytes(url: URL, signal: AbortSignal, mimeType: string, expectedBytes: number) {
    return this.#getResource(url, signal, mimeType, (response) =>
      readAttachmentBody(response, mimeType, expectedBytes),
    );
  }

  readonly sendJson = Effect.fnUntraced(
    { self: this },
    function* (method: "POST" | "PUT", path: string, body: unknown, callerSignal: AbortSignal) {
      if (!this.writesEnabled) {
        return yield* Effect.fail(new JiraError({ kind: "writes_disabled", message: "Jira writes are disabled." }));
      }

      const url = mutationPath(this.#apiRoot, path);
      const invalidBody = () =>
        new JiraError({ kind: "invalid_input", message: "The Jira mutation body must be valid JSON." });
      const serializedBody = yield* Effect.try({ try: () => JSON.stringify(body), catch: invalidBody });
      if (serializedBody === undefined) return yield* Effect.fail(invalidBody());

      const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const signal = AbortSignal.any([callerSignal, timeoutSignal]);
      let dispatched = false;
      // A definitive HTTP rejection survives cancellation during body handling.
      let rejection: JiraError | undefined;
      const attempt = Effect.gen({ self: this }, function* () {
        if (signal.aborted) return yield* Effect.fail(new JiraCancelled({ reason: abortReason(signal) }));
        dispatched = true;
        const response = yield* this.#execute(
          HttpClientRequest.make(method)(url, {
            acceptJson: true,
            body: HttpBody.raw(serializedBody, { contentType: "application/json" }),
          }),
        );

        if (response.status === 204) return Result.succeed(undefined);
        if ((response.status >= 300 && response.status < 400) || response.status >= 500) {
          yield* cancelBody(response);
          return Result.fail(unknownMutationOutcome());
        }
        if (response.status === 400 || response.status === 422) {
          rejection = validationFailure(undefined, this.#token);
          const errorBody = yield* Effect.catch(readJsonBody(response), () => Effect.void);
          return Result.fail(validationFailure(errorBody, this.#token));
        }
        if (!response.ok) {
          rejection =
            response.status === 409
              ? new JiraError({
                  kind: "conflict",
                  message: "The Jira mutation conflicts with the current issue state.",
                })
              : mapHttpFailure(response.status, response.headers.get("retry-after"), yield* Clock.currentTimeMillis);
          yield* cancelBody(response);
          return Result.fail(rejection);
        }

        return Result.succeed(yield* readJsonBody(response));
      });

      const outcome = yield* withAbort(this.#semaphore.withPermit(Effect.scoped(attempt)), signal).pipe(
        Effect.mapError(
          (error) =>
            rejection ?? (dispatched ? unknownMutationOutcome() : requestError(error, callerSignal, timeoutSignal)),
        ),
      );
      return yield* Effect.fromResult(outcome);
    },
    jiraFailures,
  );

  #execute(request: HttpClientRequest.HttpClientRequest) {
    return Effect.gen({ self: this }, function* () {
      const client = HttpClient.withScope(yield* HttpClient.HttpClient);
      const response = yield* client.execute(HttpClientRequest.bearerToken(request, this.#token));
      // Keep the original stream so the bounded readers can stop as soon as the limit is exceeded.
      return yield* Effect.fromOption(HttpClientResponse.toWeb(response));
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    );
  }

  #getResource<T>(
    url: URL,
    callerSignal: AbortSignal,
    accept: string,
    readResponse: (response: Response) => Effect.Effect<T, unknown>,
  ): Effect.Effect<T, JiraRequestError> {
    return Effect.gen({ self: this }, function* () {
      const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const signal = AbortSignal.any([callerSignal, timeoutSignal]);
      let totalRetryWaitMs = 0;

      for (let attempt = 0; attempt <= MAX_READ_RETRIES; attempt += 1) {
        const request = Effect.gen({ self: this }, function* (): Effect.fn.Return<
          HttpAttempt<T>,
          unknown,
          Scope.Scope
        > {
          const response = yield* this.#execute(HttpClientRequest.get(url, { accept }));
          if (response.ok) return { kind: "success", value: yield* readResponse(response) };

          yield* cancelBody(response);
          const retryAfter = response.headers.get("retry-after");
          return {
            kind: isRetryable(response.status) && attempt < MAX_READ_RETRIES ? "retry" : "failure",
            status: response.status,
            retryAfter,
          };
        });
        const outcome = yield* withAbort(this.#semaphore.withPermit(Effect.scoped(request)), signal).pipe(
          Effect.mapError((error) => requestError(error, callerSignal, timeoutSignal)),
        );
        if (outcome.kind === "success") return outcome.value;

        const now = yield* Clock.currentTimeMillis;
        const remainingBudgetMs = MAX_TOTAL_RETRY_DELAY_MS - totalRetryWaitMs;
        const waitMs =
          outcome.kind === "retry"
            ? retryDelay(outcome.retryAfter, attempt, now)
            : isRetryable(outcome.status)
              ? parseRetryAfter(outcome.retryAfter, now)
              : undefined;
        if (waitMs !== undefined && waitMs > remainingBudgetMs && outcome.status !== 429) {
          return yield* Effect.fail(
            new JiraError({
              kind: "throttled",
              message: "Jira requested a retry outside the five-second retry budget.",
              retryAfterMs: waitMs,
            }),
          );
        }
        if (outcome.kind === "failure" || waitMs === undefined || waitMs > remainingBudgetMs) {
          return yield* Effect.fail(mapHttpFailure(outcome.status, outcome.retryAfter, now));
        }

        yield* withAbort(Effect.sleep(waitMs), signal).pipe(
          Effect.mapError((error) => requestError(error, callerSignal, timeoutSignal)),
        );
        totalRetryWaitMs += waitMs;
      }
      return yield* Effect.fail(
        new JiraError({
          kind: "unavailable",
          message: "Jira did not return a response after the allowed retries.",
        }),
      );
    });
  }
}
