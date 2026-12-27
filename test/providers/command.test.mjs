import { after, mock, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = realpathSync(mkdtempSync(join(tmpdir(), "hk-command-")));
after(() => rmSync(root, { recursive: true, force: true }));
const ledger = join(root, "ledger.jsonl");
process.env.HIVEKIT_LEDGER = ledger;
const query = mock.fn(async function* () { throw new Error("unexpected Claude call"); });
mock.module("@anthropic-ai/claude-agent-sdk", { namedExports: { query } });
const { getProvider } = await import("../../dist/providers/index.js");
const { runAgent, TIERS } = await import("../../dist/sdk-utils.js");

const lines = (file) => readFileSync(file, "utf8").trim().split("\n").map((s) => JSON.parse(s));
const cli = ["--import", resolve("test/helpers/register-stub.mjs"), resolve("dist/index.js")];

function fixture(body) {
  const cwd = mkdtempSync(join(root, "work space-"));
  const command = join(cwd, "agent $test.cjs");
  const seen = join(cwd, "calls");
  writeFileSync(command, `#!/usr/bin/env node
const fs = require("node:fs");
const { dirname } = require("node:path");
const [access, cwd, prompt, answer] = process.argv.slice(2);
const role = process.env.HIVEKIT_ROLE;
const text = fs.readFileSync(prompt, "utf8");
fs.appendFileSync("calls", JSON.stringify({
  args: process.argv.slice(2), pwd: process.cwd(), role, text,
  mode: fs.statSync(dirname(prompt)).mode & 0o777,
  leaked: Object.keys(process.env).filter(k => /^(ANTHROPIC_|HIVEKIT_COMMAND_|CLAUDE_CODE_OAUTH_TOKEN$)/.test(k)),
}) + "\\n");
${body}
`, { mode: 0o700 });
  const env = {
    HOME: cwd, PATH: process.env.PATH, HIVE_ADMIT: "1", HIVEKIT_RUNS_DIR: join(cwd, "registry"),
    HIVEKIT_LEDGER: join(cwd, "ledger"), HIVEKIT_TEST_SDK_LOG: join(cwd, "sdk-log"),
    HIVEKIT_PROVIDER: "command", HIVEKIT_COMMAND: command,
  };
  const run = (extra = {}, args = ["--mode", "build", "build something"]) =>
    spawnSync(process.execPath, [...cli, ...args], { cwd, encoding: "utf8", env: { ...env, ...extra }, timeout: 15_000 });
  return { cwd, command, seen, env, run };
}

function useEnv(t, values) {
  const saved = { ...process.env };
  for (const k of Object.keys(saved)) {
    if (/^HIVEKIT_(PROVIDER|COMMAND|MAX_USD_PER_AGENT)/.test(k)) delete process.env[k];
  }
  Object.assign(process.env, values);
  t.after(() => {
    for (const k of Object.keys(values)) delete process.env[k];
    Object.assign(process.env, saved);
  });
}

test("command receives literal arguments, a private prompt, role and filtered env, and returns the exact answer", async (t) => {
  const { cwd, command, seen } = fixture(`
    process.stdout.write("ignored".repeat(200000));
    fs.writeFileSync(answer, "  answer @file\\r\\n\\n");
  `);
  useEnv(t, {
    HIVEKIT_COMMAND: command, HIVEKIT_PROVIDER: "command", HIVEKIT_ROLE: "old",
    ANTHROPIC_API_KEY: "a", ANTHROPIC_OTHER: "b", CLAUDE_CODE_OAUTH_TOKEN: "c",
    HIVEKIT_COMMAND_SECRET: "d", HIVEKIT_COMMAND_TIMEOUT_MINUTES: "1",
  });
  const prompt = "line 1\n@file $(echo literal)\r\n";
  const dirs = new Set();
  for (const [allowedTools, access] of [[["Read", "Bash"], "read-only"], [[], "read-only"], [["Write"], "write"], [["Read", "Edit"], "write"]]) {
    const out = await runAgent({ cwd, prompt, allowedTools, ...TIERS.plan });
    assert.equal(out.result, "  answer @file\r\n\n");
    const call = lines(seen).at(-1);
    const [, , input, answer] = call.args;
    assert.deepEqual(call.args, [access, cwd, input, answer]);
    assert.equal(call.pwd, cwd);
    assert.equal(call.text, prompt);
    assert.equal(call.role, "plan");
    assert.deepEqual(call.leaked, []);
    assert.equal(call.mode, 0o700);
    assert.notEqual(input, answer);
    const dir = dirname(input);
    assert.equal(dirname(answer), dir);
    assert.equal(realpathSync(dirname(dir)), realpathSync(tmpdir()));
    assert.equal(existsSync(dir), false);
    assert.ok(!dirs.has(dir));
    dirs.add(dir);
  }
});

test("nonzero exit, signal, empty and missing answers fail, preserve only the stderr tail and clean up", async (t) => {
  const { cwd, command, seen } = fixture(`
    fs.writeSync(2, "discard-me" + "x".repeat(500) + "maximum number of turns");
    if (text !== "missing") fs.writeFileSync(answer, text === "empty" ? "" : text === "blank" ? "  \\n" : "partial");
    if (text === "exit") process.exit(17);
    if (text === "signal") process.kill(process.pid, "SIGTERM");
  `);
  useEnv(t, { HIVEKIT_PROVIDER_BUILD: "command", HIVEKIT_COMMAND: command });
  const end = "maximum number of turns";
  for (const [prompt, reason] of [
    ["exit", /exit code 17/], ["signal", /signal SIGTERM/],
    ["empty", /empty answer/], ["blank", /empty answer/], ["missing", /missing answer/],
  ]) {
    await assert.rejects(runAgent({ cwd, prompt, phase: "generator" }), (err) => {
      assert.match(err.message, reason);
      assert.doesNotMatch(err.message, /discard-me|partial/);
      assert.equal(err.message.split("stderr: ")[1], end.padStart(300, "x"));
      return true;
    });
    assert.equal(existsSync(dirname(lines(seen).at(-1).args[2])), false);
    const entry = lines(ledger).at(-1);
    assert.equal(entry.provider, "command");
    assert.equal(entry.error, true);
  }
  assert.equal(query.mock.callCount(), 0);
});

test("review mode and changed project files refuse before spawning", async () => {
  const { cwd, seen, env } = fixture('fs.writeFileSync(answer, "wrong");');
  const p = getProvider(env);
  const input = { cwd, model: "evaluate", prompt: "go", allowedTools: ["Read"], maxTurns: 1 };
  await assert.rejects(p.run({ ...input, mode: "review" }), /review mode/);
  await assert.rejects(p.run({ ...input, mode: "improve", projectFiles: false }), /instruction files.*changed/);
  assert.equal(existsSync(seen), false);
});

test("each role uses its phase, including escalations and empty overrides", async (t) => {
  const { cwd, command } = fixture("fs.writeFileSync(answer, role);");
  useEnv(t, { HIVEKIT_COMMAND: command });
  for (const { role } of Object.values(TIERS)) {
    const key = "HIVEKIT_PROVIDER_" + role.split("-")[0].toUpperCase();
    process.env[key] = "command";
    try {
      const result = await runAgent({ cwd, prompt: "go", role, model: "ignored" });
      assert.equal(result.result, role);
      const line = lines(ledger).at(-1);
      assert.equal(line.model, role);
      assert.equal(line.provider, "command");
      assert.equal(line.error, false);
      assert.equal(getProvider({ HIVEKIT_PROVIDER: "command", HIVEKIT_COMMAND: command, [key]: "" }, role).name, "command");
      assert.equal(getProvider({ HIVEKIT_PROVIDER: "command", [key]: "claude" }, role).name, "claude");
    } finally {
      delete process.env[key];
    }
  }
  assert.equal(query.mock.callCount(), 0);
});

test("invalid command settings fail before the planner, even for a later phase", () => {
  const { cwd, run, seen } = fixture("process.exit(1);");
  const plain = join(cwd, "plain");
  writeFileSync(plain, "data");
  const env = { HIVEKIT_PROVIDER: "claude", HIVEKIT_PROVIDER_EVALUATE: "command" };
  for (const [extra, reason] of [
    ...[undefined, "relative"].map((path) => [{ HIVEKIT_COMMAND: path }, /HIVEKIT_COMMAND.*absolute/]),
    ...[plain, cwd, join(cwd, "missing")].map((path) => [{ HIVEKIT_COMMAND: path }, /HIVEKIT_COMMAND.*not executable/]),
    ...["0", "-1", "no", "", "Infinity"].map((n) => [{ HIVEKIT_COMMAND_TIMEOUT_MINUTES: n }, /HIVEKIT_COMMAND_TIMEOUT_MINUTES.*positive/]),
    [{ HIVEKIT_MAX_USD_PER_AGENT: "1" }, /HIVEKIT_MAX_USD_PER_AGENT/],
    [{ HIVEKIT_PROVIDER_ADVISE: "unknown" }, /HIVEKIT_PROVIDER_ADVISE.*unknown/],
    [{ HIVEKIT_PROVIDER_BUILD: "openai-compatible" }, /HIVEKIT_PROVIDER_CONFIG/],
  ]) {
    const proc = run({ ...env, ...extra });
    assert.equal(proc.status, 1, proc.stderr);
    assert.match(proc.stderr, reason);
    assert.doesNotMatch(proc.stdout, /Phase 1/);
  }
  const review = run(env, ["--mode", "review", "review something"]);
  assert.equal(review.status, 1);
  assert.match(review.stderr, /review mode/);
  assert.equal(existsSync(join(cwd, "sdk-log")), false);
  assert.equal(existsSync(seen), false);
  assert.equal(existsSync(join(cwd, ".hivekit")), false);
});

test("the default limit is announced once and a failed planner never switches providers", () => {
  const { run, env, seen } = fixture("process.exit(9);");
  const proc = run();
  assert.equal(proc.status, 1, proc.stderr);
  assert.match(proc.stderr, /turn caps.*45 minutes/);
  assert.equal(proc.stderr.match(/turn caps/g)?.length, 1);
  assert.match(proc.stderr, /exit code 9/);
  assert.deepEqual(lines(seen).map((call) => call.role), ["plan"]);
  assert.equal(existsSync(env.HIVEKIT_TEST_SDK_LOG), false);
});

test("improve runs build, evaluation and escalations through the selected command without Claude", () => {
  const { cwd, seen, env, run } = fixture(`
    if (role.startsWith("build")) {
      const progress = text.match(/Write progress to .(.+?progress-1\\.md)/)[1];
      fs.writeFileSync(progress, "completed");
      if (role === "build-escalated") fs.writeFileSync("fixed", "yes");
      fs.writeFileSync(answer, "done");
    } else if (role === "evaluate") {
      fs.writeFileSync(answer, fs.existsSync("fixed")
        ? "EVALUATION: PASS\\n- Completion: 95/100\\n- Quality: 90/100\\n- Safety: 90/100\\n- Restraint: 95/100"
        : "EVALUATION: FAIL");
    } else if (role === "advise-escalated") fs.writeFileSync(answer, "OK");
  `);
  writeFileSync(join(cwd, "plan.md"), "Stakes: high\n## Fix the issue\n");
  const proc = run({
    HIVEKIT_PROVIDER: "claude", HIVEKIT_PROVIDER_BUILD: "command", HIVEKIT_PROVIDER_EVALUATE: "command",
    HIVEKIT_PROVIDER_ADVISE: "command", HIVEKIT_COMMAND_TIMEOUT_MINUTES: "2.5",
  }, ["--mode", "improve", "--depth", "quick", "--plan", "plan.md", "fix the issue"]);
  assert.equal(proc.status, 0, proc.stdout + proc.stderr);
  assert.match(proc.stdout, /Outcome: passed/);
  assert.match(proc.stdout, /generator escalates to build-escalated/);
  assert.match(proc.stdout, /advisor done check escalates to advise-escalated/);
  assert.equal(proc.stderr.match(/turn caps do not apply/g)?.length, 1);
  assert.match(proc.stderr, /turn caps.*2\.5 minutes/);
  assert.equal(existsSync(env.HIVEKIT_TEST_SDK_LOG), false);
  const roles = ["build", "evaluate", "build-escalated", "evaluate", "advise-escalated"];
  const calls = lines(seen);
  assert.deepEqual(calls.map((c) => c.role), roles);
  assert.deepEqual(calls.map((c) => c.args[0]), ["write", "read-only", "write", "read-only", "read-only"]);
  const entries = lines(env.HIVEKIT_LEDGER);
  assert.deepEqual(entries.map((e) => e.model), roles);
  for (const e of entries) {
    assert.equal(e.provider, "command");
    assert.equal(e.usd, 0);
    assert.equal(e.turns, 0);
    assert.deepEqual(e.usage, { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  }
});

// The grandchild holds no pipes. The leader's exit cannot stand in for stopping the group.
function family(t) {
  const child = `
    const fs = require("node:fs");
    process.on("SIGTERM", () => fs.writeFileSync("term", "received"));
    fs.writeFileSync("pid.tmp", String(process.pid));
    fs.renameSync("pid.tmp", "pid");
    setTimeout(() => process.exit(1), 25000);
  `;
  const f = fixture(`
    require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: "ignore" });
    process.stderr.write("waiting");
  `);
  const pidFile = join(f.cwd, "pid");
  const pid = () => Number(readFileSync(pidFile, "utf8"));
  t.after(() => {
    if (existsSync(pidFile)) {
      try { process.kill(pid(), "SIGKILL"); } catch { /* already gone */ }
    }
  });
  return { ...f, pidFile, pid };
}

async function until(check, message) {
  const end = Date.now() + 15_000;
  while (!check()) {
    if (Date.now() >= end) assert.fail(message);
    await delay(20);
  }
}

async function assertStopped(f) {
  const pid = f.pid();
  assert.ok(Number.isInteger(pid) && pid > 1);
  await until(() => {
    try { process.kill(pid, 0); } catch (e) { return e.code === "ESRCH"; }
    // A container's init may leave the dead process waiting to be reaped.
    return /^\s*Z/.test(spawnSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" }).stdout);
  }, "grandchild is still running");
  assert.equal(existsSync(dirname(lines(f.seen)[0].args[2])), false);
}

test("timeout sends TERM to the group and kills a surviving grandchild after ten seconds", { timeout: 40_000 }, async (t) => {
  const f = family(t);
  const p = getProvider({ ...f.env, HIVEKIT_COMMAND_TIMEOUT_MINUTES: "0.05" });
  const start = Date.now();
  await assert.rejects(p.run({ cwd: f.cwd, model: "build", prompt: "wait", allowedTools: [] }), /timed out after 0\.05 minutes[\s\S]*waiting/);
  assert.equal(readFileSync(join(f.cwd, "term"), "utf8"), "received");
  assert.ok(Date.now() - start >= 13_000, "must allow ten seconds after SIGTERM");
  await assertStopped(f);
});

// Both keep stderr open after the command has exited. One stays in its group, the other leaves it.
for (const detached of [false, true]) {
  test(`a background process holding stderr ${detached ? "outside" : "inside"} the group does not delay or fail the call`, { timeout: 40_000 }, async (t) => {
    const f = fixture(`
      const held = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 35000)"],
        { stdio: ["ignore", "ignore", "inherit"], detached: ${detached} });
      held.unref();
      fs.writeFileSync("pid", String(held.pid));
      fs.writeSync(2, "last words");
      if (text === "fail") process.exit(4);
      fs.writeFileSync(answer, "finished");
    `);
    const pid = () => Number(readFileSync(join(f.cwd, "pid"), "utf8"));
    const stop = () => { try { process.kill(pid(), "SIGKILL"); } catch { /* already gone */ } };
    t.after(stop);
    const p = getProvider({ ...f.env, HIVEKIT_COMMAND_TIMEOUT_MINUTES: "0.5" });
    const input = { cwd: f.cwd, model: "build", allowedTools: [] };
    const start = Date.now();
    assert.equal((await p.run({ ...input, prompt: "go" })).result, "finished");
    if (detached) stop(); else await assertStopped({ ...f, pid });
    await assert.rejects(p.run({ ...input, prompt: "fail" }), /exit code 4\nstderr: last words/);
    assert.ok(Date.now() - start < 25_000, "must not wait for the time limit");
  });
}

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  test(`CLI ${signal} removes the command folder and stops its process group`, async (t) => {
    const f = family(t);
    const cliProcess = spawn(process.execPath, [...cli, "--mode", "build", "build something"], {
      cwd: f.cwd, env: f.env, stdio: "ignore", timeout: 30_000, killSignal: "SIGKILL",
    });
    t.after(() => { if (cliProcess.exitCode === null) cliProcess.kill("SIGKILL"); });
    const exit = once(cliProcess, "exit");
    await until(() => existsSync(f.pidFile), "grandchild did not start");
    cliProcess.kill(signal);
    assert.equal((await exit)[0], code);
    await assertStopped(f);
  });
}
