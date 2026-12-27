<div align="center">
<pre>
██╗  ██╗ ██╗ ██╗   ██╗ ███████╗ ██╗  ██╗ ██╗ ████████╗
██║  ██║ ██║ ██║   ██║ ██╔════╝ ██║ ██╔╝ ██║ ╚══██╔══╝
███████║ ██║ ██║   ██║ █████╗   █████╔╝  ██║    ██║   
██╔══██║ ██║ ╚██╗ ██╔╝ ██╔══╝   ██╔═██╗  ██║    ██║   
██║  ██║ ██║  ╚████╔╝  ███████╗ ██║  ██╗ ██║    ██║   
╚═╝  ╚═╝ ╚═╝   ╚═══╝   ╚══════╝ ╚═╝  ╚═╝ ╚═╝    ╚═╝   
</pre>

**Declare what done means — hivekit builds until it's true.**

*Terraform for software* — intent-as-source for AI agents, the reference compiler for `HIVE.md`

write intent · verify by tiers · reconcile to green · Planner → Generator → Evaluator · Claude Max OAuth · Apache-2.0

[![License: Apache 2.0](https://img.shields.io/badge/license-Apache_2.0-blue.svg)](LICENSE)
&nbsp;[![CI](https://github.com/jrobnc/hivekit/actions/workflows/ci.yml/badge.svg)](https://github.com/jrobnc/hivekit/actions/workflows/ci.yml)
&nbsp;![Built on](https://img.shields.io/badge/built%20on-Claude%20Agent%20SDK-d97757)
&nbsp;![Status](https://img.shields.io/badge/status-alpha-orange)

[Spec](docs/HIVE_SPEC.md) · [Quickstart](#get-started-60-seconds) · [Example](examples/hello-hive) · [Modes](#modes) · [License](LICENSE)

</div>

---

## What it is

`hivekit` turns a **`HIVE.md`** — a small markdown file describing *what you want* and *how "done" is verified* — into finished, verified work. You write the intent; hivekit plans it, builds it, and reconciles the result against your criteria until they hold. Models and agents are disposable; **the intent file is the durable asset.**

It's a **deterministic** multi-agent orchestrator built on the [Claude Agent SDK](https://docs.anthropic.com/en/docs/agents/agent-sdk): the control loop is plain TypeScript, agents run inside bounded phases, and the LLM is never the control plane.

## How it works (30 seconds)

```
HIVE.md  ──►  Planner  ──►  plan.md  ──►  Generator  ──►  Evaluator  ──►  pass ─► done
(you write     compiles    (generated)    builds code     grades vs            │
 intent +                                                  pinned criteria    fail ─► feedback ─► retry
 done-criteria)                                            by tier
```

- **Planner** (Opus) compiles your `HIVE.md` into a plan.
- **Generator** (Sonnet, Opus after a rejected round) writes the code.
- **Evaluator** (Opus) grades the result against your **Success Criteria** — reading hivekit's own transcripts of your `[auto]` commands, judging `[judge]` ones, gating `[human]` ones — and loops until they hold.
- **Advisor** (Opus, Fable when escalated) checks the plan before execution, verifies nothing was skipped before accepting a PASS, and diagnoses repeated failures mid-loop. Optional — disable with `HIVEKIT_ADVISOR=0`.
- **Advisor at `--depth quick`** runs only the done check (catches a false PASS); the plan and stuck checks run at standard and deep depth.
- **Jev** (TypeSafe System One) — an optional, opt-in yes/no gate that decides whether the generator is stuck on the same failure. Off unless `HIVEKIT_JEV=1` and a key is set; text is masked (emails, phone numbers) and capped before it leaves, and spend stops at `HIVEKIT_JEV_BUDGET`.

Every stage starts on its cheapest tier and the run escalates itself only on evidence: a rejected round sends the next build to Opus, and the advisor moves to Fable when the same failure repeats or `Stakes: high` is declared.

| Stage | Starts on | Moves up when |
|---|---|---|
| Planner | Opus | never |
| Generator | Sonnet | the previous round was rejected: Opus |
| Evaluator | Opus | never |
| Advisor | Opus | stuck check always, done check if `Stakes: high` is declared: Fable |
| Agent with no role | Sonnet | n/a |

Same shape as Terraform or a Kubernetes reconcile loop: declare the desired state, a controller drives reality toward it — except here the desired state is *what "done" means*, and the controller is a build loop.

## Get started (60 seconds)

```bash
git clone https://github.com/jrobnc/hivekit && cd hivekit
npm ci && npm run build

# end-to-end example: a HIVE.md that builds a slugify util with tests
./bin/hivekit --cwd examples/hello-hive
```

hivekit auto-discovers the `HIVE.md`, compiles it, builds `src/slugify.js` + a test, and hivekit itself runs the `[auto]` command (`npm test`) and hands the Evaluator the transcript — then writes a report with a **Pinned Criteria Verification** table.

Point it at your own project:

```bash
hivekit --intent HIVE.md --cwd ~/dev/my-app    # or drop a HIVE.md in the dir and omit --intent
```

## HIVE.md — intent-as-source

A `HIVE.md` is human-authored markdown (**not** YAML). Every **Success Criterion** declares *how it is verified*:

```markdown
# HIVE.md
## Objective
Add a CSV export button to the reports page.
## Success Criteria
- [auto]  GET /reports/:id/export.csv returns 200 text/csv; an integration test covers 0 rows and many: `npm test -- export`
- [judge] Column order + headers match what's on screen — intuitive in a spreadsheet.
- [human] Sign-off that the file opens cleanly in Excel and Google Sheets.
## Constraints
Use the existing reports query + auth; no new dependencies.
## Out of Scope
No XLSX/PDF; no scheduled exports.
```

| Tier | Meaning | hivekit does |
|---|---|---|
| `[auto]` | programmatic — a test / command / exit code | **hivekit runs the command itself** and gates on its exit code |
| `[judge]` | qualitative — an LLM judges against your words | single evaluator; panel planned |
| `[human]` | needs a person | flags it as a gate; **never self-declares it done** |

### Executable checks (`[auto]`)

Give an `[auto]` criterion its command in one of two forms:

```markdown
- [auto] tests pass: `npm test`

- [auto] full suite passes
  ```check
  npm ci
  npm test
  ```
```

**A trailing code span on an `[auto]` bullet is a command and will be executed** (a bullet ending in `` `ReportsPage` `` will run it and fail). If a bullet has both forms, the `check` block wins.

Before every evaluation round hivekit runs each command itself (`bash -c` with the run's PATH, not a login shell, sequentially, in `--cwd`). The environment is stripped first: `ANTHROPIC_*`, `CLAUDE_CODE_OAUTH_TOKEN` and any variable whose name ends in `TOKEN`, `SECRET`, `PASSWORD`, `API_KEY` or `PRIVATE_KEY` are removed; `HIVEKIT_CHECK_ENV_KEEP` (comma-separated names) passes named secret-looking variables through, but never the `ANTHROPIC_*`/OAuth credentials. Each check gets 600 s (`HIVEKIT_CHECK_TIMEOUT` seconds overrides, clamped to Node's timer maximum, about 24.8 days); on timeout the process group gets SIGTERM, then SIGKILL 5 s later. Do not background processes in a check: one that exits 0 but leaves a background process running is recorded `orphanedPipes: true` and its pipes are abandoned. It records a transcript in `checks-round-N.json` and gives the Evaluator that transcript as **the only admissible evidence** — the Evaluator has `Read/Glob/Grep` only and cannot run anything. A non-zero exit or a timeout fails the round in code (`auto_check_failed`), whatever the Evaluator writes. Commands are not sandboxed. **Who is trusted:** in build and improve mode the intent file is trusted and its commands run. In review mode the commands run only if the intent file is outside `--cwd` (both paths realpath'd; a symlink located inside `--cwd` counts as inside), or they come from `--check`, or `HIVEKIT_REVIEW_ALLOW_BASH=1` is set. Otherwise they are not run: the criterion is reported as `auto (not run: intent is inside the reviewed tree)` and hivekit prints one WARN.

An `[auto]` bullet with no command still works but is labelled `auto (unverified)`, graded from the code, and parsing prints a `WARN` line for it.

### Review mode accounts for every changed file

Before any agent starts, hivekit lists the files that changed since the main branch (`--base <ref>` picks another ref; uncommitted and untracked files count) in `coverage.json`, and saves the diff as `changes.diff`. hivekit gives every file one reviewer who must account for it. Reviewers report files as `reviewed`, or `skipped` with a reason; the report names every file that was only skipped. If a file is missing from every reviewer's list, the run ends as `errored` (exit 4) and the report names it. The list comes from git, so an agent cannot shorten it; that a file was really read is still the agent's word. Files that git was told not to compare, and checked-out submodules, are always on the list; a submodule, or a folder with many new files, is one entry. Untracked `node_modules` and untracked links to a folder are left out.

With nothing to compare (not a git repository, no main branch, nothing changed) the whole codebase is reviewed as before, and the result says why there was no list. The evaluator may remove a finding only when the diff proves it wrong; everything else it could not confirm is listed as unverified.

### The builder does not instruct its own checkers

The evaluator and the advisor are fresh agents: they never see the builder's conversation, and they start without the notes Claude keeps per project (its auto-memory). In build and improve mode they do start with the project's instruction files (`CLAUDE.md`, `AGENTS.md` and the like), because those hold the rules to judge by, and the evaluator reads the plan and the builder's progress notes. So they are independent of the author's conversation, not of the project's instructions.

hivekit records those files before the first agent runs, and looks again right before each check:

- in every folder of the target except `node_modules`, `.git` and `.hivekit`, and in the folders above it;
- with the rules, skills, agents, commands and hooks in each `.claude` there, except the one in your home folder and by-products of running them (`__pycache__`, `*.pyc`, `*.log`, `node_modules`; a `.md` file always counts);
- the settings in the target's own `.claude`, and `.claude/settings.local.json` at the top of its checkout and in the repository's main checkout (for a bare repository, inside it). Approving a permission for good in another session there counts as a change.

A target with more than 100,000 folders can't be looked through completely, so it always counts as changed.

If one is different, the evaluator and the advisor start without the project's files. They get the names, and copies of the texts from the start of the run (not of settings, `CLAUDE.local.md`, or files over 256 KB). The report and `result.json` (`instructionFilesChanged`) name every file that was different at any look.

Not covered:

- files that an instruction file imports, and scripts that a hook in the settings runs from somewhere else, such as `.claude/scripts`;
- folders behind a link that leaves the repository, except a linked `.claude`;
- a process the builder leaves running that writes after the look;
- your own user-level files;
- what an earlier run left behind: it is the starting version of the next one.

`node test/network/isolation-live.mjs --live` checks what the agents see with real, paid model calls.

### A task that asks for a commit gets one

Put `Commit: yes` on a line of its own in the task or HIVE.md, or write the sentence "Commit on this branch; do not push."
After the builders finish, hivekit then runs `git status`. If new files are uncommitted, it starts one short agent, once
per round, to commit what belongs to the task. New files still uncommitted afterwards are noted in `progress.md`, where the
evaluator, which has no shell, can see them. The run itself never fails because of this step.

hivekit does not interpret other wordings, and "do not commit", "never commit" or `Commit: no` anywhere switches this off.
Files that already had uncommitted changes before the run are named to the agent as not its own. hivekit starts no agent and
only writes the note when files were already staged, more than 200 files had changes, one of those files has been changed,
renamed or deleted since, no branch is checked out, or a merge, rebase, cherry-pick, revert or bisect is under way.

### Review mode is read-only

In `--mode review` the planner, reviewers, evaluator and advisor get `Read/Glob/Grep` and nothing else, so a prompt injection in unfamiliar code cannot turn into code execution; hivekit saves the spec, findings and report they return. What can and cannot run on your machine in review mode:

- Agents get `Read/Glob/Grep` only, no shell.
- None of your connected services (MCP servers, claude.ai connectors) load. The same goes for the evaluator and the advisor in build and improve mode.
- Only your user-level Claude settings load. The reviewed repo's `.claude/settings*.json`, its hooks and its `CLAUDE.md` are not loaded.
- `[auto]` commands from a `HIVE.md` inside the reviewed repo are **not** run.
- What does run: commands from an intent file outside the repo, or from `--check`, through `bash -c` (the run's PATH; no login profile) with the environment stripped as above.
- Failed checks are reported, not enforced: an explicit `--mode review` run still exits 0, and the banner says `reported, not enforced in review mode`.
- hivekit itself runs `git` in the reviewed repo to list the changed files. Diff drivers, filters, hooks, the fsmonitor hook and object fetching from that repo's own config are switched off for it.
- `HIVEKIT_REVIEW_ALLOW_BASH=1` turns both back on: `Bash` for the planner, reviewers and advisor (the evaluator never gets it) and the commands of a repo-resident intent. A prompt injection in the reviewed repo can then execute commands on your machine.
- hivekit writes `.hivekit/runs/` and `.git/info/exclude` into the repo, and sends repo content to the model provider.

> A criterion with no verifier is a wish, not a criterion. The tier sets autonomy — `[auto]` runs free, `[human]` stops at a gate. Full spec: **[docs/HIVE_SPEC.md](docs/HIVE_SPEC.md)**.

## Agents

An agent definition is a `HIVE.md` body preceded by a small `key: value` front matter block (`name`, `schedule`, `project`, `principal`, `output`, `budget_usd`). `hivekit --agent <file>` runs it exactly like `--intent` on the body, names the run after the agent, and records `agent` in `result.json` and the ledger. `hivekit --agent <file> --validate [--json]` checks the file and spends nothing; a broken file exits 2 before any run starts.

hivekit owns the format and the judging only. Scheduling, repo access and budgets belong to whatever launches it: the front matter keys other than `name` are checked for syntax and never acted on. See **[docs/AGENT_SPEC.md](docs/AGENT_SPEC.md)** and the example [`examples/agents/dependency-watch.md`](examples/agents/dependency-watch.md).

## Anatomy of a run — what a spec turns into

A `HIVE.md` isn't "executed" directly. hivekit **compiles it to a markdown plan, builds against the plan, then reconciles the result against your pinned criteria.** No YAML, no DSL — every intermediate artifact is human-readable markdown you can open and inspect.

```
1. HIVE.md           you write it: Objective + Success Criteria (tagged) + Constraints + Out of Scope
        │
        ▼  Planner (Opus) reads the HIVE.md + the target repo, COMPILES →
2. plan.md           generated markdown: technical design + an ordered sprint plan whose
        │            "definition of done" is your Success Criteria, carried in verbatim
        ▼  Generator builds the code against plan.md (one sprint at a time)
3. working code      real edits in the target repo
        │
        ▼  Evaluator (Opus) grades the result against the PINNED criteria, by tier
4. report.md         a Pinned Criteria Verification table:
                       [auto]  → hivekit ran the command itself; the transcript is the evidence
                       [judge] → it scores against your words
                       [human] → marked PENDING — the run can't self-clear it
        │
        ├── all non-[human] criteria pass → done
        └── any fail → the Evaluator's feedback string is fed back to the Generator (step 2/3),
                       up to --max-turns rounds. The loop, not the model, decides pass/fail.
```

All of these land in `.hivekit/runs/{run-id}/` in the target project (see [Artifacts](#artifacts)), so a run is fully auditable after the fact — you can read exactly what it planned, built, and how it graded itself.

> **Run artifacts moved (2026-10-04):** from `.claude/harness/` to `.hivekit/runs/`. Claude Code refuses agent writes
> under `.claude/`, so improve agents could not write their progress notes there (HiveKit then aborted finished runs
> as "no progress") and evaluators opened with the refusal instead of the verdict. Old runs under `.claude/harness/`
> are left where they are. An improve round now also counts a changed working tree as progress, so a missing note
> alone never aborts a run that edited the code.

## Modes

Beyond `HIVE.md` builds, hivekit runs three modes against any codebase:

| Mode | What it does |
|---|---|
| **review** | 3–7 parallel specialist agents (one per dimension) → one deduplicated, scored report |
| **build** | implement features from a plan or a `HIVE.md`; Evaluator gates on quality + your criteria |
| **improve** | targeted refactors with regression checks |

```bash
hivekit "review the auth module" --depth deep --cwd /path/to/project
hivekit "build user authentication" --mode build --cwd /path/to/project
hivekit "fix the bugs from the last review" --mode improve --cwd /path/to/project
```

Every agent inherits a shared set of [operating principles](src/prompts/principles.md) (smallest correct change, reuse over add, earn complexity) — and the Evaluator scores **Restraint** as a gate, so unjustified complexity fails a round.

## When to use · when to skip

hivekit has real overhead: minutes per run, dollars of tokens, and a spec to write — plus you should
verify the result, because the loop can pass its own evaluation and still be wrong. So the rule is:
**reach for it when the cost of getting it wrong exceeds that overhead. Otherwise just do the work.**

A quick test — if you answer "no" to all three, do it by hand:
1. Is the blast radius bigger than I can hold in my head? (multi-file, unfamiliar codebase, regression-risky)
2. Is getting it wrong expensive? (security, data integrity, money, public-facing)
3. Can I write a *checkable* done-condition I'd want enforced? (if not, hivekit is the wrong tool)

**Reach for it when**
- ✅ Multi-file features, or work in a codebase you don't know well (the Planner explores for you)
- ✅ Security / data-integrity / regression-risky changes where a missed edge case is costly
- ✅ You want an adversarial second opinion (**review** mode) or regression-gated edits (**improve** mode)
- ✅ "Done" is genuinely checkable and you want it pinned + version-controlled

**Skip it when**
- ➖ A single-file or few-line change you could type faster than the spec
- ➖ Anything you can hold entirely in your head; a typo / config tweak / copy edit
- ➖ Exploratory work where you're still figuring out *what* you want (no pinnable done-condition)

> **Modes have different thresholds.** `review` is the cheapest to justify — it only reads and
> reports, so pointing it at code you're unsure about is low-risk, high-value. `build` and `improve`
> change code you then have to verify, so they need a stronger reason. When in doubt: review is the
> safe reach; build/improve need a real one.

## Install

```bash
npm ci
npm run build
```

Requires **Node.js 18+** and Claude Code authenticated — a **Claude Max subscription works (no API key needed)**, or set `ANTHROPIC_API_KEY` for API billing.

<details>
<summary><b>macOS auth note (Claude Max via subprocess)</b></summary>

hivekit spawns `claude` as a subprocess via the Agent SDK; that subprocess can't reach the macOS Keychain where the OAuth token lives, so it 401s unless the token is in the environment. Export it once per shell:

```bash
cat > ~/.zshenv <<'EOF'
export CLAUDE_CODE_OAUTH_TOKEN=$(security find-generic-password -s "Claude Code-credentials" -w 2>/dev/null | python3 -c "import sys,json; print(json.loads(sys.stdin.read())['claudeAiOauth']['accessToken'], end='')" 2>/dev/null)
EOF
source ~/.zshenv
```

`~/.zshenv` is sourced by every zsh invocation, so the token propagates to the subprocess and refreshes each shell start.
</details>

## Use from Codex

1. **Install the CLI** (not the npm package named `hivekit`, which is an unrelated project):

   ```sh
   git clone https://github.com/jrobnc/hivekit && cd hivekit
   npm ci && npm run build
   npm link        # optional: puts `hivekit` on PATH; otherwise run ./bin/hivekit
   ```

2. **Add the marketplace.** From the clone root run `codex plugin marketplace add .` (or pass the absolute path to the clone), then `codex plugin marketplace list` to confirm `hivekit` is listed.
3. **Install the plugin.** Run `codex plugin add hivekit@hivekit` (then `codex plugin list` shows it installed and enabled), or install HiveKit from the Plugins Directory in the ChatGPT desktop app and restart the app.
4. **Set your key.** Codex has no Claude Code OAuth, so use an API key, and set the second variable because the launcher strips `ANTHROPIC_API_KEY` unless it is set:

   ```sh
   export ANTHROPIC_API_KEY="sk-ant-..."
   export HARNESS_ALLOW_API_KEY=1
   ```

5. **Run it.** Ask Codex "Review this repo with HiveKit", or run directly: `hivekit "review this repo" --mode review --cwd .`

## Cost and privacy

- HiveKit runs locally. There is no hosted server.
- It uses your own Anthropic key, and Anthropic bills you directly.
- Nothing is sent to the HiveKit authors. There is no telemetry or analytics.
- A cost ledger is written to `~/.cache/hivekit/ledger.jsonl` (override with `HIVEKIT_LEDGER`).
- `HIVEKIT_MAX_USD_PER_AGENT` caps spend per agent.
- `HIVEKIT_ADVISOR=0` disables advisor calls; a pass then says that the final check did not run.
- `HIVEKIT_JEV` is off by default. With `HIVEKIT_JEV=1` (and a key), masked evaluator text is sent to a third party (`api.typesafe.ai`).
- Full policy: [docs/privacy.md](docs/privacy.md).

See the [environment variable table](#environment-variables) for details.

## Billing — Claude Max by default

hivekit routes through your Claude Max subscription via OAuth. To stop a stray `ANTHROPIC_API_KEY` (a sourced `.env`, a parent shell, an MCP context) from silently switching you to metered API billing, the launcher strips it **before Node starts**:

```bash
exec env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN … node dist/index.js "$@"   # bin/hivekit
```

A top-of-file `delete process.env.ANTHROPIC_API_KEY` would be too late — ES modules are hoisted, so the SDK can resolve credentials before any statement in `src/index.ts` runs. **Invoke the wrapper** (`./bin/hivekit`), not `node dist/index.js`. To deliberately bill API for a run, set `HARNESS_ALLOW_API_KEY=1`. If no OAuth token resolves (`CLAUDE_CODE_OAUTH_TOKEN` unset, macOS Keychain empty or locked, and no `~/.claude/.credentials.json`), the launcher exits 3 with a stderr message instead of starting a run. On Linux and other non-macOS systems the launcher accepts `~/.claude/.credentials.json` (written by `claude /login`); otherwise export `CLAUDE_CODE_OAUTH_TOKEN`.

## Providers

The default provider is `claude`, using your Max OAuth login. Set `HIVEKIT_PROVIDER` for the whole run or override individual phases with `HIVEKIT_PROVIDER_PLAN`, `HIVEKIT_PROVIDER_BUILD`, `HIVEKIT_PROVIDER_REVIEW`, `HIVEKIT_PROVIDER_EVALUATE` and `HIVEKIT_PROVIDER_ADVISE`. An empty override uses the default. Improve agents use the build setting. Escalated builds and advisor checks keep their phase's provider.

hivekit checks the provider choices before planning and never retries on a different provider. The launcher checks for a Claude token only when a phase selects `claude`.

### `command`

Set `HIVEKIT_COMMAND` to the absolute path of an executable you trust. For example, to send just the build and evaluation phases to it, run

```bash
HIVEKIT_COMMAND=/opt/bin/my-agent HIVEKIT_PROVIDER_BUILD=command HIVEKIT_PROVIDER_EVALUATE=command hivekit --intent HIVE.md
```

For each agent call hivekit starts the executable directly, without a shell, in the project's working directory.

```text
<command> <read-only|write> <cwd> <prompt-file> <answer-file>
```

Read the full prompt from the prompt file, write the final answer to the answer file and exit with code 0. The prompt may also ask for project files or progress notes. hivekit returns the answer unchanged, ignores stdout and removes the private temporary directory after each call. A missing or blank answer, nonzero exit or signal fails the call. Errors include up to the last 300 characters of stderr.

`HIVEKIT_ROLE` gives the command the exact role, including `build-escalated` and `advise-escalated`, so it can choose a model. The child environment excludes `ANTHROPIC_*`, `CLAUDE_CODE_OAUTH_TOKEN` and `HIVEKIT_COMMAND_*`.

**hivekit does not sandbox the command.** It passes `write` when the agent has Write or Edit and `read-only` otherwise. The command must enforce that restriction itself. The commit reminder has Bash but neither of them, so its call is `read-only`: a command that enforces this cannot commit, and the run reports the files as uncommitted. Claude's tool permissions do not carry over. The provider refuses review mode and any call that must exclude project instruction files because they changed during the run.

When the command exits, hivekit stops whatever it left running in its process group.

Turn caps do not apply. Each call has a 45-minute limit by default. On timeout hivekit sends SIGTERM to the process group, then SIGKILL after 10 seconds if needed. The ledger records `command` as the provider and the role as the model. Turns, tokens and cost are unknown and recorded as zero. Setting `HIVEKIT_MAX_USD_PER_AGENT` stops the run because hivekit cannot enforce it.

### `openai-compatible`

To use a compatible chat completions endpoint, supply a JSON configuration file.

```bash
HIVEKIT_PROVIDER=openai-compatible HIVEKIT_PROVIDER_CONFIG=./provider.json hivekit
```

```json
{
  "name": "openai-compatible",
  "baseUrl": "http://localhost:11434/v1",
  "apiKeyEnv": "OPENROUTER_API_KEY",
  "models": { "frontier": "big-model", "workhorse": "small-model" },
  "timeoutMs": 300000,
  "pricesUsdPerMTok": {
    "big-model": { "input": 3, "output": 15 },
    "small-model": { "input": 0.5, "output": 1.5 }
  }
}
```

- Only `frontier` and `workhorse` exist; unknown keys are rejected. Planner, evaluator and advisor use `frontier`; generator and review agents use `workhorse`, except that escalated generator rounds and the escalated advisor use `frontier`.
- Agents get Read, Glob, Grep, Bash, Write and Edit through `POST {baseUrl}/chat/completions` tool calling. Turn caps apply as usual. Read/Write/Edit/Glob/Grep are confined to the run's cwd (symlinks are not resolved); Bash is not sandboxed. Bash runs without `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_*` or the `apiKeyEnv` variable, defaults to a 120 s timeout and is capped at 600 s. Each request times out after `timeoutMs` (default 300000).
- The API key is read from the env var named in `apiKeyEnv` (omit it for local servers), sent only as a bearer header; error messages include the status and at most 200 chars of the response body (with the key redacted), never headers or the URL query.
- `HIVEKIT_MAX_USD_PER_AGENT` with `openai-compatible` requires a `pricesUsdPerMTok` entry for every model in use (`frontier` and `workhorse`); otherwise the run stops before any phase. Prices stay optional when the cap is unset.

### Provider errors and billing

- **Max by default:** the launcher strips `ANTHROPIC_API_KEY` unless `HARNESS_ALLOW_API_KEY=1` is set.
- **No fallback:** a missing or invalid config file stops the run before any phase. A provider error fails that agent call; for the advisor it is reported as "advisor unavailable" and the run continues. If that was the final check, the run ends as `PASSED, final check not run (<reason>)` in the result line, `result.json` (`result` and `finalCheck`), the report banner, the index and the ledger; `outcome` stays `passed`. The same goes for an advisor reply without a verdict, and for a defaulted or inferred review that passes (review mode has no final check). hivekit never retries on another provider.
- Each ledger line records the `provider`.

## CLI flags

| Flag | Values | Default | Description |
|------|--------|---------|-------------|
| `--intent` | file path | auto-discovered | Drive the run from a `HIVE.md` / `intent.md` |
| `--agent` | file path | none | Run an agent definition (`HIVE.md` + front matter; see [docs/AGENT_SPEC.md](docs/AGENT_SPEC.md)). Not combinable with `--intent`, `--plan`, `--check` or a task |
| `--validate` | flag | off | With `--agent`: validate the file and exit (0 valid, 2 invalid); no run |
| `--json` | flag | off | With `--agent --validate`: print the result as one JSON object |
| `--base` | git ref | main branch | Review mode: compare with this ref to list the changed files that must be accounted for |
| `--yaml` | flag | off | Also emit a structured `intent.yaml` alongside the markdown artifacts (machine view for tooling; markdown stays the source of truth) |
| `--mode` | `review`, `build`, `improve` | inferred | Run mode |
| `--depth` | `quick`, `standard`, `deep` | `standard` | Agent thoroughness |
| `--focus` | string | none | Focus area (e.g. `ios`, `auth`) |
| `--cwd` | path | cwd | Target project directory |
| `--sprint` | integer | none | Scope a build to one sprint of the plan |
| `--plan` | file path | none | Reuse an existing plan (skip the planner) |
| `--max-turns` | integer | see Turn limits | Max turns for every phase |

### Turn limits

| Phase | Flag | Env | Default |
|-------|------|-----|---------|
| planner | `--planner-turns` | `HIVEKIT_PLANNER_TURNS` | 60 + 1 per file path in the spec, max 150 |
| generator | `--generator-turns` | `HIVEKIT_GENERATOR_TURNS` | 100 build / 60 improve |
| evaluator | `--evaluator-turns` | `HIVEKIT_EVALUATOR_TURNS` | 40 |
| review agents | `--review-turns` | `HIVEKIT_REVIEW_TURNS` | 40 |
| advisor | none | none | fixed 15 |

Precedence: `--<phase>-turns` > `--max-turns` > `HIVEKIT_<PHASE>_TURNS` > `HIVEKIT_MAX_TURNS` > default. Explicit values are used as-is (no 150 cap).

A cap-hit names the phase and the flag to raise. The limits are shown in the report header and recorded per agent as `maxTurns` in the ledger.

## Environment variables

Read by the launcher (`bin/hivekit`, and its `bin/harness` alias) and the runtime. All are optional; none has to be set for a normal run.

| Variable | Values | Default | Description |
|----------|--------|---------|-------------|
| `ANTHROPIC_API_KEY` | API key | unset | Stripped from the environment by the launcher **before Node starts**, so a stray key can't silently switch the run to metered API billing. Reaches the Agent SDK only if `HARNESS_ALLOW_API_KEY` is set. |
| `HARNESS_ALLOW_API_KEY` | any non-empty value | unset | Opts out of that strip for one run: `ANTHROPIC_API_KEY` is passed through (metered API billing) and the launcher prints a warning to stderr. |
| `HARNESS_DEBUG` | any non-empty value | unset | Per-message agent tracing — logs `[agent] msg#N type=…` to stderr for every SDK message, in every phase. |
| `HIVEKIT_ALLOW_NO_TOKEN` | any non-empty value | unset | Skips the launcher's no-OAuth-token check (tests/CI only). `--validate` never needs a token. |
| `HIVEKIT_PROVIDER` | `claude`, `openai-compatible`, `command` | `claude` | Default [provider](#providers). Unknown values fail the run. |
| `HIVEKIT_PROVIDER_PLAN` | provider name | `HIVEKIT_PROVIDER` | Planner. |
| `HIVEKIT_PROVIDER_BUILD` | provider name | `HIVEKIT_PROVIDER` | Build and improve agents, including escalations. |
| `HIVEKIT_PROVIDER_REVIEW` | provider name | `HIVEKIT_PROVIDER` | Review agents. Review mode excludes `command`. |
| `HIVEKIT_PROVIDER_EVALUATE` | provider name | `HIVEKIT_PROVIDER` | Evaluator. |
| `HIVEKIT_PROVIDER_ADVISE` | provider name | `HIVEKIT_PROVIDER` | Advisor, including escalations. |
| `HIVEKIT_PROVIDER_CONFIG` | file path | unset | JSON config, required for `openai-compatible`. |
| `HIVEKIT_COMMAND` | absolute executable path | unset | Required for the [command provider](#command). |
| `HIVEKIT_COMMAND_TIMEOUT_MINUTES` | positive number | `45` | Time limit per command call. Fractional minutes are allowed. |
| `HIVEKIT_ROLE` | agent role | set by hivekit | Passed to the command on each call. |
| `HIVEKIT_LANE` | string | `""` | Written to every ledger line as `lane`, so spend can be grouped. |
| `HIVEKIT_ADVISOR` | `0` to disable | enabled | Controls the advisor checkpoints (plan, stuck, done). Set to `0` to skip all advisor and Jev calls. |
| `HIVEKIT_*_TURNS`, `HIVEKIT_MAX_TURNS` | integer | unset | Per-phase and global turn caps; see [Turn limits](#turn-limits). |
| `HIVEKIT_CHECK_TIMEOUT` | seconds | `600` | Per-check timeout for `[auto]` commands hivekit runs itself (SIGTERM, then SIGKILL after 5 s); clamped to Node's timer maximum; an invalid value falls back to the default. |
| `HIVEKIT_CHECK_ENV_KEEP` | comma-separated names | unset | Secret-looking variables (`*TOKEN`, `*SECRET`, `*PASSWORD`, `*API_KEY`, `*PRIVATE_KEY`) to pass to `[auto]` checks. `ANTHROPIC_*` and `CLAUDE_CODE_OAUTH_TOKEN` are always removed. |
| `HIVEKIT_REVIEW_ALLOW_BASH` | `1` | unset | Gives review-mode planner, reviewers and advisor `Bash` (default: `Read/Glob/Grep` only), and also runs `[auto]` commands from an intent inside the reviewed repo. A prompt injection or hostile `HIVE.md` in the reviewed repo can then execute commands. The evaluator never gets Bash. |
| `HIVEKIT_LEDGER` | file path | `~/.cache/hivekit/ledger.jsonl` | Where the cost ledger is written. `npm test` points it at a throwaway file so tests never touch your real ledger. |
| `HIVEKIT_MAX_USD_PER_AGENT` | decimal | unset | Per-agent cost cap passed to the Agent SDK as `maxBudgetUsd`. |
| `HIVEKIT_MAX_RUNS` | positive integer | `2` | Max concurrent hivekit runs on the machine; a further run is refused with exit 75. A run beside another also needs normal memory pressure. |
| `HIVEKIT_MAX_AGENTS` | positive integer | `3` | Max parallel agents per review/improve phase; forced to `1` under macOS memory pressure. |
| `HIVEKIT_RUNS_DIR` | directory | `~/.hivekit/runs` | Where live runs are registered. |
| `HIVE_ADMIT` | `1` to bypass | unset | Skips both admission checks (active run, memory pressure). `npm test` sets it. |
| `HIVEKIT_JEV` | `1` to enable | off | Opt-in for the Jev gate. Only with `HIVEKIT_JEV=1` (and a key) is masked evaluator feedback (each failure cut to 1,900 chars, total 4,000; emails/phones replaced) sent to `api.typesafe.ai`. |
| `HIVEKIT_JEV_BUDGET` | USD | `25` | Jev stops once its spend recorded in `~/.cache/hivekit/ledger.jsonl` reaches this. |
| `JEV_API_KEY` | API key | unset | TypeSafe System One key (or `~/.config/jev/credentials`). Has no effect without `HIVEKIT_JEV=1`. |
| `JEV_MODEL` | model string | `jev-1.13.0` | Jev model override. |
| `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_EXECPATH`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_CHILD_SESSION`, `CLAUDE_EFFORT`, `ANTHROPIC_MODEL`, `AI_AGENT` | set by an enclosing Claude Code session | unset | Always stripped by the launcher — these are not hivekit settings. Inherited from a parent Claude Code session they leak into the `claude` subprocess the SDK spawns, which then crashes on startup trying to attach to a session that isn't its own. |

`CLAUDE_CODE_OAUTH_TOKEN` is deliberately left untouched — it is the Claude Max credential that subprocess authenticates with.

Every `runAgent` call is logged to `~/.cache/hivekit/ledger.jsonl` (`ts, label, model, provider, effort, usd, ms, cwd, maxTurns, error, runId, phase, turns, usage{input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens}, lane`) for cost tracking and auditability. Each round with `[auto]` commands adds one `phase: "checks"` line (`usd: 0`, `failedChecks`, `error` (true only if a check could not be spawned), and per check `{index, exitCode, timedOut, durationMs, bytesStdout, bytesStderr}`). When the evaluator said PASS over a failed check, a separate `phase: "checks"` line carries `contradiction: "evaluator_contradicted_checks"`. A pass without the advisor's final check adds one `phase: "final-check"` line (`usd: 0`, `result`, and `notRun`: one of a few fixed reasons). The ledger holds no commands and no output; those stay in the run directory.

## Memory and concurrency

Each run can spawn up to five Claude processes (~2.5 GB), so hivekit guards the machine. Memory is read before a run (admission) and before every fan-out phase (the agent budget), so a run admitted at normal pressure narrows itself if pressure rises:

- **Admission:** a run is refused with **exit 75** (`EX_TEMPFAIL`: retry later; nothing ran, no `result.json`) when `HIVEKIT_MAX_RUNS` (default `2`) runs are already live, when another run is live and macOS memory pressure is above normal (`kern.memorystatus_vm_pressure_level` ≥ 2), or when pressure is critical (= 4). At warning a run is admitted but runs one agent per phase (warning is normal on a Mac with many sessions open). `HIVE_ADMIT=1` bypasses both.
- **Fan-out:** review/improve phases run at most `HIVEKIT_MAX_AGENTS` (default `3`) agents at once, and `1` while memory pressure is ≥ 2.
- **Registry:** every live run writes `~/.hivekit/runs/<runId>.json` (override the directory with `HIVEKIT_RUNS_DIR`), removed on exit, crash, SIGINT or SIGTERM. Dead pids are pruned on read.

```json
{ "pid": 12345, "runId": "build-x-20261018-134144-259f44", "cwd": "/Users/me/app", "mode": "build", "startedAt": "2026-10-18T20:41:44.000Z", "agents": 2 }
```

`hivekit status` (or `--status`) prints one JSON line and exits 0, without needing a task or provider config. The hive-stats Claude Code mod and the memguard daemon read it:

```json
{"runs":[{"pid":12345,"runId":"build-x-20261018-134144-259f44","cwd":"/Users/me/app","mode":"build","startedAt":"2026-10-18T20:41:44.000Z","agents":2}],"pressure_level":1}
```

`pressure_level` is `1` normal, `2` warning, `4` critical, or `null` off macOS / when unreadable.

## Under the hood — the implementation path

The control loop is plain TypeScript (`src/`, compiled to `dist/`); the LLM only runs inside bounded agent phases. A run flows through these modules:

```
bin/hivekit              strips ANTHROPIC_API_KEY, then runs dist/index.js   (Claude Max OAuth stays the only credential)
  └─ src/index.ts        CLI parse → resolveIntent() → Planner→Generator→Evaluator loop (≤ maxEvalRounds)
       ├─ src/intent.ts  loadIntent(): parse HIVE.md → Objective + Success Criteria with [auto|judge|human] tiers
       │                 intentCompilePreamble() feeds the Planner; formatCriteriaForEvaluator() pins the rubric
       ├─ src/planner.ts    Opus agent reads the HIVE.md + the target repo (incl. its CLAUDE.md) → writes plan.md
       ├─ src/generator.ts  build: 1 Sonnet agent (Opus after a round that was not accepted) · review: 3–7 parallel Sonnet · improve: 1–3 parallel Sonnet (Opus after a round that was not accepted)
       ├─ src/evaluator.ts  Opus agent grades the result vs the pinned criteria → parseEvaluation() gate
       │                    pass → report.md   ·   fail → feedback string → back to the Generator
       └─ src/advisor.ts    Opus advisor (Fable when escalated) at three checkpoints (plan, stuck, done); Jev yes/no fork gate
  shared:
       ├─ src/sdk-utils.ts  runAgent() wraps the Agent SDK; loadPrinciples() injects the guardrails;
       │                    TIERS maps roles to models; runAgent() appends every call to ~/.cache/hivekit/ledger.jsonl
       ├─ src/prompts/*.md  9 phase templates ({planner,generator,evaluator}-{review,build,improve})
       └─ src/prompts/principles.md   the operating guardrails injected into every agent
```

**Key design choices, and where they live:**
- **The gate is a pure function.** `parseEvaluation()` (`src/evaluator.ts`) decides pass/fail by reading the Evaluator's scored criteria — it fails *closed* on a near-miss FAIL marker, and it's the most-tested unit in the repo (`test/evaluator.test.mjs`). The orchestrator, not the model, owns the loop.
- **The human pins the rubric, not the model.** Without a `HIVE.md` the Planner invents its own success criteria (then gets graded on them). With one, `formatCriteriaForEvaluator()` injects your criteria verbatim — `[auto]` is run by hivekit itself and gated on its exit code, `[judge]` scores, `[human]` becomes a gate the run can't self-clear.
- **Context is repo-local, by design.** Each agent reads the *target project's* own conventions (its `CLAUDE.md`, neighboring code) for context. hivekit deliberately carries **no** personal/global memory layer — it operates on the repo in front of it, nothing else.
- **Lenient parser, no schema.** `src/intent.ts` extracts only what must be structured (the criteria + tiers); everything else in the `HIVE.md` the Planner just reads. No YAML, no validator (see [docs/HIVE_SPEC.md](docs/HIVE_SPEC.md) §2).

## Artifacts

Each run writes a namespaced directory in the target project, kept out of its commits through the repository's
local `.git/info/exclude` (HiveKit adds `.hivekit/` there; tracked files are never touched):

```
.hivekit/runs/{run-id}/
├── plan.md       # Planner spec (compiled from HIVE.md, if given)
├── progress.md   # Generator progress
├── report.md     # Evaluator report, under hivekit's authoritative verdict banner
├── result.json   # Machine-readable run result — the thing to script against
├── coverage.json # review mode: every changed file and how it ended
├── changes.diff  # review mode: the change under review
└── findings/     # review mode only
```

## The verdict contract

hivekit's verdict comes from the evaluator state machine and nothing else.
Success is never inferred from generators finishing, from files appearing on
disk, or from prose an agent wrote into a report.

**Exit codes**

| Code | Outcome                | Meaning                                              |
|------|------------------------|------------------------------------------------------|
| 0    | `passed`               | Evaluator accepted the work                           |
| 0    | `review_completed`     | Review delivered (its scores grade the *subject*)     |
| 1    | `crashed`              | hivekit or an agent errored; run aborted              |
| 2    | `failed`               | Evaluator judged the work and rejected it             |
| 3    | `max_rounds_exhausted` | Rounds ran out with no evaluator PASS                 |
| 4    | `errored`              | Evaluator produced no usable verdict (nothing verified), a review dimension FAILED-TO-REVIEW, or a changed file nobody accounted for |
| 75   | (none)                 | Admission refused (another run active or memory pressure); nothing ran, no `result.json` |

The launcher's no-token exit 3 happens before Node starts: it prints a stderr message and writes no `result.json`, which is how it differs from `max_rounds_exhausted`.

**`result.json`**

```json
{
  "outcome": "max_rounds_exhausted",
  "result": "FAILED",
  "ok": false,
  "exitCode": 3,
  "evaluator": {
    "status": "failed",
    "reason": "below_threshold",
    "roundsRun": 3,
    "maxRounds": 3
  }
}
```

`outcome` is the discriminator to switch on; `ok` is the one-bit answer. They can
never disagree with `exitCode` — `buildRunResult` throws if they do.

**report.md** always opens with a `HIVEKIT RESULT:` banner stating the
authoritative verdict. On a non-passing run, any `Result: PASS` the evaluator
agent wrote into its own prose is annotated as an overridden claim: the agent's
reasoning is preserved for audit, but it cannot be mistaken for the verdict.

> Note: `review_completed` exits 0 even when the review scores the reviewed code
> badly — in review mode the scorecard grades the *subject under review*, not
> hivekit's own work, so a damning review is a successful run.
>
> **This path requires an explicit `--mode review`.** `mode` otherwise defaults to
> `review` and is inferred from task keywords (`check`, `audit`, `evaluate`...),
> with the review pattern tested first — so without that gate,
> `hivekit "implement payments and check the tests"` would take the exit-0 path
> over an evaluator FAIL. A defaulted or inferred review takes the strict path.

**What a pass requires**

Three independent signals must all agree. Any one missing is a non-pass:

1. `EVALUATION: PASS` as the **first non-blank line** of the evaluator's
   response;
2. a complete scorecard — every criterion the mode defines (`CRITERIA_POLICY` in
   `src/evaluator.ts`), no duplicates disagreeing with one another, all values
   in 0–100;
3. every score at or above the threshold.

Requiring (1) is the load-bearing part, and *how* it is required matters as much
as that it is. A pass used to be **inferred** from the absence of a
`EVALUATION: FAIL` marker, so any table of high numbers read as an acceptance —
including one the evaluator merely **quoted**. The evaluator has `Read`/`Grep`
over the target repo, where `.hivekit/runs/*/report.md` holds filled passing
scorecards from earlier runs, so *"I could not verify this; the previous run
scored: …"* was a pass.

Adding the marker check was not enough on its own, and neither was making it
fence-aware. The prompt **contains** the string `EVALUATION: PASS` — it has to,
in order to ask for it — so a bare substring test is a credential the prompt
gives away for free: an evaluator writing *"I cannot honestly produce the
required `EVALUATION: PASS` line"* matched it. A column-0-and-not-in-a-fence rule
then fell to a quoted block whose own content held a nested ``` marker, which
inverted the fence-state toggle; the same toggle also silently blanked a
*legitimate* assertion whenever an unbalanced fence appeared earlier in the
response.

So the rule is positional and involves no markdown parsing at all: **the verdict
must be the response's first line.** A response that is explaining, hedging or
declining cannot open with the verdict, and one that does open with it is
asserting it under any reading. Position is the one property a quotation cannot
forge — there is no fence state to invert and none to unbalance.

Scores may appear anywhere, fenced or not. It is the *verdict line* that must be
the evaluator's own.

Note the deliberate asymmetry: the `EVALUATION: FAIL` check stays unanchored and
matches anywhere. **Be liberal about what counts as a rejection, strict about
what counts as an acceptance** — both biases point the same way. FAIL always
wins over PASS.

**What cannot buy a pass**

- Prose. `Result: PASS` with no scorecard fails closed.
- A partial or padded scorecard. `missing_criteria` if a required criterion is
  absent; five copies of one criterion, or five fabricated ones, do not satisfy
  a five-criterion mode.
- Contradiction. Two rows scoring the same criterion differently is
  `conflicting_scores`, not a coin flip.
- Impossible scores. `150/100` is `malformed_scores`.
- A forged verdict banner. Agent-written `HIVEKIT RESULT: PASSED` blocks are
  stripped from the body before hivekit's own banner is prepended.
- Never reaching the gate. The process exit code defaults to failure at startup
  and is lowered to 0 only on a verified success, so a run that dies without
  settling — a dropped SDK callback, a broken pipe — cannot report success.

Fenced code blocks are *not* treated specially when parsing scores. An earlier
attempt to ignore them cut both ways: it let a fenced low scorecard be erased by
an unfenced summary table, and made a legitimately fenced passing response
impossible. The explicit-assertion rule solves the quoting problem without it.

## Development

```bash
npm run dev    # run via tsx (no build step)
npm run build  # compile TypeScript
npm test       # build + run the test suite (node --test) — offline, no network
```

`npm test` is deliberately **offline and deterministic**: no registry access, no
`npm install`. The launcher regression test builds the real
`node_modules/.bin/hivekit -> ../hivekit/bin/hivekit` symlink shape on disk and
runs the launchers for real, without installing anything.

The end-to-end packaged check — `npm pack` plus a clean `npm install` of the
tarball into a throwaway consumer — **needs network** (the install resolves the
runtime dependency), so it lives in `test/network/` and runs separately:

```bash
npm run test:packaged   # requires network access
```

## License

[Apache-2.0](LICENSE) · by [Jody Roberts](https://github.com/jrobnc).
