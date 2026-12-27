import { writeFile } from "fs/promises";
import { lstatSync, statSync } from "fs";
import { isAbsolute, join, relative } from "path";
import { git } from "./paths.js";
import type { Coverage, CoverageFile, DimensionFindings } from "./types.js";

// Review-mode coverage: hivekit lists the changed files before any agent runs, and the round is only complete when
// every one of them ends as "reviewed" or "skipped" with a reason. The list comes from git, never from an agent.

export const COVERAGE_FILE = "coverage.json";
export const DIFF_FILE = "changes.diff";

const BASE_CANDIDATES = ["origin/HEAD", "origin/main", "origin/master", "main", "master"];

async function commitOf(cwd: string, ref: string, env: Record<string, string>): Promise<string | undefined> {
  try {
    return (await git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], { cwd, env })).stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Settings that stop git from running commands named in the REVIEWED repository's own config: review mode promises
 * that nothing from that tree is executed. `--no-ext-diff` / `--no-textconv` (below) cover diff drivers and
 * `--submodule=short` keeps git out of submodules, which have a config of their own; this covers hooks, the fsmonitor
 * hook, the clean/process filters git runs on modified files, and fetching missing objects through the repository's
 * remote. For every git call here, so it comes first. The user's own global filters are off too: the tree's .gitattributes
 * decides when they run, and git-lfs takes settings from the repository. An unchanged LFS file may then be listed. Passed as environment, not `-c name=value`: git splits
 * that at the first "=", so a filter called "a=b" would slip through.
 */
async function inertGit(cwd: string): Promise<Record<string, string>> {
  const set: [string, string][] = [["core.fsmonitor", "false"], ["core.hooksPath", "/dev/null"]];
  try {
    const out = (await git(["config", "--null", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|process|required)$"], { cwd })).stdout;
    for (const key of new Set(out.split("\0").filter(Boolean))) set.push([key, key.endsWith(".required") ? "false" : ""]);
  } catch (err) {
    if ((err as { code?: unknown }).code !== 1) throw err; // exit 1: no filter configured
  }
  const first = Number(process.env.GIT_CONFIG_COUNT) || 0; // keep what the caller's environment already sets
  const env: Record<string, string> = { LC_ALL: "C", GIT_NO_LAZY_FETCH: "1", GIT_CONFIG_COUNT: String(first + set.length) };
  set.forEach(([key, value], i) => { env[`GIT_CONFIG_KEY_${first + i}`] = key; env[`GIT_CONFIG_VALUE_${first + i}`] = value; });
  return env;
}

/**
 * List what changed under `cwd` since the merge base with `base` (default: the repository's main branch), including
 * uncommitted and untracked files, and write coverage.json and changes.diff into the run directory.
 *
 * Nothing to compare with is reported as `notApplicable`, never silently. A `base` the user named and git cannot use
 * is an error, and so is any git failure while listing: an incomplete list must not pass for a complete one.
 */
export async function startCoverage(cwd: string, runDir: string, base?: string): Promise<Coverage> {
  const done = async (c: Coverage) => { await saveCoverage(runDir, c); return c; };
  const env = await inertGit(cwd);
  let inside = "";
  try {
    inside = (await git(["rev-parse", "--is-inside-work-tree"], { cwd, env })).stdout.trim();
  } catch (err) {
    // Only git's own "there is none here". A refused owner, a broken config or a lost worktree link is an error.
    if (!/not a git repository \(or any/.test(String((err as { stderr?: unknown }).stderr))) throw err;
  }
  if (inside !== "true") {
    if (inside && onDisk(join(cwd, ".git"))) throw new Error(`the git config of ${cwd} hides its files (core.bare or core.worktree)`);
    if (base) throw new Error(`--base ${base}: ${cwd} is not a git repository with checked-out files`);
    return done({ notApplicable: inside ? "a git repository without checked-out files" : "not a git repository", files: [] });
  }
  if (!(await commitOf(cwd, "HEAD", env))) {
    if (base) throw new Error(`--base ${base}: the repository has no commits`);
    return done({ notApplicable: "the repository has no commits", files: [] });
  }

  let name = base;
  if (!name) for (const c of BASE_CANDIDATES) if (await commitOf(cwd, c, env)) { name = c; break; }
  if (!name) return done({ notApplicable: "no main branch found to compare with; pass --base <ref>", files: [] });
  const tip = await commitOf(cwd, name, env);
  if (!tip) throw new Error(`--base ${name}: no such commit`);
  let from: string;
  try {
    from = (await git(["merge-base", tip, "HEAD"], { cwd, env })).stdout.trim();
  } catch {
    if (base) throw new Error(`--base ${base}: no common ancestor with HEAD (shallow clone?)`);
    return done({ notApplicable: `no common ancestor with ${name} (shallow clone?); pass --base <ref>`, files: [] });
  }

  const scope = ["--", "."];
  const others = ["ls-files", "--others", "--exclude-standard", "-z"];
  const notOurs = [...scope, ":(exclude,literal).hivekit"]; // this run's own files
  const diff = ["diff", "--relative", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--submodule=short", "--ignore-submodules=dirty"];
  const opts = { cwd, env, maxBuffer: 64 * 1024 * 1024 };
  const list = async (args: string[]) => (await git(args, opts)).stdout.split("\0").filter(Boolean);
  const [now, committed, untracked, index] = await Promise.all([
    list([...diff, "--name-only", "-z", from, ...scope]),
    list([...diff, "--name-only", "-z", from, "HEAD", ...scope]), // a commit undone in the working tree is still in the branch
    list([...others, ...notOurs]),
    list(["ls-files", "-v", "-s", "-z", ...scope]),
  ]);
  // Thousands of loose files (data, images): one entry per new folder.
  const own = (files: string[]) => files.filter((file) => !installed(file, cwd));
  const single = own(untracked);
  const loose = single.length > MAX_LOOSE ? own(await list([...others, "--directory", "--no-empty-directory", ...notOurs])) : single;
  const files = [...new Set([...now, ...committed, ...loose, ...index.flatMap((l) => notCompared(l, cwd))])].sort();
  if (files.length === 0) return done({ base: name, notApplicable: `nothing changed since ${name}`, files: [] });
  await git([...diff, `--output=${join(runDir, DIFF_FILE)}`, from, ...scope], opts);
  return done({ base: name, files: files.map((file) => ({ file, status: "pending" })) });
}

const MAX_LOOSE = 200;

const onDisk = (p: string) => lstatSync(p, { throwIfNoEntry: false }) !== undefined;

/**
 * Untracked, but nobody's work: node_modules, and links to a folder, which hold nothing of their own. A worktree often has
 * both in one, and an ignore rule `node_modules/` does not match a link. A review must not depend on somebody skipping it.
 */
function installed(file: string, cwd: string): boolean {
  if (/(?:^|\/)node_modules(?:\/|$)/.test(file)) return true;
  const path = join(cwd, file);
  return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true && isFolder(path);
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false; // broken, or a loop: stays on the list
  }
}

/**
 * What git leaves out of the comparison: files marked assume-unchanged (lower-case tag) or skip-worktree ("S"; a sparse
 * checkout has them too, but not on disk), and checked-out submodules, whose uncommitted work only git itself could
 * show, under the submodule's own config. They go on the list, because hivekit can't say that they didn't change.
 */
function notCompared(line: string, cwd: string): string[] {
  const m = /^(\S) (\d+) \S+ \d\t([^]*)$/.exec(line);
  if (!m) throw new Error("git ls-files gave an unexpected answer");
  const [, tag, mode, file] = m;
  const hidden = tag === "S" ? onDisk(join(cwd, file)) : tag !== tag.toUpperCase();
  return hidden || (mode === "160000" && onDisk(join(cwd, file, ".git"))) ? [file] : [];
}

async function saveCoverage(runDir: string, c: Coverage): Promise<void> {
  await writeFile(join(runDir, COVERAGE_FILE), JSON.stringify(c, null, 2) + "\n", "utf-8");
}

/**
 * Settle every listed file from what the reviewers returned. A file is reviewed when any reviewer says so, skipped when
 * none did and at least one gave a reason, and otherwise uncovered. Entries from a reviewer that failed, for files not
 * on hivekit's list, with another status, or skipped without a reason count for nothing.
 */
export function settleCoverage(c: Coverage, results: DimensionFindings[], cwd: string): Coverage {
  if (c.notApplicable) return c;
  const byFile = new Map<string, CoverageFile>(c.files.map(({ file, owner }) => [file, { file, ...(owner && { owner }), status: "uncovered" }]));
  for (const r of results) {
    if (r.error) continue;
    for (const e of accounted(r, byFile, cwd)) {
      const f = byFile.get(e.file)!;
      if (e.status === "reviewed") {
        f.status = "reviewed";
        (f.reviewedBy ??= []).push(r.dimension);
      } else {
        if (f.status === "uncovered") f.status = "skipped";
        (f.skippedBy ??= {})[r.dimension] = e.reason;
      }
    }
  }
  return { ...c, files: [...byFile.values()] };
}

type Entry = { file: string; status: "reviewed" } | { file: string; status: "skipped"; reason: string };

/** The usable coverage entries one reviewer returned, at most one per file ("reviewed" wins). */
function accounted(r: DimensionFindings, listed: ReadonlyMap<string, unknown>, cwd: string): Entry[] {
  const out = new Map<string, Entry>();
  for (const raw of Array.isArray(r.coverage) ? r.coverage : []) {
    const e = raw as { file?: unknown; status?: unknown; reason?: unknown } | null;
    if (!e || typeof e.file !== "string") continue;
    // The exact name first: only a name that is not on the list is tidied up ("./a.ts", "/abs/cwd/a.ts").
    let file = listed.has(e.file) ? e.file : isAbsolute(e.file) ? relative(cwd, e.file) : e.file.replace(/^(\.\/)+/, "");
    if (listed.has(`${file}/`)) file += "/"; // a folder named without its slash
    if (!listed.has(file)) continue;
    if (e.status === "reviewed") out.set(file, { file, status: "reviewed" });
    else if (e.status === "skipped" && typeof e.reason === "string" && e.reason.trim() && !out.has(file)) {
      out.set(file, { file, status: "skipped", reason: e.reason.trim() });
    }
  }
  return [...out.values()];
}

/**
 * True when "no findings" is an answer, not a failure: this reviewer accounted for a changed file, or had none of its
 * own to account for. `dimension` is the one hivekit gave it, not the one it wrote down.
 */
export function mayFindNothing(c: Coverage | undefined, r: DimensionFindings, dimension: string, cwd: string): boolean {
  if (!c?.files.length) return false;
  return !c.files.some((f) => f.owner === dimension) || accounted(r, new Map(c.files.map((f) => [f.file, f])), cwd).length > 0;
}

export async function finishCoverage(c: Coverage, results: DimensionFindings[], cwd: string, runDir: string): Promise<Coverage> {
  const settled = settleCoverage(c, results, cwd);
  await saveCoverage(runDir, settled);
  return settled;
}

export function uncoveredFiles(c: Coverage | undefined): string[] {
  return (c?.files ?? []).filter((f) => f.status !== "reviewed" && f.status !== "skipped").map((f) => f.file);
}

/** Give every file one reviewer who must account for it, neighbours together; without it each can leave a file to another. */
export async function assignCoverage(c: Coverage, dimensions: readonly string[], runDir: string): Promise<Coverage> {
  const files = c.files.map((f, i) => ({ ...f, owner: dimensions[Math.floor((i * dimensions.length) / c.files.length)] }));
  const assigned = { ...c, files };
  await saveCoverage(runDir, assigned);
  return assigned;
}

/** Prompt section telling the planner or a reviewer about the changed files; empty when there is no list. */
export function coverageSection(c: Coverage | undefined, runDir: string, who: "planner" | "reviewer" | "evaluator"): string {
  const diff = join(runDir, DIFF_FILE);
  // The list can hold only entries git could not compare; the diff is empty then.
  if (!c || c.notApplicable || (who === "evaluator" && !statSync(diff, { throwIfNoEntry: false })?.size)) {
    return who === "evaluator" ? "There is no diff for this run: for the removal rule below, \"the diff\" means the code at the cited file and line." : "";
  }
  const list = join(runDir, COVERAGE_FILE);
  const what = `hivekit compared the code with \`${c.base}\`: ${c.files.length} changed file(s), listed in \`${list}\`. The diff is \`${diff}\`; it leaves out new files that are not in git yet, and files or folders hivekit could not compare. A listed file that looks unchanged was changed in a commit and put back without committing. An entry that is a folder is either a repository of its own or many new files together: look inside.`;
  if (who === "evaluator") return `- Diff under review: \`${diff}\` (${c.files.length} changed files, listed in \`${list}\`)`;
  if (who === "planner") {
    return `## Changed files\n\n${what} Read both. Whatever else the task asks for, the review agents must account for every changed file, so say in the spec which dimensions should look at which. hivekit also gives every file one agent that must account for it.`;
  }
  return `## Changed files: account for every one

${what} Read both, in parts if they are long.

Entries with \`"owner": "{{dimension}}"\` are **yours**: open every one of them, and also report a serious problem outside your dimension there. Look at other files where your dimension needs it.

Add a \`coverage\` list to your JSON with an entry for every file of yours, and for any other you read, named exactly as on the list:

\`\`\`json
"coverage": [
  { "file": "src/a.ts", "status": "reviewed" },
  { "file": "package-lock.json", "status": "skipped", "reason": "generated file" }
]
\`\`\`

- \`reviewed\` means you read what changed in that file and looked for problems in your dimension. That counts when nothing in it concerns {{dimension}}, too. Never write it for a file you did not open.
- \`skipped\` means nobody needs to read it, with a reason about the file itself, such as "generated file" or "binary". The report names skipped files.
- The review fails when a file is missing from every agent's list. No findings is a fine answer.`;
}
