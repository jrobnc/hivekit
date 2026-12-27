import { appendFile } from "fs/promises";
import { join } from "path";
import { git, repoScope } from "./paths.js";
import { runAgent, TIERS } from "./sdk-utils.js";
import type { RunContext } from "./types.js";

/** What follows "commit" when it is an instruction: "commit on this branch", "commit your work", "commit." */
const OBJECT = String.raw`(?=\s+(?:on|to|in|as|with|your|the|it|them|this|these|all|each|every|everything|only|changes|work|locally|after|when|once|and|but)\b|\s*(?:[.;,!:)]|$))`;
const ASKS = new RegExp(String.raw`(?:^[\s>*\-_#\d.)\[\]]*|[.;:!?,(]\s+|\b(?:then|and|please|must|should|always)\s+)commit\b${OBJECT}`, "im");
const FORBIDS = /\b(?:do not|don['’]t|never|no|not|without|nothing)\b[^.;\n]{0,60}\bcommit/i;

/**
 * Does the owner's text ask for a commit? Deliberately careful: one "do not commit" anywhere means no, and so does
 * wording this does not know. A missed reminder costs little; a commit nobody asked for does not.
 */
export function asksForCommit(text: string): boolean {
  return ASKS.test(text) && !FORBIDS.test(text);
}

/** Changed and untracked files, without ignored ones and the run's own folder; undefined when git cannot tell. */
export async function uncommittedFiles(cwd: string): Promise<string[] | undefined> {
  try {
    const { toplevel, exclude } = await repoScope(cwd);
    const { stdout } = await git(["--no-optional-locks", "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--", ".", exclude], { cwd: toplevel, maxBuffer: 64 * 1024 * 1024 });
    return stdout.split("\0").filter(Boolean).map((entry) => entry.slice(3)).sort();
  } catch {
    return undefined;
  }
}

const MAX_LISTED = 40;
/** File names are quoted: they come from the project, not from the owner. */
const list = (files: string[]): string =>
  files.slice(0, MAX_LISTED).map((f) => `- ${JSON.stringify(f)}`).join("\n") + (files.length > MAX_LISTED ? `\n- and ${files.length - MAX_LISTED} more (see \`git status\`)` : "");

export function commitPrompt(ctx: RunContext, files: string[], before: string[]): string {
  return [
    "The task below asks for the work to be committed. The builders have finished, and these files are still uncommitted:",
    list(files),
    "Look at `git status` and `git diff`, then commit what belongs to the task on the current branch, following the task's own rules for commits. Add files by name, not with `git add -A`.",
    "Don't change any file, don't push, and don't switch branches or rewrite existing commits. Leave by-products of builds and tests uncommitted. If a commit hook refuses, don't bypass it: stop and say what it said.",
    ...(before.length ? ["These files already had uncommitted changes before this run. They are not yours, so leave them alone:\n" + list(before)] : []),
    `End with one line per file you left uncommitted, and why.\n\n## Task\n\n${ctx.intent?.raw ?? ctx.config.task}`,
  ].join("\n\n");
}

/**
 * After the builders and before the checks: when the task asks for a commit and new uncommitted files are left, start
 * one short agent to commit them. Once per round, and it never fails the run: what is still uncommitted afterwards is
 * noted in progress.md, because the evaluator has no shell and cannot see it.
 */
export async function remindToCommit(ctx: RunContext, before: string[] | undefined, round: number): Promise<void> {
  const { config } = ctx;
  if (!before || !asksForCommit(ctx.intent?.raw ?? config.task)) return;
  const known = new Set(before);
  const left = async (): Promise<string[] | undefined> => (await uncommittedFiles(config.cwd))?.filter((f) => !known.has(f));
  const files = await left();
  if (!files?.length) return;
  console.log(`[commit] the task asks for a commit; ${files.length} file(s) are uncommitted, reminding the builder once`);
  try {
    await runAgent({
      prompt: commitPrompt(ctx, files, before),
      ...TIERS.build,
      label: `commit-r${round}`,
      cwd: config.cwd,
      allowedTools: ["Read", "Glob", "Grep", "Bash"],
      permissionMode: "acceptEdits",
      maxTurns: 15,
      phase: "generator",
      runId: ctx.runId,
    });
  } catch (err) {
    console.error(`[commit] reminder failed, the run goes on: ${err instanceof Error ? err.message : err}`);
  }
  const still = await left();
  console.log(still ? `[commit] ${still.length} file(s) still uncommitted` : "[commit] git could not be read after the reminder");
  if (still?.length) {
    await appendFile(join(ctx.runDir, "progress.md"),
      `\n\n---\n\n> **HiveKit note:** the task asks for a commit. After one reminder these files are still uncommitted. They may be by-products that do not belong in a commit.\n\n${list(still)}\n`, "utf-8");
  }
}
