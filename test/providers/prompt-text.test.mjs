// Text in a prompt must never make Claude Code attach a file. The real bundled CLI runs here against a local stub API.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { messagesStub } from "../helpers/messages-stub.mjs";
import { plainAtSigns, originalAtSigns, AT_NOTE } from "../../dist/providers/prompt-text.js";
import { claudeProvider } from "../../dist/providers/claude.js";

const Z = "\u200b";
const root = realpathSync(mkdtempSync(join(tmpdir(), "hk-prompt-text-")));
const home = join(root, "home"), cwd = join(root, "work"), outside = join(root, "outside");
for (const d of [home, cwd, outside]) mkdirSync(d);
after(() => rmSync(root, { recursive: true, force: true }));

const MARK = "HARMLESS-MARK-4417";
writeFileSync(join(outside, "note.txt"), `${MARK}\n`);
writeFileSync(join(home, "note.txt"), `${MARK}\n`);
const abs = join(outside, "note.txt");

/** Every spelling seen attaching with the real CLI. */
const SPELLINGS = {
  "bare absolute": `see @${abs} please`,
  "home": "see @~/note.txt please",
  "relative": "see @../outside/note.txt please",
  "quoted path": `see @"${abs}" please`,
  "line range": `see @${abs}#L1-1 please`,
  "inside a fence": `output:\n\`\`\`\n@${abs}\n\`\`\`\n`,
};

/**
 * Text that beats an escape placed AFTER the `@`: the CLI then looks for `<U+200B>/...` under the working folder, and
 * `..` or a repo entry of that name leads out again. `attaches` is that form, sent raw as the control.
 */
const BYPASSES = {
  "dot-dot": { prompt: "see @/../../outside/note.txt ok", attaches: `see @${Z}/../../outside/note.txt ok` },
  "dot-dot, quoted": { prompt: 'see @"/../../outside/note.txt" ok', attaches: `see @"${Z}/../../outside/note.txt" ok` },
  "dot-dot, line range": { prompt: "see @/../../outside/note.txt#L1-1 ok", attaches: `see @${Z}/../../outside/note.txt#L1-1 ok` },
  "a link named U+200B": { prompt: "see @/outside/note.txt ok", attaches: `see @${Z}/outside/note.txt ok` },
  "at the very start": { prompt: "@/../../outside/note.txt", attaches: `@${Z}/../../outside/note.txt` },
};
symlinkSync(root, join(cwd, Z));

/** The child inherits process.env; swap in a dummy login, home and address for the length of `fn`. */
async function withStub(turns, fn) {
  const stub = await messagesStub(turns);
  const set = {
    HOME: home, ANTHROPIC_BASE_URL: stub.url, ANTHROPIC_API_KEY: "dummy", CLAUDE_CODE_MAX_RETRIES: "0",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
  const drop = Object.keys(process.env).filter((k) => /^(CLAUDE|ANTHROPIC_)/.test(k) || k === "AI_AGENT");
  const before = Object.fromEntries([...drop, ...Object.keys(set)].map((k) => [k, process.env[k]]));
  for (const k of drop) delete process.env[k];
  Object.assign(process.env, set);
  try { return await fn(stub); } finally {
    for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    stub.close();
  }
}

const viaHivekit = (prompt, allowedTools = ["Read", "Write", "Edit"]) => claudeProvider.run({
  prompt, model: "claude-sonnet-5-6", cwd, allowedTools, permissionMode: "acceptEdits", maxTurns: 4, mode: "build",
});

for (const [name, prompt] of Object.entries(SPELLINGS)) {
  test(`real CLI, ${name}: attached without the escape, not attached through hivekit`, { timeout: 120_000 }, async () => {
    await withStub([], async (stub) => {
      // The control: if the CLI stops attaching this spelling, the second half would prove nothing.
      for await (const m of query({ prompt, options: { cwd, model: "claude-sonnet-5-6", maxTurns: 1, settingSources: [] } })) void m;
      assert.ok(stub.bodies.length > 0, "control reached the stub");
      assert.ok(stub.bodies.some((b) => b.includes(MARK)), "control: the CLI attaches this spelling");
      const n = stub.bodies.length;
      const out = await viaHivekit(prompt);
      assert.equal(out.thrown, undefined);
      const sent = stub.bodies.slice(n);
      assert.ok(sent.some((b) => b.includes("note.txt")), "the prompt itself was sent");
      assert.ok(!sent.some((b) => b.includes(MARK)), "the file was attached");
    });
  });
}

/** The raw prompt, straight to the CLI. */
async function rawAttaches(stub, prompt) {
  const n = stub.bodies.length;
  for await (const m of query({ prompt, options: { cwd, model: "claude-sonnet-5-6", maxTurns: 1, settingSources: [] } })) void m;
  return stub.bodies.slice(n).some((b) => b.includes(MARK));
}
for (const [name, { prompt, attaches }] of Object.entries(BYPASSES)) {
  test(`real CLI, ${name}: not attached through hivekit, with or without U+200B already in the text`, { timeout: 120_000 }, async () => {
    await withStub([], async (stub) => {
      assert.equal(await rawAttaches(stub, attaches), true, "control: this is a working bypass of the other order");
      const n = stub.bodies.length;
      for (const p of [prompt, attaches, prompt.replace("@", `${Z}@`), prompt.replace("@", `${Z}@${Z}`)]) await viaHivekit(p);
      const sent = stub.bodies.slice(n);
      assert.ok(sent.filter((b) => b.includes("note.txt")).length >= 4, "all four prompts were sent");
      assert.ok(!sent.some((b) => b.includes(MARK)), "the file was attached");
    });
  });
}

test("real CLI: the forms left alone (after a letter, digit or slash) do not attach", { timeout: 120_000 }, async () => {
  await withStub([], async (stub) => {
    const prompt = `mail@${abs} 9@${abs} x/@${abs} /@${abs} Z@"${abs}" /@~/note.txt`;
    assert.equal(plainAtSigns(prompt), prompt, "these are the exempt forms");
    await viaHivekit(prompt);
    assert.ok(stub.bodies.some((b) => b.includes("note.txt")));
    assert.ok(!stub.bodies.some((b) => b.includes(MARK)));
  });
});

// Says nothing about a model that copies the character out of its prompt: only AT_NOTE asks it not to.
test("real CLI: hivekit does not change what an agent's Write call puts on disk", { timeout: 120_000 }, async () => {
  const code = `import x from "@scope/pkg";\n@decorator\nclass A {}\n// @${abs}\n/* a@b.example */\n`;
  const file = join(cwd, "code.ts");
  await withStub([{ name: "Write", input: { file_path: file, content: code } }], async (stub) => {
    const out = await viaHivekit(`write this:\n${code}`);
    assert.equal(out.thrown, undefined);
    assert.equal(readFileSync(file, "utf8"), code);
    assert.ok(!stub.bodies.some((b) => b.includes(MARK)));
  });
});

test("real CLI: an answer that repeats the escaped text comes back as the original", { timeout: 120_000 }, async () => {
  await withStub([], async (stub) => {
    stub.reply = `check "x ${Z}@scope/y" passed`;
    assert.equal((await viaHivekit("go")).result, 'check "x @scope/y" passed');
  });
});

test("plainAtSigns: what changes and what does not", () => {
  const esc = (s) => `${s}\n\n${AT_NOTE}`;
  for (const same of ["", "no sign", "me@host.example", "/w/node_modules/@scope/pkg/plan.md", "a @ b", "ends with @"]) {
    assert.equal(plainAtSigns(same), same);
  }
  assert.equal(plainAtSigns("@a\t@b\n@c"), esc(`${Z}@a\t${Z}@b\n${Z}@c`));
  // Forms the CLI does not attach today are escaped too: only the letter, digit and slash cases are exempt.
  for (const before of ["", " ", "\n", "`", "\"", "(", "\\", "。", "-", "_", "@"]) {
    assert.ok(plainAtSigns(`${before}@/x`).includes(`${Z}@/x`), JSON.stringify(before));
  }
  assert.ok(!AT_NOTE.includes(Z) && plainAtSigns(AT_NOTE) === AT_NOTE);
  const once = plainAtSigns("see @/x");
  assert.equal(plainAtSigns(once), once, "a second pass changes nothing");
  assert.equal(originalAtSigns(once), `see @/x\n\n${AT_NOTE}`);
});

test("claude.ts is the only place that starts a Claude session, and it escapes the prompt", () => {
  const src = new URL("../../src/", import.meta.url);
  const files = readdirSync(src, { recursive: true }).filter((f) => f.endsWith(".ts"));
  assert.ok(files.length > 10);
  const read = (f) => readFileSync(new URL(f, src), "utf8");
  const hits = (re) => files.filter((f) => re.test(read(f))).sort();
  assert.deepEqual(hits(/claude-agent-sdk/), ["providers/claude.ts"]);
  // Exactly these imports: another entry point of the SDK would be another way to start a session.
  assert.deepEqual(read("providers/claude.ts").match(/^.*claude-agent-sdk.*$/gm), [
    'import { query } from "@anthropic-ai/claude-agent-sdk";',
    'import type { Options, PermissionMode, SettingSource } from "@anthropic-ai/claude-agent-sdk";',
  ]);
  // Other child processes: git (instructions, paths), ps and sysctl (registry), the intent's own checks (trust), and the
  // other provider's Bash tool (tools). None starts a model.
  assert.deepEqual(hits(/["'](node:)?child_process["']/), ["instructions.ts", "paths.ts", "providers/tools.ts", "registry.ts", "trust.ts"]);
  // Pinned per file, so one more process in a listed file has to be read too.
  const starts = (f) => (read(f).match(/(?<![.\w])(spawn|exec|execFile|fork)(Sync)?\(\s*[^,\s]+/g) ?? []).map((c) => c.replace(/\s+/g, ""));
  assert.deepEqual(Object.fromEntries(["instructions.ts", "paths.ts", "providers/tools.ts", "registry.ts", "trust.ts"].map((f) => [f, starts(f)])), {
    "instructions.ts": ['execFileSync("git"'], "paths.ts": ["exec(file"], "providers/tools.ts": ["exec(String(a.command)"],
    "registry.ts": ['execFileSync("ps"', 'execFileSync("sysctl"'], "trust.ts": ['spawn("bash"'],
  });
  const calls = read("providers/claude.ts").match(/\bquery\(.*/g);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^query\(\{ prompt: plainAtSigns\(input\.prompt\), options: sdkOpts \}\)/);
});
