#!/usr/bin/env node

// Billing guard lives in bin/harness (a shell wrapper that strips
// ANTHROPIC_API_KEY before Node starts). Doing it here is too late —
// ESM imports are hoisted and their top-level code runs before any
// statement in this file, so the SDK can already have read the env var.

import { excludeFromGit, runsRoot } from "./paths.js";
import { mkdir, readFile, appendFile, writeFile, copyFile } from "fs/promises";
import { join, resolve } from "path";
import { fileURLToPath } from "url";
import { randomBytes } from "crypto";
import { runPlanner } from "./planner.js";
import { runGenerator } from "./generator.js";
import { runEvaluator } from "./evaluator.js";
import { advise, jevYesNo } from "./advisor.js";
import { TIERS, appendLedger, setLedgerAgent } from "./sdk-utils.js";
import { runChecks, checkTimeoutMs, reviewBashWarning, reviewChecksBlocked } from "./trust.js";
import { loadIntent, intentCompilePreamble, toIntentYaml } from "./intent.js";
import { loadAgent, type AgentParse } from "./agent.js";
import {
  ADVISOR_OFF,
  applyCheckGate,
  isFailedCheck,
  buildRunResult,
  composeReport,
  decideOutcome,
  exitCodeFor,
  indexStatusFor,
  isSuccessOutcome,
} from "./outcome.js";
import { checkProviders, modelFor } from "./providers/index.js";
import { instructionChanges, instructionNotice, snapshotInstructions } from "./instructions.js";
import { remindToCommit, uncommitted } from "./commits.js";
import { startCoverage, uncoveredFiles, COVERAGE_FILE } from "./coverage.js";
import { resolveTurnLimits, describeTurnLimits } from "./turns.js";
import { registerRun, unregisterRun, liveRuns, otherLiveRuns, readPressureLevel, checkAdmission, ADMISSION_EXIT_CODE } from "./registry.js";
import type {
  HarnessConfig,
  Mode,
  Depth,
  TurnPhase,
  RunContext,
  IntentDoc,
  AgentDef,
  EvaluationResult,
  RunOutcome,
  RunResult,
  Coverage,
  CheckResult,
} from "./types.js";

// ── Fail-closed process defaults ────────────────────────────────────

// Node's default exit code is 0. Everything below — the orchestrator, the
// evaluator gate, result.json — only ever runs if the process gets that far,
// so the DEFAULT must be failure and success must be earned. Without this, any
// path that ends the process without settling main() (a dropped SDK callback
// draining the event loop, a dependency calling process.exit(), an exit hook)
// reports success having verified nothing.
process.exitCode = 1;

// A run piped to `head` or a closed pager otherwise dies on an unhandled EPIPE
// mid-write, before result.json or report.md are written. Swallow the write
// error and let the run finish producing its artifacts.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code !== "EPIPE") throw err;
  });
}

// ── Argument parsing ────────────────────────────────────────────────

function parseArgs(argv: string[]): HarnessConfig {
  const args = argv.slice(2);
  let mode: Mode = "review";
  let depth: Depth = "standard";
  let focus: string | undefined;
  let name: string | undefined;
  let cwd = process.cwd();
  let sprint: number | undefined;
  let planFile: string | undefined;
  let intentFile: string | undefined;
  let agentFile: string | undefined;
  let validateOnly = false;
  let json = false;
  let emitYaml = false;
  const checks: string[] = [];
  let base: string | undefined;
  let maxTurns: number | undefined;
  const turns: Partial<Record<TurnPhase, number>> = {};
  let explicitMode = false;
  const taskParts: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const nextArg = (flag: string): string => {
      if (i + 1 >= args.length) {
        console.error(`Error: ${flag} requires a value`);
        process.exit(1);
      }
      return args[++i];
    };
    const turnsArg = (flag: string): number => {
      const n = parseInt(nextArg(flag), 10);
      if (isNaN(n) || n < 1) {
        console.error(`Error: ${flag} requires a numeric value`);
        process.exit(1);
      }
      return n;
    };

    switch (args[i]) {
      case "--mode": {
        const val = nextArg("--mode");
        if (!["review", "build", "improve"].includes(val)) {
          console.error(`Error: --mode must be review, build, or improve (got "${val}")`);
          process.exit(1);
        }
        mode = val as Mode;
        explicitMode = true; // set here, not via args.includes("--mode"),
        // which is also true for a value like `--focus --mode`.
        break;
      }
      case "--depth": {
        const val = nextArg("--depth");
        if (!["quick", "standard", "deep"].includes(val)) {
          console.error(`Error: --depth must be quick, standard, or deep (got "${val}")`);
          process.exit(1);
        }
        depth = val as Depth;
        break;
      }
      case "--focus":
        focus = nextArg("--focus");
        break;
      case "--name":
        name = nextArg("--name");
        break;
      case "--cwd":
        cwd = resolve(nextArg("--cwd"));
        break;
      case "--sprint": {
        sprint = parseInt(nextArg("--sprint"), 10);
        if (isNaN(sprint)) {
          console.error("Error: --sprint requires a numeric value");
          process.exit(1);
        }
        break;
      }
      case "--plan":
        planFile = resolve(nextArg("--plan"));
        break;
      case "--intent":
        intentFile = resolve(nextArg("--intent"));
        break;
      case "--agent":
        agentFile = resolve(nextArg("--agent"));
        break;
      case "--validate":
        validateOnly = true;
        break;
      case "--json":
        json = true;
        break;
      case "--check":
        checks.push(nextArg("--check"));
        break;
      case "--base":
        base = nextArg("--base");
        break;
      case "--yaml":
        emitYaml = true;
        break;
      case "--max-turns":
        maxTurns = turnsArg("--max-turns");
        break;
      case "--planner-turns":
        turns.planner = turnsArg("--planner-turns");
        break;
      case "--generator-turns":
        turns.generator = turnsArg("--generator-turns");
        break;
      case "--evaluator-turns":
        turns.evaluator = turnsArg("--evaluator-turns");
        break;
      case "--review-turns":
        turns.review = turnsArg("--review-turns");
        break;
      case "--help":
      case "-h":
        printUsage();
        process.exit(0);
      default:
        if (args[i].startsWith("--")) {
          console.error(`Error: unknown flag ${args[i]}`);
          process.exit(1);
        }
        taskParts.push(args[i]);
    }
  }

  const task = taskParts.join(" ");
  // No hard "task required" check here: a run may be driven by --intent or an
  // auto-discovered HIVE.md instead of a task string. resolveIntent() does the
  // final check once the filesystem has been consulted.

  if (agentFile && (intentFile || planFile || checks.length || task)) {
    console.error("Error: --agent cannot be combined with --intent, --plan, --check or a task");
    process.exit(2);
  }
  if ((validateOnly || json) && !agentFile) {
    console.error("Error: --validate and --json require --agent");
    process.exit(2);
  }

  // Infer mode from task if not explicitly set
  if (!explicitMode) {
    if (/\b(review|audit|evaluate|assess|check)\b/i.test(task)) {
      mode = "review";
    } else if (/\b(build|create|add|implement)\b/i.test(task)) {
      mode = "build";
    } else if (/\b(improve|refactor|fix|optimize|upgrade)\b/i.test(task)) {
      mode = "improve";
    }
  }

  if (base !== undefined && mode !== "review") {
    console.error("Error: --base only works in review mode");
    process.exit(1);
  }

  return {
    task,
    mode,
    depth,
    focus,
    name,
    cwd,
    maxEvalRounds: 3,
    evalThreshold: 60,
    sprint,
    planFile,
    intentFile,
    agentFile,
    validateOnly,
    json,
    checks,
    base,
    emitYaml,
    maxTurns,
    turns,
    explicitMode,
  };
}

/**
 * Resolve the intent source for a run: explicit --intent, else an auto-discovered
 * HIVE.md / intent.md in the cwd when no task was given. Mutates config (task,
 * intentFile, mode, name) and returns the parsed IntentDoc, or undefined for a
 * plain task run. Exits if there is neither a task nor an intent file.
 */
async function resolveIntent(config: HarnessConfig, agent?: AgentDef): Promise<IntentDoc | undefined> {
  let intentPath = config.intentFile;

  if (!intentPath && !config.task) {
    for (const name of ["HIVE.md", "intent.md"]) {
      const candidate = join(config.cwd, name);
      try {
        await readFile(candidate, "utf-8");
        intentPath = candidate;
        break;
      } catch {
        // not present — keep looking
      }
    }
  }

  if (!intentPath) {
    if (!config.task) {
      console.error(
        "Error: provide a task, --intent <file>, or a HIVE.md / intent.md in --cwd"
      );
      printUsage();
      process.exit(1);
    }
    return undefined;
  }

  let intent: IntentDoc;
  if (agent) intent = agent.intent; // body only; front matter never reaches the planner
  else {
    try {
      intent = await loadIntent(intentPath);
    } catch {
      console.error(`Error: could not read intent file ${intentPath}`);
      process.exit(1);
    }
  }

  config.intentFile = intentPath;
  config.task = intentCompilePreamble(intent);
  if (!config.explicitMode) config.mode = "build"; // compiling an intent is a build by default
  config.name ??= agent?.name ?? "hive"; // keep run ids readable (task is now a long preamble)
  console.log(
    `[intent] Driving run from ${intentPath} — ${intent.successCriteria.length} success criteria`
  );
  return intent;
}

function printUsage() {
  console.log(`
Usage: hivekit <task> [options]

Options:
  --mode <review|build|improve>   Run mode (default: inferred from task)
  --depth <quick|standard|deep>   Agent thoroughness (default: standard)
  --focus <area>                   Focus area (e.g., ios, auth, api)
  --name <name>                    Human-readable run name
  --cwd <path>                     Working directory (default: current)
  --sprint <N>                     Scope build to sprint N from the plan
  --plan <path>                    Reuse an existing plan file (skip planner)
  --intent <path>                  Drive the run from a HIVE.md / intent.md (intent-as-source)
  [auto] checks                    "- [auto] text: \`cmd\`" or a \`\`\`check block under the bullet; hivekit runs it, not the agent
  --agent <path>                   Run an agent definition (HIVE.md + front matter; see docs/AGENT_SPEC.md)
  --validate                       With --agent: validate only, no run
  --json                           With --agent --validate: print the result as one JSON object
  --check <cmd>                    Add an [auto] check to a task-string run (repeatable; not with --intent)
  --base <ref>                     Review mode: compare with this ref to list the changed files (default: main branch)
  --yaml                           Also emit a structured intent.yaml alongside the markdown (opt-in)
  --max-turns <N>                  Max turns for every phase (overridden per phase below)
  --planner-turns <N>              Planner turns (default: 60 + 1/spec path, max 150)
  --generator-turns <N>            Generator turns (default: 100 build, 60 improve)
  --evaluator-turns <N>            Evaluator turns (default: 40)
  --review-turns <N>               Review agent turns (default: 40)
  -h, --help                       Show this help

Commands:
  status, --status                 Print live runs + memory pressure as one JSON line, then exit

Environment:
  HIVEKIT_PROVIDER                 claude (default), openai-compatible or command
  HIVEKIT_PROVIDER_PLAN            Override the planner provider
  HIVEKIT_PROVIDER_BUILD           Override the build and improve provider
  HIVEKIT_PROVIDER_REVIEW          Override the review agents' provider
  HIVEKIT_PROVIDER_EVALUATE        Override the evaluator provider
  HIVEKIT_PROVIDER_ADVISE          Override the advisor provider
  HIVEKIT_PROVIDER_CONFIG          JSON config path for openai-compatible
  HIVEKIT_COMMAND                  Absolute executable path for command (unavailable in review mode)
  HIVEKIT_COMMAND_TIMEOUT_MINUTES  Time limit per command call (default: 45, no turn cap)
  HIVEKIT_MAX_RUNS                 Max concurrent hivekit runs on this machine (default: 2; a 2nd run needs normal memory pressure)
  HIVEKIT_MAX_AGENTS               Max parallel agents per phase (default: 3; 1 under memory pressure)
  HIVEKIT_RUNS_DIR                 Run registry directory (default: ~/.hivekit/runs)
  HIVEKIT_CHECK_TIMEOUT            Seconds before an [auto] check is killed (default: 600)
  HIVEKIT_CHECK_ENV_KEEP           Comma-separated names of secret-looking env vars to pass to [auto] checks
  HIVEKIT_REVIEW_ALLOW_BASH=1      Give review planner/reviewers/advisor Bash (default: read-only; prompt-injection risk)
  HIVE_ADMIT=1                     Bypass the admission checks (active run + memory pressure)

Exit codes:
  75                               Refused admission (another run active or memory pressure); retry later

Examples:
  hivekit "review the iOS app" --depth deep
  hivekit "build user authentication" --mode build
  hivekit "fix the 25 bugs from the last review" --mode improve --focus games

  # Drive a build from a HIVE.md intent file (or drop one in --cwd and omit the task):
  hivekit --intent HIVE.md --cwd ~/dev/my-app
  hivekit --cwd ~/dev/my-app   # auto-discovers HIVE.md / intent.md

  # Run a specific sprint from an existing plan:
  hivekit "build sprint 3" --mode build --sprint 3 --plan .hivekit/runs/prev-run/plan.md
`);
}

// ── Run management ──────────────────────────────────────────────────

// A `Stakes: high` line in the plan, intent or task: markdown-tolerant (list, quote, heading, bold/italic,
// ":" or "-"), whole word only, and never the `high|normal` template echo.
export const STAKES_HIGH_RE = /^[\s>*\-_#]*Stakes[*_]*\s*[:\-–]?[*_]*\s*[*_]*high\b(?!\s*\|)/im;

export function generateRunId(config: HarnessConfig): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const timestamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const raw =
    config.name ??
    config.focus ??
    config.task
      .split(/\s+/)
      .slice(0, 2)
      .join("");
  const slug = raw.toLowerCase().replace(/[^a-z0-9-]/g, "") || "run";
  // Random suffix: the timestamp is second-granular, so two runs launched in the
  // same second with the same mode and --name shared a run directory — and with
  // it report.md and result.json. That is a caller reading a verdict belonging
  // to a different run, not merely a confusing filename.
  const nonce = randomBytes(3).toString("hex");
  return `${config.mode}-${slug}-${timestamp}-${nonce}`;
}

async function initRun(config: HarnessConfig): Promise<RunContext> {
  const runId = generateRunId(config);
  const root = runsRoot(config.cwd);
  const runDir = join(root, runId);
  const indexPath = join(root, "index.md");

  await mkdir(runDir, { recursive: true });
  registerRun({ runId, cwd: config.cwd, mode: config.mode });
  // Re-check now that we are registered: two launches within the same instant both passed the
  // early check, and only one of them may continue. The run dir exists at this point.
  const again = checkAdmission(otherLiveRuns(), readPressureLevel());
  if (!again.ok) {
    unregisterRun();
    console.error(again.message);
    process.exit(ADMISSION_EXIT_CODE);
  }
  await excludeFromGit(config.cwd);

  // Ensure index file exists with header
  try {
    await readFile(indexPath, "utf-8");
  } catch {
    await mkdir(root, { recursive: true });
    await writeFile(
      indexPath,
      "| Run ID | Mode | Status | Timestamp | Summary |\n|--------|------|--------|-----------|----------|\n",
      "utf-8"
    );
  }

  return { runId, runDir, indexPath, config };
}

/**
 * Append a row to the run index. NEVER throws.
 *
 * index.md is a convenience ledger, not a verdict. Guarding only the terminal
 * call left four bare calls in the phase transitions, so a read-only index.md
 * aborted the run at Phase 1 — turning a fully verified PASS into `crashed`
 * before any work happened.
 */
async function updateIndex(
  ctx: RunContext,
  status: string,
  summary: string
) {
  const timestamp = new Date().toISOString().slice(0, 16).replace("T", " ");
  const line = `| ${ctx.runId} | ${ctx.config.mode} | ${status} | ${timestamp} | ${summary} |\n`;
  try {
    await appendFile(ctx.indexPath, line, "utf-8");
  } catch (err) {
    console.error(
      `[hivekit] WARNING: could not append to ${ctx.indexPath}: ${err instanceof Error ? err.message : err}`
    );
  }
}

// ── Main orchestrator ───────────────────────────────────────────────

/**
 * The single terminal path of a run.
 *
 * Every way a run can end — evaluator acceptance, evaluator rejection, rounds
 * exhausted, evaluator error, hivekit crash — goes through here, and the exit
 * code, result.json, report.md banner and index row are all derived from one
 * RunOutcome. Nothing downstream is permitted to infer success from anything
 * else (files produced, generators finishing, or an agent writing "PASS").
 */
async function finalizeRun(
  ctx: RunContext,
  args: {
    outcome: RunOutcome;
    evaluation?: EvaluationResult;
    roundsRun: number;
    error?: string;
    failedToReview?: { dimension: string; error: string }[];
    /** Last round's orchestrator-run [auto] check transcripts, and the round they came from. */
    checks?: CheckResult[];
    checksRound?: number;
    /** Why the advisor's final check did not run on an accepted round. */
    finalCheckNotRun?: string;
  }
): Promise<RunOutcome> {
  const { config, runDir, runId } = ctx;
  const reportPath = join(runDir, "report.md");
  const resultPath = join(runDir, "result.json");

  const orphanedPipes = (args.checks ?? []).filter((c) => c.orphanedPipes).map((c) => c.index);
  const orphaned = orphanedPipes.length ? { orphanedPipes } : {};
  const result = buildRunResult({
    runId,
    mode: config.mode,
    outcome: args.outcome,
    evaluatorStatus: args.evaluation?.status,
    evaluatorReason: args.evaluation?.reason,
    roundsRun: args.roundsRun,
    maxRounds: config.maxEvalRounds,
    threshold: config.evalThreshold,
    scores: args.evaluation?.scores,
    reportPath,
    error: args.error,
    turnLimits: resolveTurnLimits(config),
    agent: config.agentName,
    failedToReview: args.failedToReview,
    finalCheckNotRun: args.finalCheckNotRun,
    coverage: coverageSummary(ctx.coverage),
    instructionFilesChanged: ctx.instructionFilesSeen && [...ctx.instructionFilesSeen].sort(),
    autoChecks: args.checks?.length
      ? { total: args.checks.length, failed: args.checks.filter(isFailedCheck).map((c) => c.index), path: `checks-round-${args.checksRound}.json`, ...orphaned }
      : undefined,
    autoChecksNotRun: ctx.checksNotRun && ctx.intent && ctx.intent.successCriteria.some((c) => c.command)
      ? { criteria: ctx.intent.successCriteria.flatMap((c, i) => (c.command ? [i + 1] : [])), reason: ctx.checksNotRun }
      : undefined,
  });

  // Machine-readable result first: if writing the human report fails, callers
  // still get an accurate verdict rather than silence.
  try {
    await writeFile(resultPath, JSON.stringify(result, null, 2) + "\n", "utf-8");
  } catch (err) {
    console.error(
      `[hivekit] WARNING: could not write ${resultPath}: ${err instanceof Error ? err.message : err}`
    );
  }

  // Reconcile report.md against the authoritative verdict. The agent owns the
  // prose; hivekit owns the verdict banner at the top and neutralises any
  // conflicting "Result: PASS" claim in the body.
  let agentReport = "";
  try {
    agentReport = await readFile(reportPath, "utf-8");
  } catch {
    agentReport = args.evaluation?.report ?? "";
  }
  if (!agentReport.trim()) {
    agentReport = args.evaluation?.report?.trim()
      ? args.evaluation.report
      : "_No evaluator report was produced for this run._\n";
  }
  try {
    await writeFile(reportPath, composeReport(agentReport, result), "utf-8");
  } catch (err) {
    console.error(
      `[hivekit] WARNING: could not write ${reportPath}: ${err instanceof Error ? err.message : err}`
    );
  }

  const nFailed = args.failedToReview?.length ?? 0;
  const baseSummary = args.error
    ? args.error.slice(0, 80)
    : args.evaluation
      ? summarizeScores(args.evaluation)
      : `${args.outcome} (no evaluation)`;
  const summary = nFailed
    ? `${nFailed} dimension(s) FAILED-TO-REVIEW — ${baseSummary}`
    : result.finalCheck ? `final check not run (${result.finalCheck.reason}) — ${baseSummary}` : baseSummary;
  if (result.finalCheck) {
    await appendLedger({
      ts: new Date().toISOString(), label: "final-check", provider: "orchestrator", usd: 0, ms: 0,
      cwd: config.cwd, runId, phase: "final-check", result: result.result, notRun: result.finalCheck.reason,
    });
  }
  await updateIndex(ctx, indexStatusFor(args.outcome), summary);

  // Banner. A success banner is emitted ONLY for a success outcome.
  console.log("\n┌─────────────────────────────────────────────┐");
  if (isSuccessOutcome(args.outcome)) {
    const label = args.outcome === "passed" ? "HARNESS COMPLETE" : "REVIEW COMPLETE";
    console.log(`│${label.padStart(23 + Math.floor(label.length / 2)).padEnd(45)}│`);
  } else {
    console.log("│              HARNESS FAILED                 │");
  }
  console.log("└─────────────────────────────────────────────┘");
  console.log(`Result:  ${result.result}`);
  console.log(`Outcome: ${result.outcome}`);
  console.log(
    `Evaluator: ${result.evaluator.status} (${result.evaluator.reason}) — round ${args.roundsRun}/${config.maxEvalRounds}`
  );
  if (args.error) console.log(`Error:   ${args.error}`);
  const uncovered = uncoveredFiles(ctx.coverage);
  if (uncovered.length) console.log(`NOT COVERED: ${uncovered.length} changed file(s), see ${join(runDir, COVERAGE_FILE)}`);
  for (const d of args.failedToReview ?? []) console.log(`FAILED-TO-REVIEW: ${d.dimension} (${d.error})`);
  console.log(`Report:  ${reportPath}`);
  console.log(`Result JSON: ${resultPath}`);
  console.log(`Exit code: ${result.exitCode}`);
  if (args.evaluation) printScorecard(args.evaluation.scores);

  return args.outcome;
}

/** The result.json view of coverage.json. */
function coverageSummary(c: Coverage | undefined): RunResult["coverage"] {
  if (!c) return undefined;
  if (c.notApplicable) return { notApplicable: c.notApplicable };
  const count = (s: string) => c.files.filter((f) => f.status === s).length;
  return { base: c.base, changed: c.files.length, reviewed: count("reviewed"), skipped: c.files.filter((f) => f.status === "skipped").map((f) => f.file), uncovered: uncoveredFiles(c), path: COVERAGE_FILE };
}

/** --validate output: text or one JSON object, and the exit code. */
function validateOutput(parsed: AgentParse, json?: boolean): { text: string; code: number } {
  if (!parsed.ok) {
    return { text: json ? JSON.stringify({ ok: false, errors: parsed.errors }) : parsed.errors.map((e) => `agent: ${e}`).join("\n"), code: 2 };
  }
  const a = parsed.agent;
  const crits = a.intent.successCriteria;
  if (!json) return { text: `agent ${a.name}: ok (${crits.length} criteria; schedule ${a.schedule})`, code: 0 };
  const agent = {
    name: a.name, description: a.description ?? null, schedule: a.schedule, project: a.project ?? null,
    principal: a.principal ?? null, output: a.output, budgetUsd: a.budgetUsd ?? null,
  };
  const criteria = crits.map((c) => ({ tier: c.tier, text: c.text, hasCommand: !!c.command }));
  return { text: JSON.stringify({ ok: true, agent, criteria, body: a.body }), code: 0 };
}

async function main(): Promise<RunOutcome> {
  // Machine-readable status for hive-stats / memguard: no config, provider, or run dir involved.
  if (process.argv[2] === "status" || process.argv.slice(2).includes("--status")) {
    const json = JSON.stringify({ runs: liveRuns(), pressure_level: readPressureLevel() ?? null });
    process.stdout.write(json + "\n", () => process.exit(0)); // exit after flush; pipes are async on macOS
    return new Promise<never>(() => {});
  }
  const config = parseArgs(process.argv);
  // bin/hivekit skips its no-token gate when it sees `--validate`, and marks the call. If that text was really another
  // flag's value, this is a run, and it must not start past a gate that was only lifted for validation.
  if (process.env.HIVEKIT_TOKEN_GATE_SKIPPED === "validate" && !config.validateOnly) {
    console.error("Error: --validate was given as another flag's value; the sign-in check was skipped for validation only, so no run is started.");
    process.exit(3);
  }
  let agent: AgentDef | undefined;
  if (config.agentFile) {
    const parsed = await loadAgent(config.agentFile);
    if (config.validateOnly) {
      const out = validateOutput(parsed, config.json);
      const write = out.code === 0 || config.json ? process.stdout : process.stderr;
      write.write(out.text + "\n", () => process.exit(out.code)); // exit after flush; pipes are async on macOS
      return new Promise<never>(() => {});
    }
    if (!parsed.ok) {
      for (const e of parsed.errors) console.error(`agent: ${e}`);
      process.exit(2);
    }
    agent = parsed.agent;
    config.agentName = agent.name;
    config.intentFile = config.agentFile; // reviewChecksBlocked / --yaml treat it like --intent
    setLedgerAgent(agent.name);
  }
  const intent = await resolveIntent(config, agent);
  if (intent && config.checks.length) {
    console.error("Error: --check adds checks to a task-string run; put the command on the intent's [auto] bullet");
    process.exit(1);
  }

  // Fail before any phase on a bad provider config; there is no fallback to another provider.
  try { checkProviders(config); } catch (err) { console.error(`Error: ${err instanceof Error ? err.message : err}`); process.exit(1); }

  // Refuse before the banner/initRun so a refused run leaves no run dir, registry entry, or agent.
  const admission = checkAdmission(liveRuns(), readPressureLevel());
  if (!admission.ok) { console.error(admission.message); process.exit(ADMISSION_EXIT_CODE); }
  if (admission.bypassed) console.log("[hivekit] HIVE_ADMIT=1 — admission checks bypassed");

  console.log(`
┌─────────────────────────────────────────────┐
│           HARNESS ORCHESTRATOR              │
├─────────────────────────────────────────────┤
│ Mode:   ${config.mode.padEnd(36)}│
│ Depth:  ${config.depth.padEnd(36)}│
│ Focus:  ${(config.focus ?? "all").padEnd(36)}│
│ Sprint: ${(config.sprint?.toString() ?? "all").padEnd(36)}│
│ Plan:   ${(config.planFile ? "reusing" : "generate").padEnd(36)}│
│ CWD:    ${(config.cwd.length > 35 ? ("…" + config.cwd.slice(-34)).padEnd(36) : config.cwd.padEnd(36))}│
└─────────────────────────────────────────────┘
`);

  const bashWarning = reviewBashWarning(config.mode);
  if (bashWarning) console.warn(bashWarning);

  const ctx = await initRun(config);
  ctx.intent = intent ?? (config.checks.length
    ? { raw: config.task, objective: config.task, successCriteria: config.checks.map((c) => ({ tier: "auto" as const, text: c, command: c })) }
    : undefined);
  ctx.checksNotRun = reviewChecksBlocked(config.mode, config.intentFile, config.cwd);
  const hasCommand = ctx.intent?.successCriteria.some((c) => c.command);
  if (ctx.checksNotRun && hasCommand) {
    console.warn(`[hivekit] WARN: review mode: ${config.intentFile} is inside the reviewed tree; its [auto] commands are not run (HIVEKIT_REVIEW_ALLOW_BASH=1 runs them).`);
  } else if (!hasCommand) {
    console.warn("[hivekit] WARN: no [auto] commands: nothing is executed at verification; the evaluator grades from code and progress.md only");
  }
  console.log(`Run ID: ${ctx.runId}`);
  console.log(`Turn limits: ${describeTurnLimits(resolveTurnLimits(config), config.mode)}`);
  console.log(`Artifacts: ${ctx.runDir}/\n`);

  // Opt-in structured view: emit the compiled intent as YAML for downstream tooling.
  // Markdown stays the source of truth; this is an additional machine-readable artifact.
  if (config.emitYaml) {
    if (intent) {
      const yamlPath = join(ctx.runDir, "intent.yaml");
      await writeFile(yamlPath, toIntentYaml(intent), "utf-8");
      console.log(`[intent] structured YAML written: ${yamlPath}\n`);
    } else {
      console.log("[intent] --yaml ignored: no HIVE.md / intent.md drives this run\n");
    }
  }

  let round = 0;
  let lastEvaluation: EvaluationResult | undefined;
  let lastChecks: CheckResult[] = [];
  let checksRound = 0;
  // Did ANY round yield a real verdict? Separates "judged and rejected three
  // times" (max_rounds_exhausted) from "never managed to verify anything"
  // (errored) — two states a caller must be able to tell apart.
  let anyJudged = false;
  // Review dimensions whose findings could not be read: never a clean "0 findings".
  let failedToReview: { dimension: string; error: string }[] = [];

  try {
    if (config.mode === "review") {
      ctx.coverage = await startCoverage(config.cwd, ctx.runDir, config.base);
      console.log(ctx.coverage.notApplicable
        ? `[coverage] no list of changed files: ${ctx.coverage.notApplicable}`
        : `[coverage] ${ctx.coverage.files.length} changed file(s) since ${ctx.coverage.base}; each must end as reviewed or skipped with a reason`);
    }

    // Recorded before any agent runs. Review mode needs none of this: its agents cannot write and never load these files.
    const instructions = config.mode === "review" ? undefined : snapshotInstructions(config.cwd);
    // The owner's own unfinished files: never the builder's to commit.
    const uncommittedBefore = config.mode === "review" ? undefined : await uncommitted(config.cwd);
    const checkInstructions = async (): Promise<string> => {
      if (!instructions) return "";
      ctx.instructionChanges = await instructionChanges(instructions, config.cwd, ctx.runDir);
      for (const c of ctx.instructionChanges) (ctx.instructionFilesSeen ??= new Set()).add(c.file);
      if (ctx.instructionChanges.length) console.log(`[instructions] ${ctx.instructionChanges.length} project instruction file(s) changed during the run; the checking agents get the versions from its start`);
      return instructionNotice(ctx.instructionChanges, ctx.runDir);
    };

    // ── Phase 1: Planning ────────────────────────────────────────
    let plan: { planPath: string; planContent: string };

    if (config.planFile) {
      // Reuse existing plan
      console.log("═══ Phase 1: Planner (reusing existing plan) ═══");
      const existingPlan = await readFile(config.planFile, "utf-8");
      const planPath = join(ctx.runDir, "plan.md");
      await copyFile(config.planFile, planPath);
      plan = { planPath, planContent: existingPlan };
      console.log(`Reused plan from ${config.planFile} (${plan.planContent.length} chars)\n`);
      await updateIndex(ctx, "planning", "Reused existing plan");
    } else {
      console.log("═══ Phase 1: Planner ═══");
      await updateIndex(ctx, "planning", "Planning...");
      plan = await runPlanner(ctx);
      console.log(`Plan: ${plan.planContent.length} chars\n`);
    }

    // ── Phase 2 & 3: Generate → Evaluate loop ───────────────────
    let evaluatorFeedback: string | undefined;

    // ── Advisor gate ────────────────────────────────────────────
    const advised = config.mode !== "review" && process.env.HIVEKIT_ADVISOR !== "0";
    // --depth quick keeps only the done check (the one that catches a false PASS): on small jobs the
    // plan and stuck checks cost more than the build itself.
    const adviseEarly = advised && config.depth !== "quick";
    // Stakes: the owner's line (intent file or task text) or the plan's; high means a wrong pass is expensive.
    const stakesText = `${plan.planContent}\n${ctx.intent?.raw ?? config.task}`;
    const highStakes = STAKES_HIGH_RE.test(stakesText);
    if (advised && !/^[\s>*\-_#]*Stakes\b/im.test(stakesText)) console.log("[tier] no Stakes declared; done check stays on the base tier");
    let finalCheckNotRun: string | undefined;
    const runContext = `Task: ${config.task}\nPlan: ${plan.planPath}\nRun dir: ${ctx.runDir}`;

    // ── Checkpoint 1: plan ──────────────────────────────────────
    if (adviseEarly) {
      console.log("\n═══ Advisor: plan check ═══");
      const a = await advise("plan", config.cwd, runContext, ctx.runId, false, config.mode, await checkInstructions());
      await writeFile(join(ctx.runDir, "advisor-plan.md"), a.note + "\n", "utf-8");
      console.log(a.notRun ? `[advisor] plan check NOT RUN (${a.notRun}), proceeds` : a.ok ? "[advisor] plan checked, proceeds" : `[advisor] OBJECTION\n${a.note}`);
      if (!a.ok) evaluatorFeedback = `Advisor objection to the plan. Address it while building:\n${a.note}`;
    }

    while (round < config.maxEvalRounds) {
      round++;

      // ── Phase 2: Generate ──────────────────────────────────────
      console.log(`\n═══ Phase 2: Generator (round ${round}) ═══`);
      await updateIndex(ctx, `generating-r${round}`, `Generator round ${round}`);
      // A round that was not accepted (evaluator failed it, or it passed and the advisor objected) is the evidence to
      // escalate; an evaluator error is noise, not evidence, so the next build stays on the base tier.
      const escalateBuild = round > 1 && lastEvaluation?.status !== "errored";
      if (escalateBuild) console.log(`[tier] generator escalates to ${modelFor(TIERS.buildEscalated.role)}: round ${round - 1} was not accepted`);
      const gen = await runGenerator(ctx, evaluatorFeedback, escalateBuild ? TIERS.buildEscalated : TIERS.build);
      ctx.coverage = gen.coverage;
      failedToReview = (gen.findings ?? []).filter((f) => f.error).map((f) => ({ dimension: f.dimension, error: f.error! }));

      if (config.mode !== "review") await remindToCommit(ctx, uncommittedBefore, round);

      // ── Phase 3: Evaluate ──────────────────────────────────────
      console.log(`\n═══ Phase 3: Evaluator (round ${round}) ═══`);
      await updateIndex(ctx, `evaluating-r${round}`, `Evaluator round ${round}`);
      // hivekit runs the [auto] commands itself; no agent is asked to vouch for them.
      const checks = ctx.intent && !ctx.checksNotRun ? await runChecks(ctx.intent.successCriteria, { cwd: config.cwd, timeoutMs: checkTimeoutMs() }) : [];
      // Record the current round before the evaluator can throw, so a crash reports this round's checks.
      lastChecks = checks;
      checksRound = round;
      if (checks.length) {
        const failed = checks.filter(isFailedCheck);
        const checksFile = `checks-round-${round}.json`;
        await writeFile(join(ctx.runDir, checksFile), JSON.stringify(checks, null, 2) + "\n", "utf-8");
        // Ledger outlives the run: explicit projection, never command text or output (those stay in checks-round-N.json).
        await appendLedger({
          ts: new Date().toISOString(), label: `checks-r${round}`, provider: "orchestrator", usd: 0,
          ms: checks.reduce((n, c) => n + c.durationMs, 0), cwd: config.cwd, runId: ctx.runId, phase: "checks",
          error: checks.some((c) => c.spawnFailed), failedChecks: failed.length,
          checks: checks.map(({ index, exitCode, timedOut, durationMs, bytesStdout, bytesStderr }) => ({
            index, exitCode, timedOut, durationMs, bytesStdout, bytesStderr,
          })),
        });
        console.log(`[checks] ${checks.length} run by hivekit, ${failed.length} failed (${checksFile})`);
      }
      await checkInstructions(); // after the [auto] commands: they can run code the builder wrote
      const gated = applyCheckGate(await runEvaluator(ctx, round, checks), checks);
      const evaluation = gated.evaluation;
      lastEvaluation = evaluation;
      if (gated.contradicted) {
        console.log("[checks] evaluator said PASS but hivekit's checks failed — evaluator_contradicted_checks");
        await appendLedger({
          ts: new Date().toISOString(), label: `checks-r${round}`, provider: "orchestrator", usd: 0, ms: 0,
          runId: ctx.runId, phase: "checks", contradiction: "evaluator_contradicted_checks",
        });
      }
      if (evaluation.status !== "errored") anyJudged = true;

      // ── Checkpoint 3: done (advisor verifies before accepting a PASS) ──
      finalCheckNotRun = config.mode === "review" ? "review mode has none" : advised ? undefined : ADVISOR_OFF;
      if (evaluation.status === "passed" && advised) {
        console.log("\n═══ Advisor: done check ═══");
        if (highStakes) console.log(`[tier] advisor done check escalates to ${modelFor(TIERS.adviseEscalated.role)}: Stakes: high declared`);
        const a = await advise("done", config.cwd, `${runContext}\nReport: ${join(ctx.runDir, "report.md")}`, ctx.runId, highStakes, config.mode, await checkInstructions());
        await writeFile(join(ctx.runDir, `advisor-done-r${round}.md`), a.note + "\n", "utf-8");
        if (!a.ok) {
          console.log(`[advisor] OBJECTION\n${a.note}`);
          if (round >= config.maxEvalRounds) {
            return await finalizeRun(ctx, {
              checks: lastChecks,
              checksRound,
              outcome: "failed",
              evaluation,
              roundsRun: round,
              failedToReview,
              error: `Advisor objection (no rounds left): ${a.note.split("\n").slice(0, 3).join(" ")}`,
            });
          }
          evaluatorFeedback = `The evaluator passed, but the advisor found skipped or unverified work:\n${a.note}`;
          continue;
        }
        finalCheckNotRun = a.notRun;
        console.log(a.notRun ? `[advisor] final check NOT RUN (${a.notRun}); the run goes on and its result says so` : "[advisor] nothing skipped, proceeds");
      }

      // Review mode is one-shot: its evaluator scores the code under review,
      // not hivekit's own work, so there is nothing to iterate on.
      if (evaluation.status === "passed" || config.mode === "review") {
        return await finalizeRun(ctx, {
          checks: lastChecks,
          checksRound,
          outcome: decideOutcome({
            mode: config.mode,
            explicitMode: config.explicitMode,
            terminalStatus: evaluation.status,
            anyJudged,
            roundsRun: round,
            maxRounds: config.maxEvalRounds,
            erroredDimensions: failedToReview.length,
            uncoveredFiles: uncoveredFiles(ctx.coverage).length,
          }),
          evaluation,
          roundsRun: round,
          failedToReview,
          finalCheckNotRun,
        });
      }

      // Not passed — loop back to generator with feedback
      const previousFeedback = evaluatorFeedback;
      const MAX_FEEDBACK_CHARS = 4000;
      evaluatorFeedback =
        evaluation.feedback && evaluation.feedback.length > MAX_FEEDBACK_CHARS
          ? evaluation.feedback.slice(0, MAX_FEEDBACK_CHARS) +
            "\n\n[…feedback truncated to 4000 chars]"
          : evaluation.feedback;

      // ── Checkpoint 2: stuck (repeated failure → advisor escalation) ──
      if (adviseEarly && round >= 2 && previousFeedback) {
        const same = await jevYesNo(
          // Cut each side so the current failure is never truncated away by the 4,000-char cap in maskForJev.
          `Previous failure:\n${previousFeedback.slice(0, 1900)}\n\nCurrent failure:\n${(evaluation.feedback ?? "").slice(0, 1900)}`,
          "Is the current failure essentially the same problem as the previous failure?"
        );
        console.log(`[jev] same failure twice: ${same === null ? "unsure, escalating" : same}`);
        if (same !== false) {
          // Same failure twice on the cheaper tiers: escalate the advisor.
          console.log(`[tier] advisor stuck check escalates to ${modelFor(TIERS.adviseEscalated.role)}: same failure twice on the cheaper tiers`);
          const a = await advise("stuck", config.cwd, `${runContext}\nLatest evaluator feedback:\n${evaluation.feedback}`, ctx.runId, true, config.mode, await checkInstructions());
          await writeFile(join(ctx.runDir, `advisor-stuck-r${round}.md`), a.note + "\n", "utf-8");
          evaluatorFeedback += `\n\nAdvisor on the repeated failure:\n${a.note}`;
        }
      }

      if (round < config.maxEvalRounds) {
        console.log(
          `\nRe-running generator with evaluator feedback (round ${round + 1})...\n`
        );
      }
    }

    // Rounds exhausted with no evaluator acceptance. This is a FAILED run —
    // it was previously a silent fall-through that exited 0.
    console.log(
      `\nMax evaluation rounds (${config.maxEvalRounds}) reached without an evaluator PASS.`
    );
    return await finalizeRun(ctx, {
      checks: lastChecks,
      checksRound,
      outcome: decideOutcome({
        mode: config.mode,
        explicitMode: config.explicitMode,
        terminalStatus: lastEvaluation?.status,
        anyJudged,
        roundsRun: round,
        maxRounds: config.maxEvalRounds,
        erroredDimensions: failedToReview.length,
        uncoveredFiles: uncoveredFiles(ctx.coverage).length,
      }),
      evaluation: lastEvaluation,
      roundsRun: round,
      failedToReview,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`\nHARNESS FAILED: ${msg}`);
    return await finalizeRun(ctx, {
      checks: lastChecks,
      checksRound,
      outcome: "crashed",
      evaluation: lastEvaluation,
      roundsRun: round,
      error: msg,
      failedToReview,
    });
  }
}

function printScorecard(scores: Array<{ criterion: string; score: number }>) {
  if (scores.length === 0) return;
  console.log("\nScorecard:");
  for (const s of scores) {
    const bar = "█".repeat(Math.floor(s.score / 5));
    console.log(`  ${s.criterion.padEnd(25)} ${s.score}/100 ${bar}`);
  }
}

function summarizeScores(
  evaluation: { scores: Array<{ criterion: string; score: number }> }
): string {
  if (evaluation.scores.length === 0) return "no scorecard";
  const avg =
    evaluation.scores.reduce((sum, s) => sum + s.score, 0) /
    evaluation.scores.length;
  return `Avg ${Math.round(avg)}/100 — ${evaluation.scores.length} criteria`;
}

export { main };

// Only run main() when this file is the entry point (not when imported for tests)
const __filename = fileURLToPath(import.meta.url);
if (resolve(process.argv[1] ?? "") === __filename) {
  main().then(
    (outcome) => {
      // process.exitCode (not process.exit) so buffered stdout is flushed —
      // a truncated report is how a caller ends up guessing at the verdict.
      process.exitCode = exitCodeFor(outcome);
    },
    (err) => {
      // Reaching here means the run failed before or during finalizeRun, so no
      // result.json is guaranteed. Never exit 0 on this path.
      console.error(
        `\nHARNESS FAILED (unhandled): ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`
      );
      process.exitCode = exitCodeFor("crashed");
    }
  );
}
