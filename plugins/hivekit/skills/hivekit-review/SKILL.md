---
name: hivekit-review
description: Run an automated multi-dimension code review using HiveKit.
---

# hivekit-review

Run a HiveKit code review on the current repository. HiveKit's Evaluator agent inspects the codebase across multiple dimensions (correctness, structure, test coverage, etc.) and writes a report.

## When to use

Use this skill when the user asks to review code, audit quality, check for bugs, or get a second opinion on a codebase.

## Command

```sh
hivekit "<review task>" --mode review --cwd .
```

### Available flags

| Flag | Description |
|---|---|
| `--mode review` | Sets review mode. Must be passed explicitly — omitting it and relying on keyword inference changes exit-code semantics (codes 2 and 3 become reachable). |
| `--depth <quick\|standard\|deep>` | Controls thoroughness. `quick` for a fast pass, `deep` for exhaustive analysis. Default: `standard`. |
| `--focus <area>` | Narrow the review to a subsystem (e.g., `--focus auth`, `--focus ios`). |
| `--cwd <path>` | Working directory. Defaults to the current directory. |
| `--name <name>` | Human-readable name for this run. |
| `--max-turns <N>` | Maximum agent turns. Default: 40 for review. |

### Examples

```sh
# Standard review of the whole repo
hivekit "review the codebase" --mode review

# Deep review focused on authentication
hivekit "review authentication" --mode review --depth deep --focus auth

# Quick review of a specific directory
hivekit "review the API layer" --mode review --depth quick --cwd ./src/api
```

## Artifacts

Each run creates a directory at `.hivekit/runs/<run-id>/` containing:

- **`report.md`** — The full review report with findings, severity ratings, and recommendations.
- **`result.json`** — Structured result with `outcome` field and metadata.
- **`plan.md`** — The review plan (can be fed into `hivekit-improve` to fix findings).

## Exit codes (with explicit `--mode review`)

| Code | Meaning | What to do |
|---|---|---|
| 0 | Review completed (not that there are zero findings). | Read the report; pass `plan.md` to `hivekit-improve` to fix findings. |
| 1 | The harness itself crashed (unhandled exception). | Read stderr for the stack trace. |
| 3 | Launcher: no Max OAuth token resolved (no `result.json` written). | Run `claude /login` or set `CLAUDE_CODE_OAUTH_TOKEN`. |
| 4 | An error occurred during the run, or a review dimension FAILED-TO-REVIEW (see `failedToReview` in `result.json`). | Check credentials, flags, and network. Read stderr; re-run — a FAILED-TO-REVIEW dimension means the review is incomplete. |

> **Note:** A review always stops after one evaluation round, so rounds-exhausted exit code 3 never occurs in review (only the launcher's no-token 3 can). Exit code 2 (failed verification) is reachable only when the mode is *inferred* from keywords rather than set with `--mode review`. Always pass `--mode review` explicitly to get the contract above.

## Reading the result

- Check `result.json` for the `outcome` field.
- The `plan.md` from this run can be passed to a subsequent improve run: `hivekit --mode improve --plan .hivekit/runs/<run-id>/plan.md`.

## Prerequisites

- Requires macOS or Linux (the launcher is a bash script).
- Phases using `claude` require an OAuth login or both `ANTHROPIC_API_KEY` and `HARNESS_ALLOW_API_KEY=1` for metered billing.
- Use `HIVEKIT_PROVIDER=openai-compatible` with `HIVEKIT_PROVIDER_CONFIG`. Review mode cannot use `command`. See README → Providers for per-phase settings.
- The `hivekit` CLI must be installed from GitHub:

  ```sh
  git clone https://github.com/jrobnc/hivekit && cd hivekit
  npm ci && npm run build
  npm link        # optional: puts `hivekit` on PATH; otherwise run ./bin/hivekit
  ```

  Do not install the npm package named "hivekit": that name belongs to an unrelated third-party project.

## Safety rules

- **Never push** commits to a remote on behalf of the user.
- **Never deploy** code or run deployment scripts.
- **Review before merge** — present findings to the user and let them decide what to act on.
