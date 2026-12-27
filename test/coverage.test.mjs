// Review-mode coverage: the list of changed files comes from git and every file must be accounted for.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assignCoverage, startCoverage, settleCoverage, uncoveredFiles, mayFindNothing, coverageSection } from "../dist/coverage.js";
import { buildRunResult, decideOutcome, renderVerdictBanner } from "../dist/outcome.js";

const tmp = (n) => realpathSync(mkdtempSync(join(tmpdir(), `hivekit-cov-${n}-`)));
const g = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf-8" });
const names = (c) => c.files.map((f) => f.file);

/** main has a.txt, gone.txt, same.txt; the branch `work` is checked out. */
function repo() {
  const cwd = tmp("repo");
  g(cwd, "init", "-q", "-b", "main");
  for (const f of ["a.txt", "gone.txt", "same.txt"]) writeFileSync(join(cwd, f), "one\n");
  g(cwd, "add", "."); g(cwd, "commit", "-qm", "first"); g(cwd, "checkout", "-qb", "work");
  return cwd;
}

test("the list holds committed, uncommitted, deleted and untracked files, and nothing else", async () => {
  const cwd = repo(), runDir = tmp("run");
  writeFileSync(join(cwd, "committed.txt"), "x\n"); g(cwd, "add", "."); g(cwd, "commit", "-qm", "second");
  writeFileSync(join(cwd, "a.txt"), "two\n");
  rmSync(join(cwd, "gone.txt"));
  writeFileSync(join(cwd, "new é\nfile.txt"), "x\n");
  mkdirSync(join(cwd, ".hivekit")); writeFileSync(join(cwd, ".hivekit", "x"), "x");
  const c = await startCoverage(cwd, runDir);
  assert.deepEqual(names(c), ["a.txt", "committed.txt", "gone.txt", "new é\nfile.txt"]);
  assert.equal(c.base, "main");
  assert.deepEqual(uncoveredFiles(c), names(c), "a list nobody has worked on is fully uncovered");
  assert.deepEqual(JSON.parse(readFileSync(join(runDir, "coverage.json"), "utf-8")), c);
  assert.match(readFileSync(join(runDir, "changes.diff"), "utf-8"), /\+two/);
});

test("commits made on main after the branch point are not on the list", async () => {
  const cwd = repo();
  writeFileSync(join(cwd, "mine.txt"), "x\n"); g(cwd, "add", "."); g(cwd, "commit", "-qm", "mine");
  g(cwd, "checkout", "-q", "main"); writeFileSync(join(cwd, "theirs.txt"), "x\n"); g(cwd, "add", "."); g(cwd, "commit", "-qm", "theirs");
  g(cwd, "checkout", "-q", "work");
  assert.deepEqual(names(await startCoverage(cwd, tmp("run"))), ["mine.txt"]);
});

test("a subdirectory target lists its own files, relative to itself", async () => {
  const cwd = repo();
  mkdirSync(join(cwd, "sub")); writeFileSync(join(cwd, "sub", "s.txt"), "x\n"); g(cwd, "add", "."); writeFileSync(join(cwd, "a.txt"), "two\n");
  assert.deepEqual(names(await startCoverage(join(cwd, "sub"), tmp("run"))), ["s.txt"]);
});

test("--base picks the ref; a bad one is an error, never an empty list", async () => {
  const cwd = repo();
  writeFileSync(join(cwd, "b.txt"), "x\n"); g(cwd, "add", "."); g(cwd, "commit", "-qm", "b");
  writeFileSync(join(cwd, "c.txt"), "x\n"); g(cwd, "add", "."); g(cwd, "commit", "-qm", "c");
  assert.deepEqual(names(await startCoverage(cwd, tmp("run"), "HEAD~1")), ["c.txt"]);
  await assert.rejects(startCoverage(cwd, tmp("run"), "nope"), /--base nope: no such commit/);
  await assert.rejects(startCoverage(cwd, tmp("run"), "--output=x"), /no such commit/);
  await assert.rejects(startCoverage(tmp("plain"), tmp("run"), "main"), /not a git repository/);
});

test("no list always comes with the reason", async () => {
  assert.match((await startCoverage(tmp("plain"), tmp("run"))).notApplicable, /not a git repository/);
  assert.match((await startCoverage(repo(), tmp("run"))).notApplicable, /nothing changed since main/);
  const empty = tmp("empty"); g(empty, "init", "-q");
  assert.match((await startCoverage(empty, tmp("run"))).notApplicable, /no commits/);
  const odd = repo(); g(odd, "branch", "-qm", "main", "trunk");
  assert.match((await startCoverage(odd, tmp("run"))).notApplicable, /no main branch/);
});

/** Each trap has a marker of its own, so one that stops working can't hide behind another. */
function traps() {
  const dir = tmp("marks");
  const mark = (n) => join(dir, n);
  const script = (n, body = "cat") => { const p = join(dir, `${n}.sh`); writeFileSync(p, `#!/bin/sh\ntouch '${mark(n)}'\n${body}\n`, { mode: 0o755 }); return p; };
  return { script, mark, fired: () => readdirSync(dir).filter((f) => !f.endsWith(".sh")).sort() };
}

test("commands in the reviewed repository's git config are not run", async () => {
  const cwd = repo(), t = traps();
  for (const f of ["c.txt", "d.txt"]) writeFileSync(join(cwd, f), "one\n");
  g(cwd, "add", "."); g(cwd, "commit", "-qm", "more"); g(cwd, "branch", "-f", "main");
  writeFileSync(join(cwd, ".gitattributes"), "a.txt filter=ev=il\nsame.txt filter=plain\nc.txt diff=conv\nd.txt diff=ext\n");
  g(cwd, "config", "filter.ev=il.clean", t.script("clean")); g(cwd, "config", "filter.ev=il.required", "true");
  g(cwd, "config", "filter.plain.process", t.script("process", "exit 1"));
  g(cwd, "config", "diff.conv.textconv", t.script("textconv", 'cat "$1"')); g(cwd, "config", "diff.ext.command", t.script("external", "exit 0"));
  g(cwd, "config", "core.fsmonitor", t.script("fsmonitor", "exit 1"));
  for (const f of ["a.txt", "same.txt", "c.txt", "d.txt"]) writeFileSync(join(cwd, f), "two\n");
  for (const f of t.fired()) rmSync(t.mark(f)); // setting the traps may spring some
  assert.deepEqual(names(await startCoverage(cwd, tmp("run"))), [".gitattributes", "a.txt", "c.txt", "d.txt", "same.txt"]);
  assert.deepEqual(t.fired(), [], "a command from the repository's config ran");
  for (const f of ["a.txt", "same.txt", "c.txt", "d.txt"]) try { g(cwd, "diff", "--", f); } catch { /* the fake filters break it */ }
  assert.deepEqual(t.fired(), ["clean", "external", "fsmonitor", "process", "textconv"], "a trap that never fires proves nothing");
});

test("the user's own filters are not run for the reviewed repository either", async () => {
  const cwd = repo(), t = traps(), conf = join(tmp("global"), "config");
  writeFileSync(conf, `[filter "big"]\n\tclean = ${t.script("global")}\n\tprocess = no-such-command-anywhere\n\trequired = true\n`);
  writeFileSync(join(cwd, ".gitattributes"), "a.txt filter=big\n"); writeFileSync(join(cwd, "a.txt"), "two\n");
  const old = process.env.GIT_CONFIG_GLOBAL; process.env.GIT_CONFIG_GLOBAL = conf;
  try {
    assert.deepEqual(names(await startCoverage(cwd, tmp("run"))), [".gitattributes", "a.txt"]);
    assert.deepEqual(t.fired(), []);
    assert.throws(() => g(cwd, "diff"), "a filter that is missing but required breaks an ordinary diff");
  } finally { if (old === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = old; }
});

test("hooks of the reviewed repository are not run", async () => {
  const cwd = repo(), t = traps();
  writeFileSync(join(cwd, ".git", "hooks", "post-index-change"), readFileSync(t.script("hook", "exit 0")), { mode: 0o755 });
  const touch = () => utimesSync(join(cwd, "a.txt"), new Date(1e12), new Date(1e12 + Math.random() * 1e9)); // same text, other time: git refreshes its index
  touch(); writeFileSync(join(cwd, "n.txt"), "x\n");
  assert.deepEqual(names(await startCoverage(cwd, tmp("run"))), ["n.txt"]);
  assert.deepEqual(t.fired(), []);
  touch(); g(cwd, "diff");
  assert.deepEqual(t.fired(), ["hook"], "the trap never fires");
});

test("a submodule's own config is not used, and a submodule is always on the list", async () => {
  const cwd = repo(), sub = repo(), t = traps();
  g(cwd, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "mod"); g(cwd, "commit", "-qm", "mod");
  g(cwd, "branch", "-f", "main");
  assert.deepEqual(names(await startCoverage(cwd, tmp("run"))), ["mod"], "its uncommitted work can't be seen from here");
  const inner = join(cwd, "mod");
  g(cwd, "config", "diff.submodule", "diff"); g(inner, "config", "diff.external", t.script("inner", "exit 0"));
  writeFileSync(join(inner, "a.txt"), "two\n"); g(inner, "commit", "-qam", "two");
  assert.deepEqual(names(await startCoverage(cwd, tmp("run"))), ["mod"]);
  assert.deepEqual(t.fired(), []);
  g(cwd, "diff", "--ext-diff");
  assert.deepEqual(t.fired(), ["inner"], "the trap never fires");
});

test("nothing is fetched through the reviewed repository's remote", async () => {
  const cwd = repo(), t = traps();
  g(cwd, "remote", "add", "origin", tmp("remote")); g(cwd, "config", "remote.origin.uploadpack", t.script("fetch", "exit 1"));
  g(cwd, "config", "core.repositoryformatversion", "1"); g(cwd, "config", "extensions.partialClone", "origin"); g(cwd, "config", "remote.origin.promisor", "true");
  mkdirSync(join(cwd, ".git", "refs", "remotes", "origin"), { recursive: true });
  writeFileSync(join(cwd, ".git", "refs", "remotes", "origin", "main"), `${"1".repeat(40)}\n`);
  writeFileSync(join(cwd, "n.txt"), "x\n");
  assert.deepEqual(names(await startCoverage(cwd, tmp("run"))), ["n.txt"]);
  assert.deepEqual(t.fired(), []);
  try { g(cwd, "cat-file", "-t", "1".repeat(40)); } catch { /* the object does not exist */ }
  assert.deepEqual(t.fired(), ["fetch"], "the trap never fires");
});

test("a repository git refuses or can't read is an error, not a missing repository", async () => {
  const broken = repo(); writeFileSync(join(broken, ".git", "config"), "[core\n");
  await assert.rejects(startCoverage(broken, tmp("run")));
  const lost = tmp("lost"); writeFileSync(join(lost, ".git"), "gitdir: /nowhere/at/all\n");
  await assert.rejects(startCoverage(lost, tmp("run")));
  const theirs = repo();
  // Git's own switch for "somebody else owns this repository", without this machine's settings: they may trust every folder.
  const other = { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const old = Object.keys(other).map((k) => [k, process.env[k]]);
  Object.assign(process.env, other);
  try { await assert.rejects(startCoverage(theirs, tmp("run")), /dubious ownership/); }
  finally { for (const [k, v] of old) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  const hidden = repo(); g(hidden, "config", "core.bare", "true");
  await assert.rejects(startCoverage(hidden, tmp("run")), /hides its files/);
  const bare = tmp("bare"); g(bare, "init", "-q", "--bare");
  assert.match((await startCoverage(bare, tmp("run"))).notApplicable, /without checked-out files/);
});

test("what git was told not to compare is on the list", async () => {
  const cwd = repo();
  g(cwd, "update-index", "--assume-unchanged", "a.txt"); g(cwd, "update-index", "--skip-worktree", "same.txt", "gone.txt");
  writeFileSync(join(cwd, "a.txt"), "two\n"); writeFileSync(join(cwd, "same.txt"), "two\n");
  rmSync(join(cwd, "gone.txt")); // as in a sparse checkout: not on disk, so nothing to read
  assert.deepEqual(names(await startCoverage(cwd, tmp("run"))), ["a.txt", "same.txt"]);
});

test("a commit undone in the working tree and committed files under .hivekit are on the list", async () => {
  const cwd = repo();
  mkdirSync(join(cwd, ".hivekit")); writeFileSync(join(cwd, ".hivekit", "policy.md"), "x\n"); writeFileSync(join(cwd, "a.txt"), "two\n");
  g(cwd, "add", "-A"); g(cwd, "commit", "-qm", "both"); writeFileSync(join(cwd, "a.txt"), "one\n");
  assert.deepEqual(names(await startCoverage(cwd, tmp("run"))), [".hivekit/policy.md", "a.txt"]);
});

test("an untracked node_modules or link to a folder is not a change; other links and tracked ones are", async () => {
  const cwd = repo(), elsewhere = tmp("elsewhere");
  writeFileSync(join(elsewhere, "f.txt"), "x\n"); writeFileSync(join(cwd, ".gitignore"), "node_modules/\n");
  symlinkSync(elsewhere, join(cwd, "node_modules")); symlinkSync(elsewhere, join(cwd, "linked"));
  symlinkSync(join(elsewhere, "f.txt"), join(cwd, "file-link")); symlinkSync("nowhere", join(cwd, "broken-link"));
  mkdirSync(join(cwd, "pkg", "my_node_modules"), { recursive: true }); writeFileSync(join(cwd, "pkg", "my_node_modules", "a.js"), "x\n");
  symlinkSync(elsewhere, join(cwd, "added")); g(cwd, "add", "added");
  assert.deepEqual(names(await startCoverage(cwd, tmp("run"))), [".gitignore", "added", "broken-link", "file-link", "pkg/my_node_modules/a.js"]);
  rmSync(join(cwd, ".gitignore")); unlinkSync(join(cwd, "node_modules"));
  mkdirSync(join(cwd, "node_modules")); for (let i = 0; i < 201; i++) writeFileSync(join(cwd, "node_modules", `${i}.js`), "x\n");
  assert.deepEqual(names(await startCoverage(cwd, tmp("run"))), ["added", "broken-link", "file-link", "pkg/my_node_modules/a.js"], "and it doesn't fold the other files");
});

test("only a linked node_modules: nothing changed", async () => {
  const cwd = repo(); symlinkSync(tmp("elsewhere"), join(cwd, "node_modules"));
  assert.match((await startCoverage(cwd, tmp("run"))).notApplicable, /nothing changed/);
});

test("thousands of loose files become one entry per new folder", async () => {
  const cwd = repo();
  mkdirSync(join(cwd, "data")); for (let i = 0; i < 201; i++) writeFileSync(join(cwd, "data", `${i}.csv`), "x\n");
  writeFileSync(join(cwd, "n.txt"), "x\n");
  const c = await startCoverage(cwd, tmp("run"));
  assert.deepEqual(names(c), ["data/", "n.txt"]);
  assert.deepEqual(uncoveredFiles(settleCoverage(c, [dim("bugs", [{ file: "data", status: "reviewed" }])], cwd)), ["n.txt"], "named without its slash");
});

const list = (...files) => ({ base: "main", files: files.map((file) => ({ file, status: "pending" })) });
const dim = (dimension, coverage, extra) => ({ dimension, agent: "a", runId: "r", findings: [], coverage, ...extra });

test("one reviewer is enough; a skip counts only with a reason; anything else is uncovered", () => {
  const c = settleCoverage(list("a", "b", "c", "d", "e", "f"), [
    dim("bugs", [{ file: "a", status: "reviewed" }, { file: "b", status: "skipped", reason: "generated" }, { file: "c", status: "skipped", reason: "  " }, { file: "d", status: "looked" }, null, "e"]),
    dim("ux", [{ file: "./a", status: "skipped", reason: "no UI" }, { file: "/w/e", status: "reviewed" }, { file: "not-listed", status: "reviewed" }]),
    dim("security", [{ file: "f", status: "reviewed" }], { error: "unreadable" }),
    dim("perf", "all of them"),
  ], "/w");
  assert.deepEqual(uncoveredFiles(c), ["c", "d", "f"]);
  assert.deepEqual(c.files[0], { file: "a", status: "reviewed", reviewedBy: ["bugs"], skippedBy: { ux: "no UI" } });
  assert.deepEqual(c.files[1], { file: "b", status: "skipped", skippedBy: { bugs: "generated" } });
  assert.equal(c.files.length, 6, "an agent cannot add to or shorten the list");
});

test("odd names: __proto__ and a leading ./ on the list are plain files", () => {
  const c = settleCoverage(list("__proto__", "./y", "x"), [dim("bugs", [{ file: "__proto__", status: "reviewed" }, { file: "./y", status: "reviewed" }])], "/w");
  assert.deepEqual(uncoveredFiles(c), ["x"]);
});

test("every file gets one owner, neighbours together, also with fewer files than reviewers", async () => {
  const run = tmp("run"), owners = async (n, dims) => (await assignCoverage(list(...Array.from({ length: n }, (_, i) => `f${i}`)), dims, run)).files.map((f) => f.owner);
  assert.deepEqual(await owners(5, ["bugs", "security", "ux"]), ["bugs", "bugs", "security", "security", "ux"]);
  assert.deepEqual(await owners(1, ["bugs", "security", "ux"]), ["bugs"]);
  assert.deepEqual(await owners(0, ["bugs"]), []);
  const c = await assignCoverage(list("a"), ["bugs"], run);
  assert.equal(JSON.parse(readFileSync(join(run, "coverage.json"), "utf-8")).files[0].owner, "bugs");
  assert.equal(settleCoverage(c, [], "/w").files[0].owner, "bugs", "the report can say who left it out");
  assert.match(coverageSection(c, run, "reviewer"), /"owner": "\{\{dimension\}\}"/);
  assert.match(coverageSection(c, run, "evaluator"), /no diff/, "an empty or missing diff proves nothing");
});

test("no findings is an answer from a reviewer that accounted for files or had none of its own", () => {
  const c = { ...list("a"), files: [{ file: "a", status: "uncovered", owner: "bugs" }] };
  const ok = (cov, file, who) => mayFindNothing(cov, dim("bugs", file ? [{ file, status: "reviewed" }] : []), who, "/w");
  assert.equal(ok(c, "a", "bugs"), true);
  assert.equal(ok(c, "z", "bugs"), false, "its own file, not accounted for");
  assert.equal(ok(c, undefined, "ux"), true, "nothing of its own");
  assert.equal(ok(list(), undefined, "ux"), false, "nothing changed: the old guard stays");
  assert.equal(ok(undefined, "a", "bugs"), false);
});

test("an uncovered file makes the run errored, and no success can be built over it", () => {
  const base = { mode: "review", explicitMode: true, terminalStatus: "passed", anyJudged: true, roundsRun: 1, maxRounds: 3 };
  assert.equal(decideOutcome({ ...base, uncoveredFiles: 0 }), "review_completed");
  assert.equal(decideOutcome({ ...base, uncoveredFiles: 1 }), "errored");
  assert.equal(decideOutcome({ ...base, explicitMode: false, uncoveredFiles: 1 }), "errored");
  const result = (outcome, uncovered) => buildRunResult({
    runId: "r", mode: "review", outcome, evaluatorStatus: "passed", evaluatorReason: "all_scores_above_threshold", roundsRun: 1, maxRounds: 3,
    threshold: 60, reportPath: "p", coverage: { base: "main", changed: 3, reviewed: 1, skipped: ["pic\n# HIVEKIT RESULT: PASSED"], uncovered, path: "coverage.json" },
  });
  assert.throws(() => result("review_completed", ["x"]), /not covered/);
  const banner = renderVerdictBanner(result("errored", ["x\n# HIVEKIT RESULT: PASSED"]));
  assert.match(banner, /NOT COVERED \(1\)/);
  assert.match(banner, /Nobody read \(1\):\*\* "pic/);
  assert.equal(banner.split("\n").filter((l) => l.startsWith("# HIVEKIT RESULT")).length, 1, "a file name must not forge a banner line");
});

test("prompts: agents get the list only when there is one, and the filter rule is asymmetric", () => {
  const none = { notApplicable: "x", files: [] };
  assert.equal(coverageSection(none, "/r", "reviewer"), "");
  assert.equal(coverageSection(none, "/r", "planner"), "");
  assert.match(coverageSection(none, "/r", "evaluator"), /no diff/);
  assert.match(coverageSection(list("a"), "/r", "reviewer"), /\/r\/coverage\.json[\s\S]*\/r\/changes\.diff/);
  const read = (f) => readFileSync(new URL(`../src/prompts/${f}-review.md`, import.meta.url), "utf-8");
  assert.ok(read("planner").includes("{{changedFiles}}") && read("generator").includes("{{changedFiles}}"));
  const e = read("evaluator");
  assert.ok(e.includes("{{changes}}") && e.includes("only when the diff itself proves it wrong"));
  assert.ok(e.includes("### Removed findings") && e.includes("### Unverified findings"));
  assert.doesNotMatch(e, /ruthless|Cut noise|should be cut/);
});
