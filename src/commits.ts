import { existsSync } from "fs";
import { appendFile } from "fs/promises";
import { join, resolve } from "path";
import { git, repoScope } from "./paths.js";
import { runAgent, TIERS } from "./sdk-utils.js";
import type { RunContext } from "./types.js";

/** The few wordings that count as asking: "commit on this branch", "commit your work", "commit everything", "commit locally". */
const ASKS = /\bcommit (?:(?:your|the|all|all your|all the) (?:work|code changes)|your changes|all changes|everything|locally|(?:(?:it|them|everything|(?:your|the) (?:work|changes)) )?(?:on|to) (?:this|the current|your) branch)\b/i;
/** Before a "commit" in the same sentence or list: someone forbids it, or will do it themselves. */
const NOT_YOURS = /\b(?:not|no|never|nothing|none|without|avoid|refrain|forbidden|forbids?|prohibited|cannot|stop|skip|instead of|rather than|i|we|he|she|they|myself|(?:i|we|he|she|they)['’]ll)\b|n['’]t\b/i;
const NOTHING = /^commit(?:ting|s|ted)? (?:nothing|no\b|none|is |are |will )|^commit[^.;]{0,60}\b(?:myself|ourselves)\b/i;

/**
 * Does the owner's text ask the builder to commit? Deliberately narrow: only the wordings above count, and every
 * mention of a commit in the text must be free of a "no" in front of it, over line breaks and list items, back to the end
 * of the previous sentence. A missed reminder costs little; a commit nobody asked for does not.
 */
export function asksForCommit(text: string): boolean {
  // One line; list marks, emphasis and quotes go, so that "**Do not**:\n- commit" reads "Do not: commit".
  const flat = text.replace(/[*_`>#\[\]]|^[ \t]*(?:[-+]|\d+[.)])[ \t]/gm, " ").replace(/\s+/g, " ");
  if (!ASKS.test(flat)) return false;
  for (const m of flat.matchAll(/\bcommit(?:s|ted|ting)?\b/gi)) {
    // A sentence ends at a stop followed by a space; a dot inside a file name does not end it.
    const before = flat.slice(Math.max(0, m.index - 1000), m.index).split(/[.;!?] /).pop()!;
    if (NOT_YOURS.test(before) || NOTHING.test(flat.slice(m.index, m.index + 80))) return false;
  }
  return true;
}

export interface Uncommitted {
  /** The repository's top folder; `files` are relative to it. */
  toplevel: string;
  files: string[];
  /** Something is staged, or a merge, rebase, cherry-pick or revert is under way. */
  staged: boolean;
  midway: boolean;
}

/** Changed and untracked files, without ignored ones and the run's own folder; undefined when git cannot tell. */
export async function uncommitted(cwd: string): Promise<Uncommitted | undefined> {
  try {
    const { toplevel, exclude } = await repoScope(cwd);
    const { stdout } = await git(["--no-optional-locks", "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--", ".", exclude], { cwd: toplevel, maxBuffer: 64 * 1024 * 1024 });
    const entries = stdout.split("\0").filter(Boolean);
    const states = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"];
    const paths = (await git(["rev-parse", ...states.flatMap((f) => ["--git-path", f])], { cwd: toplevel })).stdout.split("\n").filter(Boolean);
    return {
      toplevel,
      files: entries.map((e) => e.slice(3)).sort(),
      staged: entries.some((e) => !" ?".includes(e[0])),
      midway: paths.some((p) => existsSync(resolve(toplevel, p))),
    };
  } catch {
    return undefined;
  }
}

const MAX_LISTED = 40;
/** Every file of the owner's is named, or the reminder is not sent. */
const MAX_OWN = 200;
/** File names are quoted: they come from the project, not from the owner. */
const list = (files: string[], max = MAX_LISTED): string =>
  files.slice(0, max).map((f) => `- ${JSON.stringify(f)}`).join("\n") + (files.length > max ? `\n- and ${files.length - max} more (see \`git status\`)` : "");

export function commitPrompt(ctx: RunContext, toplevel: string, files: string[], before: string[]): string {
  return [
    "The task below seems to ask for the work to be committed. If it does not ask that of you, or forbids it anywhere, commit nothing and say so.",
    `The builders have finished, and these files are still uncommitted (paths from ${JSON.stringify(toplevel)}, so work from there):`,
    list(files),
    "Look at `git status` and `git diff`, then commit what belongs to the task on the current branch, following the task's own rules for commits. Name the files both times: `git add -- <files>`, then `git commit -m <message> -- <files>`. Never `git add -A`, `git commit -a` or a commit without file names.",
    "Don't change or delete any file, don't push, and don't switch branches or rewrite existing commits. Leave by-products of builds and tests uncommitted. If a commit hook refuses, don't bypass it: stop and say what it said.",
    ...(before.length ? ["These files already had uncommitted changes before this run. They are not yours, so leave them alone:\n" + list(before, MAX_OWN)] : []),
    `End with one line per file you left uncommitted, and why.\n\n## Task\n\n${ctx.intent?.raw ?? ctx.config.task}`,
  ].join("\n\n");
}

/** Why no agent may commit here, or undefined: what the owner had staged or half-merged must not end up in the commit. */
function hold(start: Uncommitted, now: Uncommitted): string | undefined {
  if (now.midway) return "a merge, rebase, cherry-pick or revert is under way";
  if (start.staged) return "files were already staged before the run";
  if (start.files.length > MAX_OWN) return `more than ${MAX_OWN} files had uncommitted changes before the run`;
  return undefined;
}

/**
 * After the builders and before the checks: when the task asks for a commit and new uncommitted files are left, start
 * one short agent to commit them. Once per round, and it never fails the run. What is still uncommitted afterwards is
 * noted in progress.md, because the evaluator has no shell and cannot see it.
 */
export async function remindToCommit(ctx: RunContext, start: Uncommitted | undefined, round: number): Promise<void> {
  const { config } = ctx;
  if (!start || !asksForCommit(ctx.intent?.raw ?? config.task)) return;
  const known = new Set(start.files);
  const left = async () => {
    const now = await uncommitted(config.cwd);
    return now && { ...now, files: now.files.filter((f) => !known.has(f)) };
  };
  const note = (text: string) => appendFile(join(ctx.runDir, "progress.md"), `\n\n---\n\n> **HiveKit note, round ${round}:** ${text}\n`, "utf-8");
  try {
    let now = await left();
    const held = now && hold(start, now);
    if (now?.files.length && held) console.log(`[commit] the task asks for a commit, but hivekit leaves it alone: ${held}`);
    else if (now?.files.length) {
      console.log(`[commit] the task asks for a commit; ${now.files.length} file(s) are uncommitted, reminding the builder once`);
      try {
        await runAgent({
          prompt: commitPrompt(ctx, now.toplevel, now.files, start.files),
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
        console.error(`[commit] reminder failed: ${err instanceof Error ? err.message : err}`);
      }
      now = await left();
      if (now) console.log(`[commit] ${now.files.length} file(s) still uncommitted`);
    }
    if (now?.files.length) {
      ctx.commitNoted = true;
      const why = held ? `hivekit asked nobody to commit these files, because ${held}` : "after one reminder these files are still uncommitted. They may be by-products that do not belong in a commit";
      await note(`the task asks for a commit; ${why}.\n\n${list(now.files)}${known.size ? "\n\nFiles that already had uncommitted changes before the run are not listed." : ""}`);
    } else if (now && ctx.commitNoted) {
      ctx.commitNoted = false;
      await note("the files named in the earlier note are no longer uncommitted.");
    }
  } catch (err) {
    console.error(`[commit] check failed, the run goes on: ${err instanceof Error ? err.message : err}`);
  }
}
