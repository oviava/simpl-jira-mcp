import * as z from "zod/v4";
import { JiraError, unexpected } from "./core.js";
import type { Page, PageEvidence, ReadResult, ValueOmission } from "./core.js";
import { userNameSchema, type JsonValue, type ToolName, type Updated } from "../schemas.js";

export const MAX_TOOL_BYTES = 220 * 1024;
const MAX_MIRRORED_READ_BYTES = 56 * 1024;
export const MAX_FIELD_BYTES = 12 * 1024;

export function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw unexpected(`${label} was not an object`);
  }
  return value as Record<string, unknown>;
}

export function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw unexpected(`${label} was not an array`);
  return value;
}

export function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw unexpected(`${label} was missing`);
  return value;
}

export function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function requiredBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw unexpected(`${label} was missing`);
  return value;
}

export function requiredNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw unexpected(`${label} was missing`);
  return value;
}

export function requiredId<T extends z.ZodType>(schema: T, value: unknown, label: string): z.output<T> {
  const direct = schema.safeParse(value);
  if (direct.success) return direct.data;
  const parsed = schema.safeParse(typeof value === "number" ? String(value) : value ?? "");
  if (!parsed.success) throw unexpected(`${label} was invalid`);
  return parsed.data;
}

export function fromUpstream<T extends z.ZodType>(schema: T, value: unknown, label: string): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) throw unexpected(`${label} did not match the expected shape`);
  return result.data;
}

export function jsonRecord(value: unknown, label: string): Record<string, JsonValue> {
  const parsed = z.record(z.string(), z.unknown()).safeParse(value);
  if (!parsed.success) throw unexpected(`${label} was not an object`);
  for (const item of Object.values(parsed.data)) {
    if (!isJsonValue(item)) throw unexpected(`${label} contained a non-JSON value`);
  }
  return parsed.data as Record<string, JsonValue>;
}

export function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (typeof value !== "object") return false;
  return Object.values(value as Record<string, unknown>).every(isJsonValue);
}

export function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, item]) => [key, canonicalJsonValue(item)]));
}

export function makeTextWindow(
  rawValue: unknown,
  updated: Updated,
  offset: number,
  length: number,
): { text: string; encoding: "plain" | "json"; offset: number; returnedCount: number; totalCodePoints: number; updated: Updated; complete: boolean; nextOffset?: number } {
  const isString = typeof rawValue === "string";
  const encoding = isString ? "plain" as const : "json" as const;
  const text = isString ? rawValue : JSON.stringify(canonicalJsonValue(rawValue));
  if (text === undefined) throw unexpected("recovery value was not JSON encodable");
  const codePoints = Array.from(text);
  const part = codePoints.slice(offset, offset + length).join("");
  const nextOffset = offset + Array.from(part).length;
  const complete = nextOffset >= codePoints.length;
  return {
    text: part,
    encoding,
    offset,
    returnedCount: Array.from(part).length,
    totalCodePoints: codePoints.length,
    updated,
    complete,
    ...(complete ? {} : { nextOffset }),
  };
}

export function mappedUser(value: unknown): { displayName: string; name?: string; active?: boolean } | null {
  if (value === null || value === undefined) return null;
  const user = record(value, "user");
  const displayName = optionalString(user.displayName) ?? optionalString(user.name) ?? "Unknown user";
  const name = optionalString(user.name);
  const active = typeof user.active === "boolean" ? user.active : undefined;
  return {
    displayName,
    ...(name === undefined || !userNameSchema.safeParse(name).success ? {} : { name }),
    ...(active === undefined ? {} : { active }),
  };
}

export function byteLength(value: unknown): number {
  const encoded = JSON.stringify(value);
  return Buffer.byteLength(encoded ?? "null", "utf8");
}

// A structured read is sent twice: once as an object and once as a JSON
// string inside TextContent. Include its extra escaping when packing pages
// or omitting fields; leave headroom for the summary and MCP metadata.
export function fitsMirroredReadResult(value: unknown): boolean {
  const json = JSON.stringify(value);
  return Buffer.byteLength(json, "utf8") + byteLength(json) <= MAX_MIRRORED_READ_BYTES;
}

export function pageFromArray<T>(items: T[], startAt: number, maxResults: number): Page<T> {
  const pageItems = items.slice(startAt, startAt + maxResults);
  const total = items.length;
  const hasMore = startAt + pageItems.length < total;
  return {
    items: pageItems,
    startAt,
    returnedCount: pageItems.length,
    hasMore,
    ...(hasMore ? { nextStartAt: startAt + pageItems.length } : {}),
    upstream: { source: "catalog", total },
  };
}

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function sortByIdAndName<T extends { id: string; name: string }>(items: T[]): T[] {
  return items.sort((left, right) => compareText(left.id, right.id) || compareText(left.name, right.name));
}

export function pageFromUpstream<T>(
  items: T[], startAt: number, total: number | undefined, isLast: boolean | undefined,
): Page<T> {
  const returnedCount = items.length;
  const evidence: PageEvidence = total !== undefined
    ? { source: "total", total }
    : isLast !== undefined
      ? { source: "isLast", isLast }
      : { source: "unknown" };
  const hasMore = total !== undefined
    ? startAt + returnedCount < total
    : isLast !== undefined
      ? !isLast
      : "unknown";
  if (hasMore === true && returnedCount === 0) {
    throw unexpected("Jira marked an empty page as incomplete");
  }
  return {
    items,
    startAt,
    returnedCount,
    hasMore,
    ...(hasMore === true ? { nextStartAt: startAt + returnedCount } : {}),
    upstream: evidence,
  };
}

export function pageFromAgile<T>(
  items: T[], response: Record<string, unknown>, fallbackStartAt: number,
): Page<T> {
  const startAt = typeof response.startAt === "number" && Number.isInteger(response.startAt) && response.startAt >= 0
    ? response.startAt
    : fallbackStartAt;
  const total = typeof response.total === "number" && Number.isInteger(response.total) && response.total >= 0
    ? response.total
    : undefined;
  const isLast = typeof response.isLast === "boolean" ? response.isLast : undefined;
  if (isLast === undefined) return pageFromUpstream(items, startAt, total, undefined);
  if (!isLast && items.length === 0) throw unexpected("Jira marked an empty Agile page as incomplete");
  const hasMore = !isLast;
  return {
    items,
    startAt,
    returnedCount: items.length,
    hasMore,
    ...(hasMore ? { nextStartAt: startAt + items.length } : {}),
    upstream: { source: "isLast", isLast, ...(total === undefined ? {} : { total }) },
  };
}

export function resizedPage<T>(page: Page<T>, count: number): Page<T> {
  const { nextStartAt: _previousNext, ...position } = page;
  const items = page.items.slice(0, count);
  const returnedCount = items.length;
  const trimmed = returnedCount < page.items.length;
  let hasMore: true | false | "unknown";
  if (page.upstream.source === "total" || page.upstream.source === "catalog") {
    hasMore = page.startAt + returnedCount < page.upstream.total;
  } else if (page.upstream.source === "isLast") {
    hasMore = trimmed || !page.upstream.isLast;
  } else {
    hasMore = trimmed ? true : page.hasMore;
  }
  return {
    ...position,
    items,
    returnedCount,
    hasMore,
    ...(hasMore === true ? { nextStartAt: page.startAt + returnedCount } : {}),
  };
}

export function createReadResult<T>(data: T, jiraUrl: string, omissions: ValueOmission[] = []): ReadResult<T> {
  return {
    data,
    provenance: { jiraUrl, observedAt: new Date().toISOString() },
    omissions,
  };
}

export function catalogItemId(value: unknown): string {
  const item = record(value, "catalog item");
  for (const key of ["id", "key", "name"]) {
    const candidate = item[key];
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
    if (typeof candidate === "number" && Number.isFinite(candidate)) return String(candidate);
  }
  throw new JiraError({ kind: "unexpected_response", message: "A large Jira item did not include a usable identifier." });
}

export function fitPageResult<T>(result: ReadResult<Page<T>>, tool: ToolName): ReadResult<Page<T>> {
  let page = result.data;
  while (!fitsMirroredReadResult({ ...result, data: page })) {
    if (page.items.length === 0) {
      throw new JiraError({
        kind: "response_too_large",
        message: "The Jira result exceeds the MCP response limit. Select fewer fields or a smaller page.",
      });
    }
    if (page.items.length === 1) {
      throw new JiraError({
        kind: "result_too_large",
        message: "A Jira catalog item cannot fit within the MCP response limit. Request a smaller item or inspect it with a dedicated read tool.",
        resource: { kind: "catalog_item", tool, id: catalogItemId(page.items[0]), startAt: page.startAt },
      });
    }
    const keptCount = page.items.length - 1;
    page = resizedPage(page, page.items.length - 1);
    result = {
      ...result,
      omissions: result.omissions.filter(omission => {
        const index = /^data\.items\[(\d+)\]/.exec(omission.path)?.[1];
        return index === undefined || Number(index) < keptCount;
      }),
    };
  }
  return { ...result, data: page };
}

export function fitNestedPageResult<TItem, T extends { page: Page<TItem> }>(result: ReadResult<T>, tool: ToolName): ReadResult<T> {
  let current = result;
  while (!fitsMirroredReadResult(current)) {
    const page = current.data.page;
    if (page.items.length === 0) {
      throw new JiraError({ kind: "response_too_large", message: "The Jira metadata exceeds the MCP response limit. Request a smaller page." });
    }
    if (page.items.length === 1) {
      throw new JiraError({
        kind: "result_too_large",
        message: "A Jira metadata item cannot fit within the MCP response limit. Request a smaller page or a narrower metadata selection.",
        resource: { kind: "catalog_item", tool, id: catalogItemId(page.items[0]), startAt: page.startAt },
      });
    }
    current = { ...current, data: { ...current.data, page: resizedPage(page, page.items.length - 1) } };
  }
  return current;
}

export function asNamedValue(value: unknown, label: string): { id: string; name: string } {
  const item = record(value, label);
  return { id: requiredString(String(item.id ?? ""), `${label}.id`), name: requiredString(item.name, `${label}.name`) };
}