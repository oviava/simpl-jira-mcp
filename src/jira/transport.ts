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

export class JiraTransport implements JiraContext {
  readonly baseUrl: URL;
  readonly agileRoot: URL;
  readonly #apiRoot: URL;
  readonly #token: string;
  readonly #semaphore = new Semaphore(MAX_CONCURRENT_REQUESTS);

  constructor(config: Config) {
    this.baseUrl = new URL(config.jiraUrl);
    if (!this.baseUrl.pathname.endsWith("/")) this.baseUrl.pathname += "/";
    this.#apiRoot = new URL(`${this.baseUrl.pathname.replace(/\/+$/, "")}/rest/api/2/`, this.baseUrl.origin);
    this.agileRoot = new URL(`${this.baseUrl.pathname.replace(/\/+$/, "")}/rest/agile/1.0/`, this.baseUrl.origin);
    this.#token = config.token;
  }

  async getJson(path: string, callerSignal: AbortSignal, root: URL = this.#apiRoot): Promise<unknown> {
    return this.#getResource(new URL(path, root), callerSignal, "application/json", readJsonBody);
  }

  async getBytes(url: URL, callerSignal: AbortSignal, mimeType: string, expectedBytes: number): Promise<Uint8Array> {
    return this.#getResource(url, callerSignal, mimeType, response => readAttachmentBody(response, mimeType, expectedBytes));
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