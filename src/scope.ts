import * as Schema from "effect/Schema";

const toolset = Schema.Literals(["issues", "activity", "catalogs", "agile", "issue_metadata", "writes"]);
const isToolset = Schema.is(toolset);
const isBooleanFlag = Schema.is(Schema.Literals(["true", "false"]));
export type Toolset = typeof toolset.Type;

export type ToolScope = {
  readOnly?: boolean;
  toolsets?: ReadonlySet<Toolset>;
  allowedToolsets?: ReadonlySet<Toolset>;
  allowedTools?: ReadonlySet<string>;
};

function names(value: string): Set<string> {
  return new Set(value.split(",").map((name) => name.trim()));
}

function selectToolsets(value: string, setting: string): Set<Toolset> {
  const selected = names(value);
  for (const name of selected) {
    if (!isToolset(name)) throw new Error(`${setting} contains an unknown toolset.`);
  }
  return new Set(toolset.literals.filter((name) => selected.has(name)));
}

export function readToolScope(env: Record<string, string | undefined>, query = ""): ToolScope {
  if (query !== "" && !query.startsWith("?")) throw new Error("Expected a query argument beginning with ?.");
  const params = new URLSearchParams(query);
  for (const [key] of params) {
    if ((key !== "read_only" && key !== "toolsets") || params.getAll(key).length !== 1) {
      throw new Error("Expected unique read_only and toolsets query parameters.");
    }
  }
  const readOnly = params.get("read_only");
  if (readOnly !== null && !isBooleanFlag(readOnly)) {
    throw new Error("read_only must be true or false.");
  }
  const requested = params.get("toolsets");
  return {
    readOnly: readOnly === "true",
    ...(requested === null ? {} : { toolsets: selectToolsets(requested, "toolsets") }),
    ...(env.JIRA_TOOLSETS === undefined ? {} : { allowedToolsets: selectToolsets(env.JIRA_TOOLSETS, "JIRA_TOOLSETS") }),
    ...(env.JIRA_ALLOWED_TOOLS === undefined
      ? {}
      : { allowedTools: env.JIRA_ALLOWED_TOOLS.trim() === "" ? new Set() : names(env.JIRA_ALLOWED_TOOLS) }),
  };
}
