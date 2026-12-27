// The real read-only enforcement: allowedTools only auto-approves in the Claude SDK; `tools` removes tools.
// A test asserting allowedTools alone would pass even if claude.ts never sent `tools`.
import { test, mock } from "node:test";
import assert from "node:assert/strict";

const seen = [];
mock.module("@anthropic-ai/claude-agent-sdk", {
  namedExports: {
    query: async function* ({ options }) {
      seen.push(options);
      yield { type: "result", subtype: "success", is_error: false, result: "", session_id: "s", total_cost_usd: 0, num_turns: 1, usage: {} };
    },
  },
});
const { claudeProvider } = await import("../../dist/providers/claude.js");

const run = (allowedTools, mode, extra) =>
  claudeProvider.run({ prompt: "p", model: "m", cwd: ".", allowedTools, permissionMode: "acceptEdits", maxTurns: 1, mode, ...extra });

test("claude adapter: a list without Write becomes the hard tool set", async () => {
  await run(["Read", "Glob", "Grep"]);
  assert.deepEqual(seen.at(-1).tools, ["Read", "Glob", "Grep"]);
});

test("claude adapter: a read-only agent loads none of the user's connected services", async () => {
  for (const [tools, mode] of [[["Read", "Glob", "Grep"], "review"], [["Read", "Glob", "Grep"], "build"], [["Read", "Glob", "Grep", "Bash"], "review"]]) {
    await run(tools, mode);
    assert.equal(seen.at(-1).strictMcpConfig, true, `${tools} in ${mode}`);
    assert.deepEqual(seen.at(-1).mcpServers, {});
    assert.equal(seen.at(-1).env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1", "nor the notes Claude keeps for the project");
    assert.equal(seen.at(-1).env.PATH, process.env.PATH, "env replaces the environment, so it must hold all of it");
  }
});

test("claude adapter: writers keep the SDK default tool set and their connected services", async () => {
  await run(["Read", "Write", "Edit", "Bash"]);
  assert.equal(seen.at(-1).tools, undefined);
  assert.equal("strictMcpConfig" in seen.at(-1), false);
  assert.equal("mcpServers" in seen.at(-1), false);
  assert.equal("env" in seen.at(-1), false);
});

test("claude adapter: review mode loads user settings only; other modes leave settingSources absent", async () => {
  await run(["Read"], "review");
  assert.deepEqual(seen.at(-1).settingSources, ["user"]);
  for (const mode of ["build", "improve", undefined]) {
    await run(["Read"], mode);
    assert.equal("settingSources" in seen.at(-1), false, `mode ${mode}`);
  }
});

test("claude adapter: projectFiles false leaves the project's files out in every mode", async () => {
  for (const mode of ["build", "improve", undefined]) {
    await run(["Read"], mode, { projectFiles: false });
    assert.deepEqual(seen.at(-1).settingSources, ["user"], `mode ${mode}`);
    await run(["Read"], mode, { projectFiles: true });
    assert.equal("settingSources" in seen.at(-1), false, `mode ${mode}`);
  }
});
