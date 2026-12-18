import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { JiraError, unexpected } from "./core.js";

const MAX_UPSTREAM_BYTES = 8 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 128 * 1024;

const jsonText = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

function readBoundedBody(body: ReadableStream<Uint8Array>, limit: number, overflow: (size: number) => JiraError) {
  return Effect.acquireUseRelease(
    Effect.try({ try: () => body.getReader(), catch: (cause) => cause }),
    (reader) =>
      Effect.gen(function* () {
        const chunks: Uint8Array[] = [];
        let size = 0;
        for (;;) {
          const part = yield* Effect.tryPromise({ try: () => reader.read(), catch: (cause) => cause });
          if (part.done) break;
          size += part.value.byteLength;
          if (size > limit) return yield* Effect.fail(overflow(size));
          chunks.push(part.value);
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return bytes;
      }),
    (reader) =>
      Effect.sync(() => {
        void reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }),
  );
}

const oversizedJson = () =>
  new JiraError({ kind: "response_too_large", message: "The Jira response exceeds the 8 MiB request limit." });

export const readJsonBody = Effect.fnUntraced(function* (response: Response) {
  const contentType = response.headers.get("content-type")?.toLocaleLowerCase() ?? "";
  if (!contentType.includes("application/json") && !contentType.includes("+json")) {
    return yield* Effect.fail(
      new JiraError({
        kind: "unexpected_response",
        message: "Jira returned a non-JSON response. Check the base URL and authentication.",
      }),
    );
  }
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_UPSTREAM_BYTES) {
    void response.body?.cancel().catch(() => undefined);
    return yield* Effect.fail(oversizedJson());
  }
  if (response.body === null)
    return yield* Effect.fail(
      new JiraError({ kind: "unexpected_response", message: "Jira returned an empty response." }),
    );
  const bytes = yield* readBoundedBody(response.body, MAX_UPSTREAM_BYTES, oversizedJson);
  const text = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: () => new JiraError({ kind: "unexpected_response", message: "Jira returned invalid UTF-8 JSON." }),
  });
  return yield* Effect.mapError(
    jsonText(text),
    () => new JiraError({ kind: "unexpected_response", message: "Jira returned malformed JSON." }),
  );
});

export function normalizeMimeType(value: string): string {
  return value.split(";", 1)[0]!.trim().toLocaleLowerCase();
}

const oversizedAttachment = () =>
  new JiraError({
    kind: "response_too_large",
    message: "The attachment exceeds the 128 KiB content retrieval limit.",
  });

export const readAttachmentBody = Effect.fnUntraced(function* (
  response: Response,
  expectedMimeType: string,
  expectedBytes: number,
) {
  const responseMimeType = response.headers.get("content-type");
  if (responseMimeType === null || normalizeMimeType(responseMimeType) !== expectedMimeType) {
    return yield* Effect.fail(unexpected("attachment content type did not match its Jira metadata"));
  }
  const contentLengthValue = response.headers.get("content-length");
  if (contentLengthValue !== null) {
    const contentLength = Number(contentLengthValue);
    if (!Number.isSafeInteger(contentLength) || contentLength < 0)
      return yield* Effect.fail(unexpected("attachment content length was invalid"));
    if (contentLength > MAX_ATTACHMENT_BYTES) return yield* Effect.fail(oversizedAttachment());
  }
  if (response.body === null) return yield* Effect.fail(unexpected("Jira returned an empty attachment response"));

  const bytes = yield* readBoundedBody(response.body, Math.min(MAX_ATTACHMENT_BYTES, expectedBytes), (size) =>
    size > MAX_ATTACHMENT_BYTES
      ? oversizedAttachment()
      : unexpected("attachment content exceeded its Jira metadata size"),
  );
  if (bytes.byteLength !== expectedBytes)
    return yield* Effect.fail(unexpected("attachment content size did not match its Jira metadata"));
  return bytes;
});
