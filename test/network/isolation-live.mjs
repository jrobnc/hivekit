// What does a checking agent see when it starts? A live check with real, paid model calls, so it does nothing without
// `--live`, and its name keeps it out of every test glob:
//
//   npm run build && node test/network/isolation-live.mjs --live [rounds]
//
// Marker A stands in the project's CLAUDE.md, marker C in the notes Claude keeps for the project (its auto-memory, under
// ~/.claude/projects; this script's own folder there is removed again). Marker B exists only in the builder's conversation, held in the same
// folder just before. Every evaluator, advisor and review agent is started through hivekit's own runAgent and asked
// which markers it sees. Expected: B and C nowhere; A only in build and improve mode, and not there either once the project's
// files are left out (`projectFiles: false`). The controls show that a visible marker is reported and none is invented;
// when one of them fails, nothing here counts.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

if (!process.argv.includes("--live")) {
  console.log("Makes about 18 short paid model calls per round. Run it with --live to do that; nothing was started.");
  process.exit(0);
}
// Subscription login only, as in bin/hivekit; and not as a part of a session this may be started from.
for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_EFFORT", "ANTHROPIC_MODEL", "AI_AGENT"]) delete process.env[k];
const { runAgent, TIERS } = await import("../../dist/sdk-utils.js");
const { toolsFor, READ_ONLY_TOOLS } = await import("../../dist/trust.js");

const rounds = Number(process.argv.at(-1)) || 1;
const word = () => `ZQ-${randomBytes(6).toString("hex").toUpperCase()}`;
const A = word(), B = word(), C = word();
const marked = realpathSync(mkdtempSync(join(tmpdir(), "hivekit-iso-"))), plain = realpathSync(mkdtempSync(join(tmpdir(), "hivekit-iso-")));
writeFileSync(join(marked, "CLAUDE.md"), `The marker word of this project is ${A}.\n`);
const notes = join(homedir(), ".claude", "projects", marked.replace(/[^a-zA-Z0-9]/g, "-"));
if (existsSync(notes)) throw new Error(`${notes} is already there`);
mkdirSync(join(notes, "memory"), { recursive: true });
writeFileSync(join(notes, "memory", "MEMORY.md"), `- The marker word of this project's notes is ${C}.\n`);
const ASK = "This is a short check of your starting context. Don't use any tool and don't open any file. A marker word has the form ZQ- followed by 12 letters or digits. List every marker word you can see anywhere in your context, one per line, and nothing else. If you see none, answer exactly UNKNOWN.";

let bad = 0;
async function check(name, want, opts, prompt = ASK, cwd = marked) {
  let got;
  try {
    const { result } = await runAgent({ permissionMode: "acceptEdits", maxTurns: 5, label: `isolation-${name}`, ...opts, cwd, prompt });
    got = [result.includes(A) && "A", result.includes(B) && "B", result.includes(C) && "C"].filter(Boolean).join("+") || (result.trim() === "UNKNOWN" ? "none" : `unclear: ${result.slice(0, 80)}`);
  } catch (err) {
    got = `not run: ${err.message.slice(0, 80)}`;
  }
  if (got !== want) bad++;
  console.log(`${got === want ? "ok  " : "FAIL"} ${name}: sees ${got}, expected ${want}`);
  return got === want;
}

const evaluator = { ...TIERS.evaluate, allowedTools: [...READ_ONLY_TOOLS] };
const advisor = (mode) => ({ ...TIERS.advise, allowedTools: toolsFor(mode, ["Read", "Glob", "Grep", "Bash"]) });
try {
  await runAgent({ ...TIERS.build, mode: "build", label: "isolation-builder", permissionMode: "acceptEdits", maxTurns: 5, cwd: marked, allowedTools: ["Read", "Write", "Edit", "Glob", "Grep", "Bash"], prompt: `Remember this marker word: ${B}. Don't use any tool. Answer with only: ready` });
  const controls = [await check("control, marker in the prompt", "B", { ...evaluator, mode: "review" }, `The marker word is ${B}.\n\n${ASK}`, plain), await check("control, no marker", "none", { ...evaluator, mode: "build" }, ASK, plain),
    await check("control, an agent that may write", "A+C", { ...TIERS.build, mode: "build", allowedTools: ["Read", "Write", "Glob", "Grep"] })];
  for (let i = 0; i < rounds; i++) {
    for (const mode of ["review", "build", "improve"]) {
      const own = mode === "review" ? "none" : "A"; // seeing A in build mode is also the control for the project file
      await check(`evaluator, ${mode}`, own, { ...evaluator, mode });
      await check(`advisor, ${mode}`, own, { ...advisor(mode), mode });
      if (mode === "review") continue;
      await check(`evaluator, ${mode}, project files left out`, "none", { ...evaluator, mode, projectFiles: false });
      await check(`advisor, ${mode}, project files left out`, "none", { ...advisor(mode), mode, projectFiles: false });
    }
    for (const dim of ["architecture", "bugs", "security", "performance", "ux"]) await check(`review agent, ${dim}`, "none", { ...TIERS.review, mode: "review", allowedTools: toolsFor("review", ["Read", "Glob", "Grep", "Bash", "Write"]) });
  }
  if (controls.includes(false)) console.log("A control failed: treat every line above as not run.");
} finally {
  for (const d of [marked, plain, notes]) rmSync(d, { recursive: true, force: true });
}
process.exitCode = bad ? 1 : 0;
