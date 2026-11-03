import { JiraError, unexpected } from "./core.js";

const MAX_UPSTREAM_BYTES = 8 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 128 * 1024;

export async function readJsonBody(response: Response): Promise<unknown> {
  const contentType = response.headers.get("content-type")?.toLocaleLowerCase() ?? "";
  if (!contentType.includes("application/json") && !contentType.includes("+json")) {
    throw new JiraError({ kind: "unexpected_response", message: "Jira returned a non-JSON response. Check the base URL and authentication." });
  }
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_UPSTREAM_BYTES) {
    void response.body?.cancel().catch(() => undefined);
    throw new JiraError({ kind: "response_too_large", message: "The Jira response exceeds the 8 MiB request limit." });
  }
  if (response.body === null) throw new JiraError({ kind: "unexpected_response", message: "Jira returned an empty response." });
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    length += next.value.byteLength;
    if (length > MAX_UPSTREAM_BYTES) {
      void reader.cancel().catch(() => undefined);
      throw new JiraError({ kind: "response_too_large", message: "The Jira response exceeds the 8 MiB request limit." });
    }
    chunks.push(next.value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new JiraError({ kind: "unexpected_response", message: "Jira returned invalid UTF-8 JSON." });
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new JiraError({ kind: "unexpected_response", message: "Jira returned malformed JSON." });
  }
}

export function normalizeMimeType(value: string): string {
  return value.split(";", 1)[0]!.trim().toLocaleLowerCase();
}

export async function readAttachmentBody(response: Response, expectedMimeType: string, expectedBytes: number): Promise<Uint8Array> {
  const responseMimeType = response.headers.get("content-type");
  if (responseMimeType === null || normalizeMimeType(responseMimeType) !== expectedMimeType) {
    throw unexpected("attachment content type did not match its Jira metadata");
  }
  const contentLengthValue = response.headers.get("content-length");
  if (contentLengthValue !== null) {
    const contentLength = Number(contentLengthValue);
    if (!Number.isSafeInteger(contentLength) || contentLength < 0) throw unexpected("attachment content length was invalid");
    if (contentLength > MAX_ATTACHMENT_BYTES) {
      throw new JiraError({ kind: "response_too_large", message: "The attachment exceeds the 128 KiB content retrieval limit." });
    }
  }
  if (response.body === null) throw unexpected("Jira returned an empty attachment response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > MAX_ATTACHMENT_BYTES) {
      void reader.cancel().catch(() => undefined);
      throw new JiraError({ kind: "response_too_large", message: "The attachment exceeds the 128 KiB content retrieval limit." });
    }
    if (size > expectedBytes) {
      void reader.cancel().catch(() => undefined);
      throw unexpected("attachment content exceeded its Jira metadata size");
    }
    chunks.push(part.value);
  }
  if (size !== expectedBytes) throw unexpected("attachment content size did not match its Jira metadata");
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}