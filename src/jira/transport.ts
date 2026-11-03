import { JiraError, unexpected } from "./core.js";
import type { Config, JiraContext } from "./core.js";
import { MAX_ATTACHMENT_BYTES, readAttachmentBody, readJsonBody } from "./bodies.js";

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_CONCURRENT_REQUESTS = 4;
const MAX_READ_RETRIES = 2;
const MAX_TOTAL_RETRY_DELAY_MS = 5_000;

type Waiter = {
  signal: AbortSignal;
  resolve: () => void;
  reject: (reason: unknown) => void;
  onAbort: () => void;
};

class Semaphore {
  readonly #limit: number;
  #active = 0;
  readonly #queue: Waiter[] = [];

  constructor(limit: number) {
    this.#limit = limit;
  }

  async run<T>(signal: AbortSignal, action: () => Promise<T>): Promise<T> {
    await this.#acquire(signal);
    try {
      return await action();
    } finally {
      this.#release();
    }
  }

  #acquire(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(abortReason(signal));
    if (this.#active < this.#limit) {
      this.#active += 1;
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        signal,
        resolve,
        reject,
        onAbort: () => {
          const index = this.#queue.indexOf(waiter);
          if (index !== -1) this.#queue.splice(index, 1);
          signal.removeEventListener("abort", waiter.onAbort);
          reject(abortReason(signal));
        },
      };
      this.#queue.push(waiter);
      signal.addEventListener("abort", waiter.onAbort, { once: true });
    });
  }

  #release(): void {
    this.#active -= 1;
    while (this.#queue.length > 0) {
      const waiter = this.#queue.shift();
      if (waiter === undefined) return;
      waiter.signal.removeEventListener("abort", waiter.onAbort);
      if (waiter.signal.aborted) {
        waiter.reject(abortReason(waiter.signal));
        continue;
      }
      this.#active += 1;
      waiter.resolve();
      return;
    }
  }
}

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

function parseRetryAfter(header: string | null): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (/^[0-9]+$/.test(trimmed)) {
    const milliseconds = Number(trimmed) * 1000;
    return Number.isFinite(milliseconds) ? Math.min(Number.MAX_SAFE_INTEGER, milliseconds) : Number.MAX_SAFE_INTEGER;
  }
  const date = Date.parse(trimmed);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

function retryDelay(header: string | null, attempt: number): number {
  return parseRetryAfter(header) ?? 250 * 2 ** attempt;
}

function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortReason(signal));
      return;
    }
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timeout);
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function mapHttpFailure(status: number, retryAfter: string | null): JiraError {
  if (status === 400) return new JiraError({ kind: "invalid_input", message: "Jira rejected the request. Check the JQL, field names, and values." });
  if (status === 401) return new JiraError({ kind: "unauthenticated", message: "Jira rejected the configured personal access token." });
  if (status === 403) return new JiraError({ kind: "forbidden", message: "The Jira user does not have access to this operation." });
  if (status === 404) return new JiraError({ kind: "not_found_or_hidden", message: "The Jira issue or resource was not found or is hidden from this user." });
  if (status === 429) {
    const delayMs = parseRetryAfter(retryAfter);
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeValidationText(value: string, token: string): string {
  let sanitized = value
    .replace(/\b(?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:(?:bearer|basic)\s+)?[^"'\s,;}]+/gi, "authorization: [redacted]")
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
  if (Array.isArray(value) && value.every(item => typeof item === "string")) return value.join("; ");
  return undefined;
}

function validationFailure(body: unknown, token: string): JiraError {
  const base = {
    kind: "field_validation" as const,
    message: "Jira rejected one or more requested field values.",
    source: "server" as const,
  };
  const bodyRecord = isRecord(body) ? body : undefined;
  const rawMessages = Array.isArray(bodyRecord?.errorMessages)
    ? bodyRecord.errorMessages.filter((message): message is string => typeof message === "string")
    : [];
  if (rawMessages.length === 0 && typeof bodyRecord?.message === "string") rawMessages.push(bodyRecord.message);

  const messages: string[] = [];
  for (const rawMessage of rawMessages.slice(0, MAX_VALIDATION_ITEMS)) {
    const candidateMessages = [...messages, sanitizeValidationText(rawMessage, token)];
    if (Buffer.byteLength(JSON.stringify({ ...base, messages: candidateMessages }), "utf8") > MAX_VALIDATION_BYTES) break;
    messages.push(candidateMessages[candidateMessages.length - 1]!);
  }

  const entries: Array<[string, string]> = [];
  const rawErrors = isRecord(bodyRecord?.errors) ? bodyRecord.errors : {};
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
  const invalidPath = () => new JiraError({
    kind: "invalid_input",
    message: "The Jira mutation path must be relative to the configured Jira REST API root.",
  });
  if (path.length === 0 || path.startsWith("/") || path.includes("\\") || path.includes("?") || path.includes("#")
    || /[\u0000-\u001f]/.test(path) || /^[a-z][a-z0-9+.-]*:/i.test(path)) {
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
  if (url.origin !== apiRoot.origin || !url.pathname.startsWith(apiRoot.pathname)
    || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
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
  readonly #semaphore = new Semaphore(MAX_CONCURRENT_REQUESTS);

  constructor(config: Config) {
    this.baseUrl = new URL(config.jiraUrl);
    if (!this.baseUrl.pathname.endsWith("/")) this.baseUrl.pathname += "/";
    this.#apiRoot = new URL(`${this.baseUrl.pathname.replace(/\/+$/, "")}/rest/api/2/`, this.baseUrl.origin);
    this.agileRoot = new URL(`${this.baseUrl.pathname.replace(/\/+$/, "")}/rest/agile/1.0/`, this.baseUrl.origin);
    this.#token = config.token;
    this.writesEnabled = config.writesEnabled;
  }

  async getJson(path: string, callerSignal: AbortSignal, root: URL = this.#apiRoot): Promise<unknown> {
    return this.#getResource(new URL(path, root), callerSignal, "application/json", readJsonBody);
  }

  async getBytes(url: URL, callerSignal: AbortSignal, mimeType: string, expectedBytes: number): Promise<Uint8Array> {
    return this.#getResource(url, callerSignal, mimeType, response => readAttachmentBody(response, mimeType, expectedBytes));
  }

  async sendJson(method: "POST" | "PUT", path: string, body: unknown, callerSignal: AbortSignal): Promise<unknown> {
    if (!this.writesEnabled) {
      throw new JiraError({ kind: "writes_disabled", message: "Jira writes are disabled." });
    }

    const url = mutationPath(this.#apiRoot, path);
    let serializedBody: string | undefined;
    try {
      serializedBody = JSON.stringify(body);
    } catch {
      throw new JiraError({ kind: "invalid_input", message: "The Jira mutation body must be valid JSON." });
    }
    if (serializedBody === undefined) {
      throw new JiraError({ kind: "invalid_input", message: "The Jira mutation body must be valid JSON." });
    }

    const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = AbortSignal.any([callerSignal, timeoutSignal]);
    let dispatched = false;
    let outcome: { kind: "success"; value: unknown } | { kind: "failure"; error: JiraError };
    try {
      outcome = await this.#semaphore.run(signal, async () => {
        if (signal.aborted) throw abortReason(signal);
        dispatched = true;
        const response = await fetch(url, {
          method,
          headers: {
            accept: "application/json",
            authorization: `Bearer ${this.#token}`,
            "content-type": "application/json",
          },
          body: serializedBody,
          redirect: "manual",
          signal,
        });

        if (response.status === 204) return { kind: "success", value: undefined };
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel().catch(() => undefined);
          return { kind: "failure", error: unknownMutationOutcome() };
        }
        if (response.status >= 500) {
          await response.body?.cancel().catch(() => undefined);
          return { kind: "failure", error: unknownMutationOutcome() };
        }
        if (response.status === 400 || response.status === 422) {
          let errorBody: unknown;
          try {
            errorBody = await readJsonBody(response);
          } catch {
            return { kind: "failure", error: validationFailure(undefined, this.#token) };
          }
          return { kind: "failure", error: validationFailure(errorBody, this.#token) };
        }
        if (!response.ok) {
          const failure = response.status === 409
            ? new JiraError({ kind: "conflict", message: "The Jira mutation conflicts with the current issue state." })
            : mapHttpFailure(response.status, response.headers.get("retry-after"));
          await response.body?.cancel().catch(() => undefined);
          return { kind: "failure", error: failure };
        }
        return { kind: "success", value: await readJsonBody(response) };
      });
    } catch (error) {
      if (dispatched) throw unknownMutationOutcome();
      if (callerSignal.aborted) throw abortReason(callerSignal);
      if (timeoutSignal.aborted) throw new JiraError({ kind: "timeout", message: "The Jira request timed out." });
      if (error instanceof JiraError) throw error;
      throw new JiraError({ kind: "unavailable", message: "Jira could not be reached." });
    }
    if (outcome.kind === "failure") throw outcome.error;
    return outcome.value;
  }

  async #getResource<T>(url: URL, callerSignal: AbortSignal, accept: string, readResponse: (response: Response) => Promise<T>): Promise<T> {
    const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = AbortSignal.any([callerSignal, timeoutSignal]);
    let totalRetryWaitMs = 0;

    for (let attempt = 0; attempt <= MAX_READ_RETRIES; attempt += 1) {
      let outcome: HttpAttempt<T>;
      try {
        outcome = await this.#semaphore.run(signal, async () => {
          const response = await fetch(url, {
            method: "GET",
            headers: {
              accept,
              authorization: `Bearer ${this.#token}`,
            },
            redirect: "manual",
            signal,
          });

          const retryAfter = response.headers.get("retry-after");
          if (isRetryable(response.status) && attempt < MAX_READ_RETRIES) {
            await response.body?.cancel().catch(() => undefined);
            return { kind: "retry", status: response.status, retryAfter };
          }
          if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            return { kind: "failure", status: response.status, retryAfter };
          }
          return { kind: "success", value: await readResponse(response) };
        });
      } catch (error) {
        if (callerSignal.aborted) throw abortReason(callerSignal);
        if (timeoutSignal.aborted) throw new JiraError({ kind: "timeout", message: "The Jira request timed out." });
        if (error instanceof JiraError) throw error;
        throw new JiraError({ kind: "unavailable", message: "Jira could not be reached." });
      }

      if (outcome.kind === "success") return outcome.value;
      if (outcome.kind === "failure") {
        const requestedWaitMs = parseRetryAfter(outcome.retryAfter);
        if (isRetryable(outcome.status) && requestedWaitMs !== undefined
          && requestedWaitMs > MAX_TOTAL_RETRY_DELAY_MS - totalRetryWaitMs) {
          if (outcome.status === 429) throw mapHttpFailure(outcome.status, outcome.retryAfter);
          throw new JiraError({
            kind: "throttled",
            message: "Jira requested a retry outside the five-second retry budget.",
            retryAfterMs: requestedWaitMs,
          });
        }
        throw mapHttpFailure(outcome.status, outcome.retryAfter);
      }

      // Honor Retry-After exactly. If Jira asks for more than the remaining
      // aggregate retry budget, return the wait guidance instead of retrying early.
      const waitMs = retryDelay(outcome.retryAfter, attempt);
      const remainingBudgetMs = MAX_TOTAL_RETRY_DELAY_MS - totalRetryWaitMs;
      if (waitMs > remainingBudgetMs) {
        if (outcome.status === 429) throw mapHttpFailure(outcome.status, outcome.retryAfter);
        throw new JiraError({
          kind: "throttled",
          message: "Jira requested a retry outside the five-second retry budget.",
          retryAfterMs: waitMs,
        });
      }

      await delay(waitMs, signal).catch(error => {
        if (callerSignal.aborted) throw abortReason(callerSignal);
        if (timeoutSignal.aborted) throw new JiraError({ kind: "timeout", message: "The Jira request timed out." });
        throw error;
      });
      totalRetryWaitMs += waitMs;
    }
    throw new JiraError({ kind: "unavailable", message: "Jira did not return a response after the allowed retries." });
  }
}