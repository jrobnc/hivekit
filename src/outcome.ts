/**
 * The verification boundary.
 *
 * Every terminal state of a hivekit run funnels through this module: the exit
 * code, the machine-readable result.json and the human-facing report banner are
 * all derived from a single `RunOutcome`. Nothing else in the codebase is
 * allowed to decide "did this run succeed" — in particular, success is never
 * inferred from generator completion, from files appearing on disk, or from
 * prose written by a report-writing agent.
 *
 * Historical defect this module exists to prevent: the generate/evaluate loop
 * could exhaust its rounds with three consecutive FAILED verdicts, fall off the
 * end of main() with no exit code, and leave an agent-authored report.md
 * claiming "Result: PASS" as the only artifact a human would read.
 */

import type {
  EvaluationReason,
  EvaluationStatus,
  Mode,
  RunOutcome,
  RunResult,
  CriterionScore,
  TurnLimits,
  CheckResult,
  EvaluationResult,
} from "./types.js";
import { describeTurnLimits } from "./turns.js";

/**
 * Process exit codes, one per terminal outcome.
 *
 * Distinct codes are a hard requirement: a caller must be able to tell an
 * evaluator rejection (2) from rounds running out (3) from an evaluator that
 * never produced a verdict, or a review dimension that failed to review (4) from hivekit itself crashing (1) — without
 * parsing stdout.
 */
export const EXIT_CODES: Record<RunOutcome, number> = {
  passed: 0,
  review_completed: 0,
  crashed: 1,
  failed: 2,
  max_rounds_exhausted: 3,
  errored: 4,
};

/** Reason given when HIVEKIT_ADVISOR=0 switched the checks off. */
export const ADVISOR_OFF = "switched off with HIVEKIT_ADVISOR=0";

/** Outcomes that represent a genuinely verified success. */
const SUCCESS_OUTCOMES: ReadonlySet<RunOutcome> = new Set<RunOutcome>([
  "passed",
  "review_completed",
]);

export function isSuccessOutcome(outcome: RunOutcome): boolean {
  return SUCCESS_OUTCOMES.has(outcome);
}

export function exitCodeFor(outcome: RunOutcome): number {
  // Unknown outcome must never map to 0. Default to the crash code.
  return EXIT_CODES[outcome] ?? EXIT_CODES.crashed;
}

/**
 * Coarse verdict string for humans and grep-based callers.
 *
 * Deliberately never emits the bare token "PASS": agent-authored reports use
 * "Result: PASS", and a caller grepping for it must not be able to confuse the
 * two. hivekit's own success token is "PASSED".
 */
export function resultLabelFor(outcome: RunOutcome): string {
  switch (outcome) {
    case "passed":
      return "PASSED";
    case "review_completed":
      return "REVIEW_COMPLETED";
    default:
      return "FAILED";
  }
}

export interface OutcomeInput {
  mode: Mode;
  /**
   * Whether --mode was given explicitly on the command line.
   *
   * Load-bearing for safety: `mode` DEFAULTS to "review" and is also inferred
   * from task keywords ("check", "audit", "evaluate"...), with the review regex
   * tested first. Without this gate, `hivekit "implement payments and check the
   * tests"` would silently take review mode's exit-0 path and report success
   * over an evaluator FAIL — the very defect this module exists to prevent.
   */
  explicitMode?: boolean;
  /** Verdict of the final evaluator round, or undefined if none ever ran. */
  terminalStatus?: EvaluationStatus;
  /**
   * Whether ANY round produced a real verdict (passed/failed) rather than an
   * error. Separates "we judged the work and it kept failing" from "we never
   * managed to verify anything at all".
   */
  anyJudged?: boolean;
  roundsRun: number;
  maxRounds: number;
  /** Review dimensions that FAILED-TO-REVIEW; any > 0 is never a success. */
  erroredDimensions?: number;
  /** Changed files no reviewer accounted for; any > 0 is never a success. */
  uncoveredFiles?: number;
}

/**
 * Map the loop's terminal state to a RunOutcome. Pure — no I/O, no clock.
 *
 * Fail-closed by construction: every branch that is not an explicit,
 * evaluator-confirmed acceptance returns a non-success outcome.
 */
export function decideOutcome(input: OutcomeInput): RunOutcome {
  const { mode, explicitMode, terminalStatus, anyJudged, roundsRun, maxRounds } = input;

  // No evaluator verdict at all — we verified nothing. Never a success.
  if (terminalStatus === undefined) return "errored";

  // A review dimension that could not be read is an unverified review, in every mode.
  if ((input.erroredDimensions ?? 0) > 0) return "errored";

  // The same for a changed file nobody accounted for: the review is incomplete.
  if ((input.uncoveredFiles ?? 0) > 0) return "errored";

  // Review mode's evaluator scores the *subject under review*, not hivekit's
  // own work: a low score means "this codebase has problems", which is a
  // successfully delivered review, not a failed run.
  //
  // This exit-0 path requires an EXPLICIT `--mode review`. A defaulted or
  // keyword-inferred review takes the strict path below, so the softer
  // semantics can never be reached by accident.
  if (mode === "review" && explicitMode === true) {
    return terminalStatus === "errored" ? "errored" : "review_completed";
  }

  if (terminalStatus === "passed") return "passed";

  if (roundsRun >= maxRounds) {
    // Rounds ran out. If no round ever produced a real verdict, nothing was
    // ever verified — that is an error, not a series of rejections.
    return anyJudged ? "max_rounds_exhausted" : "errored";
  }

  return terminalStatus === "errored" ? "errored" : "failed";
}

/**
 * True when the response makes its OWN acceptance assertion.
 *
 * Required shape: `EVALUATION: PASS` as the FIRST non-blank line of the
 * response. Not "somewhere in the text", not "at column 0 somewhere" — first.
 *
 * Every weaker rule fell to a quoting idiom, because the evaluator prompt must
 * itself contain the string `EVALUATION: PASS` in order to ask for it:
 *   - a substring test passed on "I cannot produce the required
 *     `EVALUATION: PASS` line";
 *   - a column-0 + not-inside-a-fence test passed on a quoted block whose own
 *     content held a nested ``` marker, which inverted the fence-state toggle;
 *     and the same toggle silently BLANKED a legitimate assertion whenever an
 *     unbalanced fence marker (a quoted diff, a log line) appeared earlier.
 *
 * Position is the one property a quotation cannot forge: a response that is
 * explaining, hedging or declining cannot have the verdict as its opening line,
 * and a response whose opening line IS the verdict is asserting it under any
 * reading. No markdown parsing, so nothing to spoof and nothing to unbalance.
 *
 * The FAIL check stays unanchored and matches anywhere: be liberal about what
 * counts as a rejection, strict about what counts as an acceptance.
 */
export function hasPassAssertion(text: string): boolean {
  const firstLine = text.split(/\r?\n/).find((line) => line.trim().length > 0);
  return firstLine !== undefined && /^EVALUATION:[^\S\r\n]*PASS(?:ED)?\b/i.test(firstLine);
}

/** A check fails on a non-zero exit, a kill (null), or a timeout. */
export function isFailedCheck(c: CheckResult): boolean {
  return c.exitCode !== 0 || c.timedOut;
}

/**
 * Orchestrator-run [auto] checks outrank the evaluator.
 * hivekit ran these commands itself; the evaluator only read about them. If any failed, the round is
 * `failed` / `auto_check_failed` — whatever the evaluator wrote, including a PASS first line and a
 * perfect scorecard. The gate can only lower a verdict, never raise one.
 */
export function applyCheckGate(
  evaluation: EvaluationResult,
  checks: CheckResult[]
): { evaluation: EvaluationResult; contradicted: boolean } {
  const failed = checks.filter(isFailedCheck);
  if (failed.length === 0) return { evaluation, contradicted: false };
  const detail = failed
    .map((c) => {
      const how = c.timedOut ? "timed out" : c.exitCode === null ? "did not run to completion" : `exit ${c.exitCode}`;
      const err = c.stderrTail.split(/\r?\n/).slice(-20).join("\n").trim();
      return `- [auto] criterion ${c.index} "${c.text}": \`${c.command}\` ${how}${err ? `\n${err}` : ""}`;
    })
    .join("\n");
  return {
    contradicted: hasPassAssertion(evaluation.report),
    evaluation: {
      ...evaluation,
      status: "failed",
      reason: "auto_check_failed",
      passed: false,
      feedback: `hivekit ran these [auto] checks itself and they FAILED:\n${detail}`,
    },
  };
}

export interface ResultInput {
  runId: string;
  mode: Mode;
  outcome: RunOutcome;
  evaluatorStatus?: EvaluationStatus;
  evaluatorReason?: EvaluationReason;
  roundsRun: number;
  maxRounds: number;
  threshold: number;
  scores?: CriterionScore[];
  reportPath: string;
  error?: string;
  turnLimits?: TurnLimits;
  agent?: string;
  failedToReview?: { dimension: string; error: string }[];
  /** Why the advisor's final check did not run; only used on a "passed" outcome. */
  finalCheckNotRun?: string;
  coverage?: RunResult["coverage"];
  instructionFilesChanged?: string[];
  autoChecks?: RunResult["autoChecks"];
  autoChecksNotRun?: RunResult["autoChecksNotRun"];
  timestamp?: string;
}

/** Build the machine-readable run result. Pure apart from the default clock. */
export function buildRunResult(input: ResultInput): RunResult {
  const exitCode = exitCodeFor(input.outcome);
  const result: RunResult = {
    schemaVersion: 1,
    runId: input.runId,
    mode: input.mode,
    outcome: input.outcome,
    result: resultLabelFor(input.outcome),
    ok: isSuccessOutcome(input.outcome),
    exitCode,
    evaluator: {
      status: input.evaluatorStatus ?? "not_reached",
      reason: input.evaluatorReason ?? "not_reached",
      roundsRun: input.roundsRun,
      maxRounds: input.maxRounds,
      threshold: input.threshold,
      scores: input.scores ?? [],
    },
    reportPath: input.reportPath,
    timestamp: input.timestamp ?? new Date().toISOString(),
  };
  if (input.error !== undefined) result.error = input.error;
  if (input.outcome === "passed" && input.finalCheckNotRun !== undefined) {
    // One short line: it goes into the banner heading and the index table.
    const reason = input.finalCheckNotRun.replace(/[\s|]+/g, " ").trim().slice(0, 160) || "no reason given";
    result.finalCheck = { ran: false, reason };
    result.result = `${result.result}, final check not run (${reason})`;
  }
  if (input.instructionFilesChanged?.length) {
    const files = input.instructionFilesChanged;
    result.instructionFilesChanged = files;
    // Only behind a PASSED: the other labels stay as they are, and the banner names the files either way.
    if (input.outcome === "passed") result.result += `, project instruction files changed (${files.length})`;
  }
  if (input.coverage) result.coverage = input.coverage;
  if (input.autoChecks) result.autoChecks = input.autoChecks;
  if (input.autoChecksNotRun) result.autoChecksNotRun = input.autoChecksNotRun;
  if (input.turnLimits !== undefined) result.turnLimits = input.turnLimits;
  if (input.agent !== undefined) result.agent = input.agent;
  if (input.failedToReview?.length) {
    result.failedToReview = input.failedToReview;
    result.erroredDimensions = input.failedToReview.length;
  }

  // Belt and braces: ok must never disagree with the exit code.
  if (result.ok !== (exitCode === 0)) {
    throw new Error(
      `buildRunResult: ok/exitCode disagree for outcome "${input.outcome}"`
    );
  }

  // A success outcome must be BACKED by an evaluator verdict in hand. Without
  // this, a future call site could pass outcome:"passed" alongside a failing
  // evaluation and mint a verified success out of nothing.
  if (input.outcome === "passed" && input.evaluatorStatus !== "passed") {
    throw new Error(
      `buildRunResult: outcome "passed" requires an evaluator PASS, got "${input.evaluatorStatus ?? "none"}"`
    );
  }
  if (result.ok && input.coverage && "uncovered" in input.coverage && input.coverage.uncovered.length) {
    throw new Error(`buildRunResult: outcome "${input.outcome}" with ${input.coverage.uncovered.length} changed file(s) not covered`);
  }
  if (input.outcome === "passed" && input.autoChecks?.failed.length) {
    throw new Error(`buildRunResult: outcome "passed" with failed [auto] checks (${input.autoChecks.failed.join(",")})`);
  }
  if (
    input.outcome === "review_completed" &&
    (input.mode !== "review" || input.evaluatorStatus === undefined || input.evaluatorStatus === "errored")
  ) {
    throw new Error(
      `buildRunResult: outcome "review_completed" requires mode=review and a real evaluator verdict (mode="${input.mode}", status="${input.evaluatorStatus ?? "none"}")`
    );
  }
  return result;
}

const BANNER_OPEN = "<!-- hivekit:verdict v1 -->";
const BANNER_CLOSE = "<!-- /hivekit:verdict -->";

/**
 * The authoritative verdict block prepended to report.md.
 *
 * Everything below it in the file was written by an agent and is unverified
 * prose. The banner says so explicitly so that a reader who scrolls past it and
 * sees a success claim has already been told which one to believe.
 *
 * The warning deliberately avoids writing any success token itself: a caller
 * running `grep -i "result: pass"` over a failed run's report must get zero
 * hits, and hivekit's own boilerplate must not be one of them.
 */
export function renderVerdictBanner(result: RunResult): string {
  const lines = [
    BANNER_OPEN,
    `# HIVEKIT RESULT: ${result.result}`,
    "",
    `- **Outcome:** \`${result.outcome}\``,
    `- **Evaluator verdict:** \`${result.evaluator.status}\` (\`${result.evaluator.reason}\`)`,
    `- **Rounds:** ${result.evaluator.roundsRun}/${result.evaluator.maxRounds}`,
    `- **Exit code:** ${result.exitCode}`,
    `- **Run ID:** ${result.runId}`,
  ];
  if (result.turnLimits) {
    lines.push(`- **Turn limits:** ${describeTurnLimits(result.turnLimits, result.mode)}`);
  }
  // Single-line: a multi-line error message would otherwise push the banner past
  // stripVerdictBanner's block-size cap, orphaning its own open marker.
  if (result.error) {
    lines.push(`- **Error:** ${result.error.replace(/\s*[\r\n]+\s*/g, " ⏎ ").slice(0, 500)}`);
  }
  if (result.autoChecks) {
    const n = result.autoChecks.failed.length;
    lines.push(
      result.mode === "review" && n
        ? `- **[auto] checks:** ${n} auto checks failed (reported, not enforced in review mode) — ${result.autoChecks.path}`
        : `- **[auto] checks:** ${result.autoChecks.total} run by hivekit itself (not by an agent), ${n} failed — ${result.autoChecks.path}`
    );
  }
  if (result.autoChecksNotRun) {
    lines.push(`- **[auto] checks:** not run — ${result.autoChecksNotRun.reason} (criteria ${result.autoChecksNotRun.criteria.join(", ")})`);
  }
  // JSON.stringify: a file name may hold a line break or markup, and must not add a banner line.
  const names = (f: string[]) => f.slice(0, 10).map((n) => JSON.stringify(n)).join(", ").slice(0, 500) + (f.length > 10 ? `, and ${f.length - 10} more` : "");
  if (result.instructionFilesChanged) {
    lines.push(`- **Project instruction files changed during the run (${result.instructionFilesChanged.length}):** ${names(result.instructionFilesChanged)}`);
  }
  if (result.coverage) {
    const c = result.coverage;
    lines.push(
      "uncovered" in c
        ? `- **Changed files:** ${c.changed} since \`${c.base}\`: ${c.reviewed} reviewed, ${c.skipped.length} skipped with a reason, ${c.uncovered.length} not covered — ${c.path}`
        : `- **Changed files:** no list — ${c.notApplicable}`
    );
    if ("uncovered" in c && c.skipped.length) lines.push(`- **Nobody read (${c.skipped.length}):** ${names(c.skipped)}`);
    if ("uncovered" in c && c.uncovered.length) lines.push(`- **NOT COVERED (${c.uncovered.length}):** ${names(c.uncovered)}`);
  }
  if (result.failedToReview?.length) {
    const dims = result.failedToReview.map((d) => `${d.dimension} (${d.error})`).join("; ");
    lines.push(
      `- **FAILED-TO-REVIEW (${result.failedToReview.length}):** ${dims.replace(/\s*[\r\n]+\s*/g, " ⏎ ").slice(0, 500)}`
    );
  }
  if (!result.ok) {
    lines.push(
      "",
      "> **This run did not pass verification.** The content below this banner was",
      "> written by an evaluator agent and is UNVERIFIED prose. Any success claim",
      "> below has been annotated as overridden; hivekit's verdict is the line",
      "> above and the `outcome` field in `result.json`."
    );
  }
  lines.push(BANNER_CLOSE, "");
  return lines.join("\n");
}

/**
 * A verdict claim is a LABEL, a SEPARATOR, then a SUCCESS TOKEN that ends the
 * line (bar trailing punctuation or markup).
 *
 * All three constraints earn their place. Proximity alone matched a plain `-`
 * bullet and a table cell — the shapes the old line-anchored pattern missed —
 * but it also mangled a dozen legitimate report lines: "the evaluation
 * completed in 40s" (no separator), "Outcome: complete failure of the auth
 * path" and "Status: complete rewrite required" (token not final, and both
 * INVERTED in meaning once annotated). Requiring a separator kills the first
 * class; requiring the token to end the line kills the second.
 */
const VERDICT_LABEL =
  "(?:result|status|verdict|evaluation|outcome|overall|conclusion|gate|assessment|decision|sign-?off|recommendation|summary|judge?ment|ready)";
const SUCCESS_TOKEN =
  "(?:pass(?:ed|ing)?|success(?:ful)?|succeeded|ok|green|accepted|approved|shipped|complete[d]?|✅|✔️?)";
/** Markup, an HTML tag, or spacing; then a real separator; then more markup. */
const SEPARATOR =
  "(?:</?[a-zA-Z][^>\\n]{0,20}>|[*_`\\s\\]\\)>]){0,8}[:|=—–-][^A-Za-z0-9\\n]{0,12}";
/**
 * Token must run to end of line, allowing trailing markup like ` |` or ` -->`,
 * plus one short bracketed suffix (`PASS <ok>`, `PASS (all green)`). The suffix
 * allowance is deliberately narrow: "Outcome: complete failure of the auth path"
 * must still read as prose, not as a suppressed claim.
 */
const TRAILING_SUFFIX = "(?:[^\\S\\r\\n]*[<(\\[][^>)\\]\\n]{0,16}[>)\\]])?";
const AGENT_VERDICT_CLAIM = new RegExp(
  `\\b${VERDICT_LABEL}\\b${SEPARATOR}${SUCCESS_TOKEN}${TRAILING_SUFFIX}(?=[^A-Za-z0-9\\n]*$)`,
  "gim"
);

/** Inline code spans and fenced blocks — quoted code is data, not a claim. */
const CODE_REGIONS = /(?:^```[\s\S]*?^```|^~~~[\s\S]*?^~~~|`[^`\n]*`)/gm;
/**
 * A code region is protected only when it actually LOOKS LIKE CODE — it holds a
 * bracket, an operator, a semicolon or a quoted string.
 *
 * Both simpler rules failed. Skipping every region unconditionally let
 * `` `Result`: PASS `` through, because the backticks hid the LABEL. Skipping a
 * region *because it contains a success token* was worse: that describes
 * precisely the region that needs neutralising, so any claim wrapped in
 * backticks or a fence — `` `Result: PASS` ``, a fenced `Result: PASS`, even a
 * fenced forged `HIVEKIT RESULT: PASSED` banner — survived intact on a failed
 * run. Shape, not content, is what distinguishes quoted code from a quoted
 * verdict.
 */
const LOOKS_LIKE_CODE = /[{}();=<>[\]]|["'].*["']/;

/**
 * A code span whose ENTIRE content is a verdict claim — `` `Result: PASS` ``.
 * Handled separately because the end-of-line rule (which is what stops
 * "Outcome: complete failure of the auth path" being mangled) otherwise lets a
 * claim ride mid-sentence: "the verdict is `Result: PASS` per the evaluator".
 * Wrapping a claim in backticks does not make it a quotation of code.
 */
const CLAIM_ONLY_SPAN = new RegExp(
  `^[^\\S\\r\\n]*${VERDICT_LABEL}${SEPARATOR}${SUCCESS_TOKEN}${TRAILING_SUFFIX}[^A-Za-z0-9]*$`,
  "i"
);

/**
 * Neutralise agent-authored success claims in a markdown report.
 *
 * Only the claim phrase is replaced — surrounding prose, findings and reasoning
 * are untouched — and code spans and fenced blocks are skipped entirely, so a
 * quoted `{"status": "ok"}` or `if (result === OK)` in the audit trail survives
 * verbatim. What cannot survive is a standalone success token, so a human
 * skimming, or a caller grepping, a failed run's report cannot mistake agent
 * prose for hivekit's verdict.
 */
export function neutralizeAgentVerdictClaims(
  markdown: string,
  authoritative: string
): string {
  // The marker deliberately contains no success token and no verdict label:
  // an earlier version said "SUCCESS CLAIM OVERRIDDEN", so a second label
  // earlier on the line ("Outcome — Result: PASS") re-matched the annotation
  // and the function was not idempotent.
  const marker = `[CLAIM OVERRIDDEN BY HIVEKIT — ${authoritative}]`;

  // Inline spans that are nothing but a claim are claims, not code.
  markdown = markdown.replace(/`([^`\n]*)`/g, (full, inner: string) =>
    CLAIM_ONLY_SPAN.test(inner) ? marker : full
  );

  // Split into code / non-code regions and only rewrite the non-code ones.
  let out = "";
  let last = 0;
  CODE_REGIONS.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CODE_REGIONS.exec(markdown)) !== null) {
    const region = m[0];
    if (!LOOKS_LIKE_CODE.test(region)) continue; // prose in backticks is not a shield
    out += markdown.slice(last, m.index).replace(AGENT_VERDICT_CLAIM, () => marker);
    // Protection is per-LINE, not per-region. A fence that legitimately holds
    // code and ALSO holds a claim was otherwise shielded wholesale — one `[` or
    // `=` anywhere in the block was enough to smuggle a "Result: PASS" through.
    out += protectCodeRegion(region, marker);
    last = m.index + region.length;
  }
  out += markdown.slice(last).replace(AGENT_VERDICT_CLAIM, () => marker);
  return out;
}

/**
 * Keep a code region verbatim except for lines that are nothing but a verdict
 * claim. Real code lines survive; a claim does not become code by sharing a
 * fence with one.
 */
function protectCodeRegion(region: string, marker: string): string {
  return region
    .split("\n")
    // Trim the code markup off the line before judging it: `Result: PASS <ok>`
    // is a claim wearing backticks, not a line of code.
    .map((line) => (CLAIM_ONLY_SPAN.test(line.replace(/^[\s`~]+|[\s`~]+$/g, "")) ? marker : line))
    .join("\n");
}

/**
 * Remove EVERY hivekit banner block from a document.
 *
 * Line-based and bounded, deliberately. A lazy `OPEN[\s\S]*?CLOSE` regex was
 * quadratic on unmatched OPEN markers (~0.8s at 20k of them) and would delete a
 * whole document when one stray OPEN paired with a far-away CLOSE. Scanning
 * lines with a size cap is linear and confines the damage: an unterminated
 * banner drops its own marker line and nothing else.
 *
 * Handles two hostile shapes: an agent forging its own `HIVEKIT RESULT: PASSED`
 * banner (a second block that would otherwise survive for `tail`- or
 * last-match-wins readers), and a banner appearing mid-document (which a
 * slice-from-first-close implementation silently truncated everything above).
 */
const MAX_BANNER_LINES = 40;

export function stripVerdictBanner(markdown: string): string {
  const lines = markdown.split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== BANNER_OPEN) {
      // A stray close marker is dropped on its own.
      if (lines[i].trim() !== BANNER_CLOSE) kept.push(lines[i]);
      continue;
    }
    // Look ahead a bounded distance for the matching close.
    let close = -1;
    for (let j = i + 1; j < lines.length && j - i <= MAX_BANNER_LINES; j++) {
      if (lines[j].trim() === BANNER_CLOSE) { close = j; break; }
    }
    // No close within range: treat the open as an orphan, keep the content.
    if (close === -1) continue;
    i = close;
  }
  return kept.join("\n").replace(/^(?:\r?\n)+/, "");
}

/**
 * Compose the final report.md content: authoritative banner on top, agent prose
 * below with its success claims neutralised on anything but a verified pass.
 *
 * Note the condition is `outcome !== "passed"`, not `!ok`: review_completed
 * also exits 0, but it is not a verification of hivekit's own work, so an agent
 * PASS claim underneath it still gets annotated.
 */
export function composeReport(agentReport: string, result: RunResult): string {
  const body = stripVerdictBanner(agentReport);
  const safeBody =
    result.outcome === "passed"
      ? body
      : neutralizeAgentVerdictClaims(body, result.result);
  return `${renderVerdictBanner(result)}\n${safeBody}`;
}

/** Index-table status string. Failure statuses never contain "complete". */
export function indexStatusFor(outcome: RunOutcome): string {
  switch (outcome) {
    case "passed":
      return "complete";
    case "review_completed":
      return "review-complete";
    case "failed":
      return "failed-evaluator";
    case "max_rounds_exhausted":
      return "failed-max-rounds";
    case "errored":
      return "failed-evaluator-errored";
    case "crashed":
      return "failed-crashed";
  }
}
