import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";

const entry = resolve("dist/index.js");

test("startup errors go to stderr and exit with code 1", () => {
  for (const [args, message] of [
    [[], "JIRA_URL is required."],
    [["first", "second"], "Expected at most one query argument."],
  ] as const) {
    const result = spawnSync(process.execPath, [entry, ...args], { env: {}, encoding: "utf8", timeout: 10000 });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, message + "\n");
  }
});

for (const shutdown of ["EOF", "SIGINT", "SIGTERM"] as const) {
  test(`stdio exits cleanly on ${shutdown}`, async () => {
    const child = spawn(process.execPath, [entry], {
      env: { JIRA_URL: "https://jira.example.com", JIRA_KEY: "test-token" },
      timeout: 10000,
      killSignal: "SIGKILL",
    });
    const stderr = text(child.stderr);
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stdout.once("data", () => {
      if (shutdown === "EOF") child.stdin.end();
      else child.kill(shutdown);
    });
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
      }) + "\n",
    );
    assert.deepEqual(await once(child, "close"), [0, null], await stderr);
    assert.equal(await stderr, "");
    assert.equal(JSON.parse(stdout).result.protocolVersion, "2025-11-25");
  });
}
