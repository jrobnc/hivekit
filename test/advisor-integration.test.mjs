// Tests for advisor checkpoint wiring in the orchestrator (src/index.ts).
//
// Mocks every side-effectful module (planner, generator, evaluator, advisor,
// sdk-utils) so main() runs entirely offline, then asserts on outcomes, file
// artifacts, and feedback flow.
//
// Requires: node --experimental-test-module-mocks
// Run: npm test

import { test, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync, mkdirSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ── Controllable stubs ─────────────────────────────────────────────

let adviseImpl = async () => ({ ok: true, note: "advisor ok" });
let jevYesNoImpl = async () => null;
let evaluatorResults = [];
let generatorFeedbacks = [];
let generatorTiers = [];
let planBody = "# Test plan";
let generatorFindings;
let ledgerLines = [];
let tmpDir;

// ── Module mocks ───────────────────────────────────────────────────

mock.module("../dist/advisor.js", {
  namedExports: {
    advise: (...args) => adviseImpl(...args),
    jevYesNo: (...args) => jevYesNoImpl(...args),
  },
});

mock.module("../dist/planner.js", {
  namedExports: {
    runPlanner: async (ctx) => {
      const planPath = join(ctx.runDir, "plan.md");
      writeFileSync(planPath, planBody + "\n", "utf-8");
      return { planPath, planContent: planBody };
    },
  },
});

mock.module("../dist/generator.js", {
  namedExports: {
    runGenerator: async (_ctx, feedback, tier) => {
      generatorFeedbacks.push(feedback);
      generatorTiers.push(tier?.role);
      return generatorFindings ? { mode: "review", findings: generatorFindings } : { mode: "build" };
    },
  },
});

mock.module("../dist/evaluator.js", {
  namedExports: {
    runEvaluator: async (_ctx, round) => {
      const idx = round - 1;
      return evaluatorResults[idx] ?? {
        scores: [{ criterion: "test", score: 80 }],
        status: "passed",
        reason: "meets_threshold",
        passed: true,
        feedback: "",
        report: "All good",
      };
    },
  },
});

// Stub sdk-utils to avoid real agent calls (imported transitively by advisor)
mock.module("../dist/sdk-utils.js", {
  namedExports: {
    runAgent: async () => "stubbed",
    appendLedger: async (e) => { ledgerLines.push(e); },
    setLedgerAgent: () => {},
    TIERS: {
      plan: { role: "plan", effort: "high" },
      build: { role: "build", effort: "medium" },
      review: { role: "review", effort: "medium" },
      evaluate: { role: "evaluate", effort: "high" },
      advise: { role: "advise", effort: "high" },
      buildEscalated: { role: "build-escalated", effort: "medium" },
      adviseEscalated: { role: "advise-escalated", effort: "high" },
    },
    setLedgerAgent: () => {},
  },
});

const { main } = await import("../dist/index.js");

// index.ts sets process.exitCode = 1 as a fail-closed default. Reset it so
// the test runner doesn't interpret that as a suite failure.
process.exitCode = 0;

// ── Helpers ────────────────────────────────────────────────────────

function setupTmpDir() {
  tmpDir = mkdtempSync(join(tmpdir(), "hivekit-advisor-test-"));
  mkdirSync(join(tmpDir, ".hivekit", "runs"), { recursive: true });
}

function setArgv(mode = "build") {
  process.argv = ["node", "index.js", "test task", "--mode", mode, "--cwd", tmpDir];
}

function findRunDir() {
  const runsDir = join(tmpDir, ".hivekit", "runs");
  const entries = readdirSync(runsDir).filter(e => e !== "index.md" && !e.startsWith("."));
  return entries.length > 0 ? join(runsDir, entries[entries.length - 1]) : null;
}

// ── Tests ──────────────────────────────────────────────────────────

test("plan objection becomes round-1 generator feedback", async () => {
  setupTmpDir();
  setArgv();
  adviseImpl = async (checkpoint) => {
    if (checkpoint === "plan") return { ok: false, note: "OBJECTION\nPlan misses auth constraints" };
    return { ok: true, note: "ok" };
  };
  evaluatorResults = [
    { scores: [{ criterion: "test", score: 90 }], status: "passed", reason: "meets_threshold", passed: true, feedback: "", report: "ok" },
  ];
  generatorFeedbacks = [];

  const outcome = await main();

  // Generator should have received the plan objection as feedback
  assert.ok(generatorFeedbacks[0]?.includes("Advisor objection to the plan"),
    `Expected plan objection in generator feedback, got: ${generatorFeedbacks[0]}`);
  assert.ok(generatorFeedbacks[0]?.includes("Plan misses auth constraints"));

  // advisor-plan.md should exist
  const runDir = findRunDir();
  assert.ok(existsSync(join(runDir, "advisor-plan.md")), "advisor-plan.md should be written");

  rmSync(tmpDir, { recursive: true, force: true });
});

test("done objection with rounds left triggers another round", async () => {
  setupTmpDir();
  setArgv();
  let doneCallCount = 0;
  adviseImpl = async (checkpoint) => {
    if (checkpoint === "done") {
      doneCallCount++;
      // First done check: objection. Second: ok
      return doneCallCount === 1
        ? { ok: false, note: "OBJECTION\nTests were skipped" }
        : { ok: true, note: "verified" };
    }
    return { ok: true, note: "ok" };
  };
  evaluatorResults = [
    { scores: [{ criterion: "test", score: 90 }], status: "passed", reason: "meets_threshold", passed: true, feedback: "", report: "ok" },
    { scores: [{ criterion: "test", score: 95 }], status: "passed", reason: "meets_threshold", passed: true, feedback: "", report: "better" },
  ];
  generatorFeedbacks = [];

  const outcome = await main();

  // Should have run 2 generator rounds (objection on first pass → retry)
  assert.equal(generatorFeedbacks.length, 2);
  assert.ok(generatorFeedbacks[1]?.includes("advisor found skipped"),
    `Expected advisor feedback in round 2, got: ${generatorFeedbacks[1]}`);
  assert.equal(outcome, "passed");

  const runDir = findRunDir();
  assert.ok(existsSync(join(runDir, "advisor-done-r1.md")));

  rmSync(tmpDir, { recursive: true, force: true });
});

test("done objection on last round fails through outcome model (exit 2)", async () => {
  setupTmpDir();
  setArgv();
  adviseImpl = async (checkpoint) => {
    if (checkpoint === "done") return { ok: false, note: "OBJECTION\nCritical tests missing" };
    return { ok: true, note: "ok" };
  };
  // All 3 rounds pass but advisor objects every time
  evaluatorResults = [
    { scores: [{ criterion: "test", score: 90 }], status: "passed", reason: "meets_threshold", passed: true, feedback: "", report: "ok" },
    { scores: [{ criterion: "test", score: 90 }], status: "passed", reason: "meets_threshold", passed: true, feedback: "", report: "ok" },
    { scores: [{ criterion: "test", score: 90 }], status: "passed", reason: "meets_threshold", passed: true, feedback: "", report: "ok" },
  ];
  generatorFeedbacks = [];

  const outcome = await main();

  assert.equal(outcome, "failed", "Advisor objection on last round must produce 'failed' outcome");

  // result.json should contain the error
  const runDir = findRunDir();
  const result = JSON.parse(readFileSync(join(runDir, "result.json"), "utf-8"));
  assert.ok(result.error?.includes("Advisor objection"), `Expected advisor objection in error, got: ${result.error}`);
  assert.equal(result.exitCode, 2);

  rmSync(tmpDir, { recursive: true, force: true });
});

test("advisor unavailable: the outcome stands, and result, report, index and ledger say the final check did not run", async () => {
  setupTmpDir();
  setArgv();
  const reason = "Reached maximum number of turns (15)";
  adviseImpl = async () => ({ ok: true, note: `advisor unavailable: ${reason}`, notRun: reason });
  ledgerLines = [];
  evaluatorResults = [
    { scores: [{ criterion: "test", score: 90 }], status: "passed", reason: "meets_threshold", passed: true, feedback: "", report: "ok" },
  ];
  generatorFeedbacks = [];

  const outcome = await main();

  assert.equal(outcome, "passed", "Advisor unavailable must not block a pass");
  // Generator feedback should NOT contain objection text
  assert.ok(!generatorFeedbacks[0]?.includes("Advisor objection"),
    "No objection feedback when advisor is unavailable");
  const line = `PASSED, final check not run (${reason})`;
  const result = JSON.parse(readFileSync(join(findRunDir(), "result.json"), "utf-8"));
  assert.equal(result.result, line);
  assert.deepEqual(result.finalCheck, { ran: false, reason });
  assert.equal(result.outcome, "passed", "callers switch on outcome; it keeps its known values");
  assert.ok(readFileSync(join(findRunDir(), "report.md"), "utf-8").includes(`# HIVEKIT RESULT: ${line}\n`));
  assert.ok(readFileSync(join(tmpDir, ".hivekit", "runs", "index.md"), "utf-8").includes(`final check not run (${reason})`));
  const entries = ledgerLines.filter((l) => l.label === "final-check");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].result, line);

  rmSync(tmpDir, { recursive: true, force: true });
});

test("a final check that ran leaves a plain PASSED, also when an earlier round's check did not run", async () => {
  setupTmpDir();
  setArgv();
  let done = 0;
  adviseImpl = async (checkpoint) => {
    if (checkpoint !== "done") return { ok: true, note: "advisor unavailable: x", notRun: "x" };
    return ++done === 1 ? { ok: false, note: "OBJECTION\nnot committed" } : { ok: true, note: "OK" };
  };
  const pass = { scores: [{ criterion: "test", score: 90 }], status: "passed", reason: "meets_threshold", passed: true, feedback: "", report: "ok" };
  evaluatorResults = [pass, pass];
  ledgerLines = [];

  assert.equal(await main(), "passed");
  const result = JSON.parse(readFileSync(join(findRunDir(), "result.json"), "utf-8"));
  assert.equal(result.result, "PASSED");
  assert.equal("finalCheck" in result, false);
  assert.equal(ledgerLines.filter((l) => l.label === "final-check").length, 0);

  rmSync(tmpDir, { recursive: true, force: true });
});

test("HIVEKIT_ADVISOR=0 skips all advisor and jev calls", async () => {
  setupTmpDir();
  setArgv();
  process.env.HIVEKIT_ADVISOR = "0";
  adviseImpl = async () => { throw new Error("advise should not be called"); };
  jevYesNoImpl = async () => { throw new Error("jevYesNo should not be called"); };
  evaluatorResults = [
    { scores: [{ criterion: "test", score: 90 }], status: "passed", reason: "meets_threshold", passed: true, feedback: "", report: "ok" },
  ];

  const outcome = await main();

  assert.equal(outcome, "passed");
  delete process.env.HIVEKIT_ADVISOR;
  const result = JSON.parse(readFileSync(join(findRunDir(), "result.json"), "utf-8"));
  assert.equal(result.result, "PASSED, final check not run (switched off with HIVEKIT_ADVISOR=0)");

  rmSync(tmpDir, { recursive: true, force: true });
});

test("review mode skips all advisor and jev calls", async () => {
  setupTmpDir();
  setArgv("review");
  adviseImpl = async () => { throw new Error("advise should not be called in review mode"); };
  jevYesNoImpl = async () => { throw new Error("jevYesNo should not be called in review mode"); };
  evaluatorResults = [
    { scores: [{ criterion: "test", score: 90 }], status: "passed", reason: "meets_threshold", passed: true, feedback: "", report: "review done" },
  ];

  const outcome = await main();

  assert.equal(outcome, "review_completed");

  rmSync(tmpDir, { recursive: true, force: true });
});

for (const [name, erroredDims] of [["one", ["bugs"]], ["two of three", ["bugs", "security"]]]) {
  test(`review mode: ${name} FAILED-TO-REVIEW dimension(s) -> errored, exit 4, failedToReview`, async () => {
    setupTmpDir();
    setArgv("review");
    evaluatorResults = [
      { scores: [{ criterion: "test", score: 90 }], status: "passed", reason: "meets_threshold", passed: true, feedback: "", report: "review done" },
    ];
    generatorFindings = ["architecture", "bugs", "security"].map((dimension) => ({
      dimension, agent: `Agent: ${dimension}`, runId: "r", findings: [],
      ...(erroredDims.includes(dimension) ? { error: "findings unreadable: ENOENT" } : {}),
    }));
    try {
      const outcome = await main();
      assert.equal(outcome, "errored");
      const result = JSON.parse(readFileSync(join(findRunDir(), "result.json"), "utf-8"));
      assert.equal(result.exitCode, 4);
      assert.equal(result.outcome, "errored");
      assert.deepEqual(result.failedToReview,
        erroredDims.map((dimension) => ({ dimension, error: "findings unreadable: ENOENT" })));
    } finally {
      generatorFindings = undefined;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
}

test("stuck: jev true/null escalates to advisor; jev false skips", async () => {
  setupTmpDir();
  setArgv();

  let stuckAdvised = false;
  adviseImpl = async (checkpoint) => {
    if (checkpoint === "stuck") {
      stuckAdvised = true;
      return { ok: true, note: "Try a different approach: use X instead of Y" };
    }
    return { ok: true, note: "ok" };
  };

  // jev returns true (same failure) → should escalate to advisor
  jevYesNoImpl = async () => true;

  evaluatorResults = [
    { scores: [{ criterion: "test", score: 40 }], status: "failed", reason: "below_threshold", passed: false, feedback: "Build error in auth.ts", report: "fail" },
    { scores: [{ criterion: "test", score: 45 }], status: "failed", reason: "below_threshold", passed: false, feedback: "Build error in auth.ts", report: "fail" },
    { scores: [{ criterion: "test", score: 90 }], status: "passed", reason: "meets_threshold", passed: true, feedback: "", report: "ok" },
  ];
  generatorFeedbacks = [];

  const outcome = await main();

  assert.ok(stuckAdvised, "advise('stuck') should have been called when jev returns true");
  // Round 3 feedback should include advisor note
  assert.ok(generatorFeedbacks[2]?.includes("Advisor on the repeated failure"),
    `Expected stuck advisor feedback in round 3, got: ${generatorFeedbacks[2]}`);

  const runDir = findRunDir();
  assert.ok(existsSync(join(runDir, "advisor-stuck-r2.md")), "advisor-stuck-r2.md should exist");

  // Now test jev false → should NOT call advise("stuck")
  rmSync(tmpDir, { recursive: true, force: true });
  setupTmpDir();
  setArgv();
  stuckAdvised = false;
  jevYesNoImpl = async () => false; // different failure → skip advisor

  evaluatorResults = [
    { scores: [{ criterion: "test", score: 40 }], status: "failed", reason: "below_threshold", passed: false, feedback: "Build error", report: "fail" },
    { scores: [{ criterion: "test", score: 45 }], status: "failed", reason: "below_threshold", passed: false, feedback: "Different error", report: "fail" },
    { scores: [{ criterion: "test", score: 90 }], status: "passed", reason: "meets_threshold", passed: true, feedback: "", report: "ok" },
  ];
  generatorFeedbacks = [];

  await main();

  assert.ok(!stuckAdvised, "advise('stuck') should NOT be called when jev returns false");

  rmSync(tmpDir, { recursive: true, force: true });
});

test("--depth quick runs only the done check (no plan or stuck advisor calls)", async () => {
  setupTmpDir();
  process.argv = ["node", "index.js", "test task", "--mode", "build", "--depth", "quick", "--cwd", tmpDir];
  const calls = [];
  adviseImpl = async (checkpoint) => { calls.push(checkpoint); return { ok: true, note: "OK" }; };
  evaluatorResults = [
    { scores: [{ criterion: "test", score: 90 }], status: "passed", reason: "meets_threshold", passed: true, feedback: "", report: "ok" },
  ];
  generatorFeedbacks = [];

  await main();

  assert.deepEqual(calls, ["done"], `quick depth should only call the done check, got ${JSON.stringify(calls)}`);
  const runDir = findRunDir();
  assert.ok(!existsSync(join(runDir, "advisor-plan.md")), "no plan check at quick depth");
  assert.ok(existsSync(join(runDir, "advisor-done-r1.md")), "done check still runs at quick depth");
  rmSync(tmpDir, { recursive: true, force: true });
});

// ── Self-escalating tiers ──────────────────────────────────────────

const FAIL = (fb) => ({ scores: [{ criterion: "test", score: 40 }], status: "failed", reason: "below_threshold", passed: false, feedback: fb, report: "fail" });
const PASS = { scores: [{ criterion: "test", score: 90 }], status: "passed", reason: "meets_threshold", passed: true, feedback: "", report: "ok" };

test("tiers: round 1 builds on base, rounds after a rejection build on build-escalated", async () => {
  setupTmpDir();
  setArgv();
  adviseImpl = async () => ({ ok: true, note: "ok" });
  jevYesNoImpl = async () => false;
  evaluatorResults = [FAIL("a"), FAIL("b"), PASS];
  generatorTiers = [];
  try {
    await main();
    assert.deepEqual(generatorTiers, ["build", "build-escalated", "build-escalated"]);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("tiers: a round-1 plan objection still builds round 1 on the base tier", async () => {
  setupTmpDir();
  setArgv();
  adviseImpl = async (checkpoint) => (checkpoint === "plan" ? { ok: false, note: "OBJECTION\nbad plan" } : { ok: true, note: "ok" });
  evaluatorResults = [PASS];
  generatorTiers = [];
  try {
    await main();
    assert.deepEqual(generatorTiers, ["build"]);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("tiers: the stuck check escalates the advisor", async () => {
  setupTmpDir();
  setArgv();
  const stuckArgs = [];
  adviseImpl = async (...args) => {
    if (args[0] === "stuck") stuckArgs.push(args);
    return { ok: true, note: "ok" };
  };
  jevYesNoImpl = async () => true;
  evaluatorResults = [FAIL("same"), FAIL("same"), PASS];
  try {
    await main();
    assert.equal(stuckArgs.length, 1);
    assert.strictEqual(stuckArgs[0][4], true);
  } finally {
    jevYesNoImpl = async () => null;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

for (const [body, expected] of [
  ["Stakes: high", true],
  ["**Stakes:** high", true],
  ["stakes: HIGH", true],
  ["Stakes: normal", false],
  ["# Plan with no stakes line", false],
  ["- Stakes: high", true],
  ["Stakes: **high**", true],
  ["> Stakes: high", true],
  ["Stakes: highly unlikely", false],
  ["Stakes: high|normal", false],
]) {
  test(`tiers: done check escalate=${expected} for plan body ${JSON.stringify(body)}`, async () => {
    setupTmpDir();
    setArgv();
    let doneArg;
    adviseImpl = async (checkpoint, _cwd, _ctx, _runId, escalate) => {
      if (checkpoint === "done") doneArg = escalate;
      return { ok: true, note: "ok" };
    };
    evaluatorResults = [PASS];
    planBody = `# Plan\n\n${body}`;
    try {
      await main();
      assert.strictEqual(doneArg, expected);
    } finally {
      planBody = "# Test plan";
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
}

test("tiers: an intent-file Stakes line escalates the done check without the plan", async () => {
  setupTmpDir();
  writeFileSync(join(tmpDir, "HIVE.md"), "## Objective\nX\n\nStakes: high\n\n## Success Criteria\n- [auto] tests pass\n");
  process.argv = ["node", "index.js", "--intent", join(tmpDir, "HIVE.md"), "--mode", "build", "--cwd", tmpDir];
  let doneArg;
  adviseImpl = async (checkpoint, _cwd, _ctx, _runId, escalate) => {
    if (checkpoint === "done") doneArg = escalate;
    return { ok: true, note: "ok" };
  };
  evaluatorResults = [PASS];
  try {
    await main();
    assert.strictEqual(doneArg, true);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("tiers: an evaluator error does not escalate the next build", async () => {
  setupTmpDir();
  setArgv();
  const ERRORED = { scores: [], status: "errored", reason: "empty_output", passed: false, feedback: "evaluator produced no output", report: "" };
  adviseImpl = async () => ({ ok: true, note: "ok" });
  evaluatorResults = [ERRORED, PASS];
  generatorTiers = [];
  try {
    await main();
    assert.deepEqual(generatorTiers, ["build", "build"]);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
