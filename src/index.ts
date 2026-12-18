import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { JiraClient, readConfig } from "./jira.js";
import { createServer } from "./server.js";
import { readToolScope } from "./scope.js";

export const startServer = Effect.fnUntraced(function* (
  env: Record<string, string | undefined> = process.env,
  query = "",
  transport = new StdioServerTransport(),
) {
  const { config, scope } = yield* Effect.try({
    try: () => ({ config: readConfig(env), scope: readToolScope(env, query) }),
    catch: (error) => error,
  });
  const server = yield* createServer(new JiraClient(config), config.writesEnabled, scope);
  return yield* Effect.acquireRelease(
    Effect.sync(() =>
      serveStdio(() => server, {
        transport,
        legacy: "serve",
        onerror: () => console.error("MCP transport error."),
      }),
    ),
    (handle) =>
      Effect.tryPromise(() => handle.close()).pipe(Effect.catch(() => Console.error("MCP transport shutdown failed."))),
  );
});

const main = Effect.gen(function* () {
  if (process.argv.length > 3) return yield* Effect.fail(new Error("Expected at most one query argument."));
  const transport = new StdioServerTransport();
  yield* startServer(process.env, process.argv[2], transport);

  yield* Effect.callback<void>((resume) => {
    // Keep the SDK's cleanup when the client closes stdin.
    const onclose = transport.onclose;
    transport.onclose = () => {
      onclose?.();
      resume(Effect.void);
    };
  });
}).pipe(Effect.scoped);

const entryPath = process.argv[1];
if (entryPath !== undefined && fileURLToPath(import.meta.url) === resolve(entryPath)) {
  NodeRuntime.runMain(main, {
    disableErrorReporting: true,
    teardown(exit) {
      // Let Node drain pending I/O and exit naturally on EOF or a shutdown signal.
      if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
        const error = Cause.squash(exit.cause);
        console.error(error instanceof Error ? error.message : "MCP server startup failed.");
        process.exitCode = 1;
      }
    },
  });
}
