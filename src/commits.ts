import { existsSync, lstatSync } from "fs";
import { appendFile } from "fs/promises";
import { join, resolve } from "path";
import { git, repoScope } from "./paths.js";
import { runAgent, TIERS } from "./sdk-utils.js";
import type { RunContext } from "./types.js";

/**
 * The two forms that ask for a commit: the declaration `Commit: yes`, alone on its line, and the sentence "Commit on this
 * branch; do not push", at the start of a line or list item or right after another sentence. Free wording is not interpreted: "commit" in ordinary
 * text is as often a noun, a quote or somebody else's job, and a commit nobody asked for is worse than a missed reminder.
 */
const ASKS = /^[ \t]*(?:[-*+][ \t]+|\d+[.)][ \t]+)?(?:commit:[ \t]*yes[ \t]*\.?[ \t]*\r?$|commit on this branch[;,.]?[ \t]+(?:and[ \t]+)?do(?: not|n['’]t) push\b)/im;
const ASKS_AFTER_SENTENCE = /[.!?]\s+Commit on this branch[;,.]?\s+(?:and\s+)?[Dd]o(?: not|n['’]t) push\b/;
const FORBIDS = /\b(?:do not|don['’]t|never)\s+commit\b|^[ \t]*(?:[-*+][ \t]+)?commit:[ \t]*no\b/im;

/** Does the owner's text ask for a commit in one of the two fixed forms, and forbid it nowhere? */
export function asksForCommit(text: string): boolean {
  return (ASKS.test(text) || ASKS_AFTER_SENTENCE.test(text)) && !FORBIDS.test(text);
}

export interface Uncommitted {
  /** The repository's top folder; `files` are relative to it. */
  toplevel: string;
  files: string[];
  /** Size and time of change per file in `files`; "" for one that is not on disk (a deletion). */
  stamps: Record<string, string>;
  /** Something is staged. */
  staged: boolean;
  /** A merge, rebase, cherry-pick, revert or bisect is under way. */
  midway: boolean;
  /** A branch is checked out; without one a commit would belong to nothing. */
  onBranch: boolean;
}

const stamp = (path: string): string => {
  const st = lstatSync(path, { throwIfNoEntry: false });
  return st ? `${st.size}:${st.mtimeMs}` : "";
};

/** Changed and untracked files, without ignored ones and the run's own folder; undefined when git cannot tell. */
export async function uncommitted(cwd: string): Promise<Uncommitted | undefined> {
  try {
    const { toplevel, exclude } = await repoScope(cwd);
    const { stdout } = await git(["--no-optional-locks", "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--", ".", exclude], { cwd: toplevel, maxBuffer: 64 * 1024 * 1024 });
    const entries = stdout.split("\0").filter(Boolean);
    const states = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_LOG"];
    const paths = (await git(["rev-parse", ...states.flatMap((f) => ["--git-path", f])], { cwd: toplevel })).stdout.split("\n").filter(Boolean);
    const onBranch = await git(["symbolic-ref", "-q", "HEAD"], { cwd: toplevel }).then(() => true, () => false);
    const files = entries.map((e) => e.slice(3)).sort();
    return {
      toplevel,
      onBranch,
      files,
      stamps: Object.fromEntries(files.map((f) => [f, stamp(resolve(toplevel, f))])),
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
    "The task below asks for the work to be committed. If it forbids that anywhere, commit nothing and say so.",
    `The builders have finished, and these files are still uncommitted (paths from ${JSON.stringify(toplevel)}, so work from there):`,
    list(files),
    "Look at `git status` and `git diff`, then commit what belongs to the task on the current branch, following the task's own rules for commits. Name the files both times: `git --literal-pathspecs add -- <files>`, then `git --literal-pathspecs commit -m <message> -- <files>` (the old name of a renamed file goes only into the second). Never `git add -A`, `git commit -a` or a commit without file names.",
    "Don't change or delete any file, don't push, and don't switch branches or rewrite existing commits. Leave by-products of builds and tests uncommitted. If a commit hook refuses, don't bypass it: stop and say what it said.",
    ...(before.length ? ["These files already had uncommitted changes before this run. They are not yours, so leave them alone, and leave a new file uncommitted if it holds a copy of their changes:\n" + list(before, MAX_OWN)] : []),
    `End with one line per file you left uncommitted, and why.\n\n## Task\n\n${ctx.intent?.raw ?? ctx.config.task}`,
  ].join("\n\n");
}

/** Why no agent may commit here, or undefined: the owner's own unfinished work must not end up in the commit. */
function hold(start: Uncommitted, now: Uncommitted): string | undefined {
  if (now.midway) return "a merge, rebase, cherry-pick, revert or bisect is under way";
  if (!now.onBranch) return "no branch is checked out";
  if (start.staged) return "files were already staged before the run";
  if (start.files.length > MAX_OWN) return `more than ${MAX_OWN} files had uncommitted changes before the run`;
  // Renamed, or code moved out of it: a new file may carry the owner's edits into the commit.
  const touched = start.files.find((f) => stamp(resolve(start.toplevel, f)) !== start.stamps[f]);
  if (touched) return `a file with earlier uncommitted changes was changed, renamed or deleted during the run (${JSON.stringify(touched)})`;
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
    let failed = false;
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
        failed = true;
        console.error(`[commit] reminder failed: ${err instanceof Error ? err.message : err}`);
      }
      now = await left();
      if (now) console.log(`[commit] ${now.files.length} file(s) still uncommitted`);
    }
    if (now?.files.length) {
      ctx.commitNoted = config.mode === "build"; // improve mode rewrites progress.md every round
      const why = held ? `hivekit asked nobody to commit these files, because ${held}. The missing commit is hivekit's decision, not a fault in the work` : `${failed ? "the agent that should commit them stopped early, and" : "after one reminder"} these files are still uncommitted. They may be by-products that do not belong in a commit`;
      await note(`the task asks for a commit; ${why}.\n\n${list(now.files)}${known.size ? "\n\nFiles that already had uncommitted changes before the run are not listed." : ""}`);
    } else if (now && ctx.commitNoted) {
      ctx.commitNoted = false;
      await note("the files named in the earlier note are no longer uncommitted.");
    }
  } catch (err) {
    console.error(`[commit] check failed, the run goes on: ${err instanceof Error ? err.message : err}`);
  }
}
