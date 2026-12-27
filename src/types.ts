import type { InstructionChange } from "./instructions.js";
export type Mode = "review" | "build" | "improve";
export type Depth = "quick" | "standard" | "deep";

/** Phases with their own turn limit (see turns.ts). */
export type TurnPhase = "planner" | "generator" | "evaluator" | "review";
export interface TurnLimits {
  planner: number;
  generator: number;
  evaluator: number;
  review: number;
  /** Distinct file paths counted in the task (drives the planner default). */
  specPaths: number;
}

/** A HIVE.md Success Criterion and how it is verified (see docs/HIVE_SPEC.md). */
export type VerifierTier = "auto" | "judge" | "human";
export interface Criterion {
  tier: VerifierTier;
  text: string;
  /** Shell command hivekit itself runs for an `[auto]` criterion. Absent = `auto (unverified)`. */
  command?: string;
}
/** Transcript of one `[auto]` command hivekit ran itself (see src/trust.ts). */
export interface CheckResult {
  /** 1-based position in intent.successCriteria — the number the evaluator sees. */
  index: number;
  text: string;
  command: string;
  /** null when the process was killed or never spawned. */
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdoutTail: string;
  stderrTail: string;
  /** Total bytes seen on each stream (the tails are bounded). */
  bytesStdout: number;
  bytesStderr: number;
  /** Set only when true: the shell exited but a background child still held the pipes. */
  orphanedPipes?: true;
  /** Set only when true: bash could not be spawned. */
  spawnFailed?: true;
}
export interface IntentDoc {
  raw: string;
  objective: string;
  successCriteria: Criterion[];
}

/** A validated agent definition (docs/AGENT_SPEC.md). Front matter fields with defaults applied. */
export interface AgentDef {
  name: string;
  description?: string;
  schedule: string; // "manual" when absent
  project?: string;
  principal?: string;
  output: "pr" | "report"; // "pr" when absent
  budgetUsd?: number;
  intent: IntentDoc; // built from the body only
  body: string;
}

export interface HarnessConfig {
  task: string;
  mode: Mode;
  depth: Depth;
  focus?: string;
  name?: string;
  cwd: string;
  maxEvalRounds: number;
  evalThreshold: number;
  /** Scope build to a specific sprint number from the plan */
  sprint?: number;
  /** Reuse an existing plan file instead of running the planner */
  planFile?: string;
  /** Path to a HIVE.md / intent.md that drives the run (intent-as-source) */
  intentFile?: string;
  /** Path to an agent definition (HIVE.md + front matter); see docs/AGENT_SPEC.md */
  agentFile?: string;
  /** Set once an --agent file validated; names the run and stamps result.json + ledger */
  agentName?: string;
  /** --validate: check the agent file only, no run */
  validateOnly?: boolean;
  /** --json: with --validate, print one JSON object */
  json?: boolean;
  /** Commands from --check (task-string runs only) */
  checks: string[];
  /** Review mode: compare with this ref to list the changed files (default: the main branch) */
  base?: string;
  /** Also emit a structured intent.yaml alongside the markdown artifacts */
  emitYaml?: boolean;
  /** Max turns for every phase unless a per-phase override is set; see README → Turn limits */
  maxTurns?: number;
  /** Per-phase turn overrides (--planner-turns etc.); beat `maxTurns` */
  turns?: Partial<Record<TurnPhase, number>>;
  /** Whether --mode was explicitly provided on the command line */
  explicitMode?: boolean;
}

export interface RunContext {
  runId: string;
  runDir: string;
  indexPath: string;
  config: HarnessConfig;
  /** Parsed HIVE.md driving this run, if any (Success Criteria pin the rubric) */
  intent?: IntentDoc;
  /** Set when review mode refuses to run the intent's [auto] commands; the reason. */
  checksNotRun?: string;
  /** Review mode: the changed files, listed before any agent runs (src/coverage.ts). */
  coverage?: Coverage;
  /** Project instruction files that differed from the start of the run at the latest check (src/instructions.ts). */
  instructionChanges?: InstructionChange[];
  /** Every file that differed at any check, also when a later round put it back. */
  instructionFilesSeen?: Set<string>;
  /** progress.md holds a note about uncommitted files (commits.ts); a later round that has none left says so. */
  commitNoted?: boolean;
}

export interface CoverageFile {
  file: string;
  /** `pending` until the reviewers are done; `uncovered` when none of them accounted for it. */
  status: "pending" | "reviewed" | "skipped" | "uncovered";
  /** The dimension that must account for it. */
  owner?: string;
  reviewedBy?: string[];
  /** dimension -> reason */
  skippedBy?: Record<string, string>;
}

/** coverage.json of a review run. */
export interface Coverage {
  /** The ref the change is compared with. */
  base?: string;
  /** Why there is no list of changed files; `files` is empty then. */
  notApplicable?: string;
  files: CoverageFile[];
}

export interface Finding {
  severity: "critical" | "high" | "medium" | "low" | "info";
  file: string;
  line?: number;
  title: string;
  detail: string;
  suggestion: string;
  confidence: number;
}

export interface DimensionFindings {
  dimension: string;
  agent: string;
  runId: string;
  findings: Finding[];
  error?: string; // set when the dimension FAILED-TO-REVIEW
  /** As the agent returned it; src/coverage.ts checks every entry. */
  coverage?: unknown;
}

export interface CriterionScore {
  criterion: string;
  score: number;
  assessment: string;
}

/**
 * Terminal verdict of one evaluator round.
 *
 * `failed` and `errored` are deliberately distinct: `failed` means the evaluator
 * judged the work and rejected it; `errored` means the evaluator could not
 * produce a usable judgement at all (crash, empty output, unparseable
 * scorecard). Both are non-passing, but callers must be able to tell "the code
 * is bad" from "we never actually verified anything".
 */
export type EvaluationStatus = "passed" | "failed" | "errored";

/** Machine-readable reason behind an EvaluationStatus. */
export type EvaluationReason =
  | "all_scores_above_threshold"
  | "explicit_fail_marker"
  | "below_threshold"
  | "empty_output"
  | "no_parseable_scores"
  | "insufficient_criteria"
  | "missing_criteria"
  | "no_pass_assertion"
  | "malformed_scores"
  | "agent_error"
  | "auto_check_failed";

export interface EvaluationResult {
  scores: CriterionScore[];
  /** Authoritative verdict for this round. */
  status: EvaluationStatus;
  /** Why `status` is what it is. */
  reason: EvaluationReason;
  /** Convenience mirror of `status === "passed"`. Never set independently. */
  passed: boolean;
  feedback?: string;
  report: string;
}

/**
 * Terminal outcome of a whole hivekit run. This is the value the exit code,
 * result.json and the human report are all derived from — there is exactly one
 * source of truth for "did this run verify anything".
 */
export type RunOutcome =
  | "passed"
  | "failed"
  | "errored"
  | "max_rounds_exhausted"
  | "review_completed"
  | "crashed";

/** Machine-readable run result written to {runDir}/result.json. */
export interface RunResult {
  /** Name of the agent definition that drove this run; absent for every other run. */
  agent?: string;
  /** Count of review dimensions that FAILED-TO-REVIEW; present only when > 0. */
  erroredDimensions?: number;
  failedToReview?: { dimension: string; error: string }[];
  /** Present only when outcome is "passed" and the advisor's final check did not run. */
  finalCheck?: { ran: false; reason: string };
  /** Present only when project instruction files (CLAUDE.md and the like) changed during the run. */
  instructionFilesChanged?: string[];
  /** Review mode: how many changed files were accounted for, or why there was no list. */
  coverage?: { base?: string; changed: number; reviewed: number; skipped: string[]; uncovered: string[]; path: string } | { notApplicable: string };
  schemaVersion: 1;
  runId: string;
  mode: Mode;
  /** Precise terminal state — the discriminator callers should switch on. */
  outcome: RunOutcome;
  /** Coarse verdict: "PASSED" | "PASSED, final check not run (<reason>)" | "FAILED" | "REVIEW_COMPLETED". Never "PASS". */
  result: string;
  /** True only for outcomes that represent verified success. */
  ok: boolean;
  exitCode: number;
  evaluator: {
    status: EvaluationStatus | "not_reached";
    reason: EvaluationReason | "not_reached";
    roundsRun: number;
    maxRounds: number;
    threshold: number;
    scores: CriterionScore[];
  };
  reportPath: string;
  /** Turn limits in force for this run. */
  turnLimits?: TurnLimits;
  /** [auto] commands hivekit ran itself (not an agent). Present only when any ran. */
  autoChecks?: { total: number; failed: number[]; path: string; orphanedPipes?: number[] };
  /** [auto] criteria (1-based) hivekit declined to run, and why. */
  autoChecksNotRun?: { criteria: number[]; reason: string };
  /** Populated only when outcome === "crashed". */
  error?: string;
  timestamp: string;
}

export interface PlannerOutput {
  planPath: string;
  planContent: string;
}

export interface GeneratorOutput {
  mode: Mode;
  findings?: DimensionFindings[];
  coverage?: Coverage;
  progressPath?: string;
}

