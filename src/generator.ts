import { readFile, mkdir, writeFile, rm } from "fs/promises";
import { existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { runAgent, fillTemplate, loadPrinciples, TIERS } from "./sdk-utils.js";
import type { Tier } from "./sdk-utils.js";
import { resolveTurnLimits } from "./turns.js";
import { toolsFor } from "./trust.js";
import { agentBudget } from "./registry.js";
import { treeFingerprint } from "./paths.js";
import { assignCoverage, coverageSection, finishCoverage, mayFindNothing } from "./coverage.js";
import type {
  RunContext,
  GeneratorOutput,
  Depth,
  DimensionFindings,
} from "./types.js";

/** Review dimensions scaled by depth */
const REVIEW_DIMENSIONS: Record<Depth, string[]> = {
  quick: ["architecture", "bugs", "security"],
  standard: ["architecture", "bugs", "security", "performance", "ux"],
  deep: [
    "architecture",
    "bugs",
    "security",
    "performance",
    "ux",
    "platform",
    "consistency",
  ],
};

const __dirname = dirname(fileURLToPath(import.meta.url));
const HARNESS_ROOT = join(__dirname, "..");

const DIMENSION_DESCRIPTIONS: Record<string, string> = {
  architecture:
    "Module boundaries, design patterns, dependency management. Look for circular dependencies, god objects, leaky abstractions.",
  bugs:
    "Logic errors, null safety, race conditions, off-by-one, unhandled edge cases, memory leaks, retain cycles.",
  security:
    "OWASP top 10, injection vulnerabilities, auth/authz gaps, data exposure, insecure storage, hardcoded secrets.",
  performance:
    "N+1 queries, unnecessary re-renders, expensive computations in hot paths, memory allocation, caching opportunities.",
  ux:
    "Accessibility, responsive design, error states, loading states, empty states, user-facing string quality.",
  platform:
    "Platform-specific: Swift concurrency, @MainActor, SwiftUI lifecycle, Core Data threads (iOS). SSR/CSR, hydration, bundle size (web).",
  consistency:
    "Cross-module naming conventions, error handling patterns, logging practices, API contracts, code style uniformity.",
};

// ── Review mode: parallel agents per dimension ──────────────────────

// Read once per phase; logs why the fan-out is below the default of 3.
function logBudget(): number {
  const { budget, reason } = agentBudget();
  console.log(`[generator] agent budget: ${budget}${budget < 3 && reason ? ` (reduced: ${reason})` : ""}`);
  return budget;
}

/** Whole text → first ```json fence → first `{` … last `}`; undefined when nothing parses. */
function extractJson(text: string): string | undefined {
  const t = (text ?? "").trim();
  const fence = t.match(/```json\s*([\s\S]*?)```/i)?.[1];
  const braces = t.indexOf("{") >= 0 && t.lastIndexOf("}") > t.indexOf("{") ? t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1) : undefined;
  return [t, fence, braces].find((c) => {
    if (!c) return false;
    try { JSON.parse(c); return true; } catch { return false; }
  });
}

async function runReviewGenerators(
  ctx: RunContext,
  template: string
): Promise<DimensionFindings[]> {
  const { config, runId, runDir } = ctx;
  const planPath = join(runDir, "plan.md");
  const findingsDir = join(runDir, "findings");
  await mkdir(findingsDir, { recursive: true });

  const dimensions = REVIEW_DIMENSIONS[config.depth];
  if (ctx.coverage) ctx.coverage = await assignCoverage(ctx.coverage, dimensions, runDir);
  const principles = await loadPrinciples();
  console.log(
    `[generator] Launching ${dimensions.length} review agents in parallel...`
  );

  async function runOneDimension(dim: string): Promise<DimensionFindings> {
    const findingsPath = join(findingsDir, `${dim}.json`);
    const prompt = fillTemplate(template, {
      changedFiles: coverageSection(ctx.coverage, runDir, "reviewer"), // first: it carries {{dimension}} itself
      dimension: dim,
      dimensionDescription: DIMENSION_DESCRIPTIONS[dim] ?? dim,
      dimensionFocus: `Focus on ${dim} aspects of the codebase.`,
      planPath,
      findingsPath,
      agentName: `Agent: ${dim}`,
      runId,
      principles,
    });

    console.log(`  [${dim}] started`);

    let returned = "";
    try {
      const out = await runAgent({
        prompt,
        ...TIERS.review,
        label: `review-${dim}`,
        cwd: config.cwd,
        mode: "review",
        allowedTools: toolsFor("review", ["Read", "Glob", "Grep", "Bash", "Write"]),
        permissionMode: "acceptEdits",
        maxTurns: resolveTurnLimits(config).review,
        phase: "review",
        runId,
      });
      returned = out.result;
      console.log(`  [${dim}] complete`);
    } catch (err) {
      console.error(
        `  [${dim}] ERROR: ${err instanceof Error ? err.message : err}`
      );
    }

    // Read-only agents return the findings JSON instead of writing it; the orchestrator saves it. Unparseable
    // text still lands in readFindings as FAILED-TO-REVIEW (fail closed).
    const json = existsSync(findingsPath) ? undefined : extractJson(returned);
    if (json) await writeFile(findingsPath, json, "utf-8");

    const result = await readFindings(findingsPath, dim, runId);
    if (result.error) console.error(`  [${dim}] FAILED-TO-REVIEW: ${result.error}`);
    return result;
  }

  // Batch to avoid rate-limit errors and memory pressure from too many simultaneous agents
  const budget = logBudget();
  const results: DimensionFindings[] = [];
  for (let b = 0; b < dimensions.length; b += budget) {
    const batch = dimensions.slice(b, b + budget);
    const batchResults = await Promise.all(batch.map(runOneDimension));
    results.push(...batchResults);
  }
  const emptyCount = results.filter((r, i) => !r.error && r.findings.length === 0 && !mayFindNothing(ctx.coverage, r, dimensions[i]!, config.cwd)).length;
  if (emptyCount > 0) {
    console.warn(`[generator] WARNING: ${emptyCount}/${results.length} review agents returned empty findings`);
  }
  if (emptyCount > results.length / 2) {
    throw new Error(`Majority of review agents failed (${emptyCount}/${results.length} empty) — aborting`);
  }
  return results;
}

// ── Build mode: single long-running agent ───────────────────────────

async function runBuildGenerator(
  tier: Tier,
  ctx: RunContext,
  template: string
): Promise<void> {
  const { config, runDir } = ctx;
  const planPath = join(runDir, "plan.md");
  const progressPath = join(runDir, "progress.md");

  let prompt = fillTemplate(template, {
    planPath,
    progressPath,
    harnessRoot: HARNESS_ROOT,
    principles: await loadPrinciples(),
  });

  // Scope to a specific sprint if requested
  if (config.sprint) {
    prompt = `IMPORTANT: Only implement **Sprint ${config.sprint}** from the plan. Do NOT work on other sprints. Read the plan, find Sprint ${config.sprint}, and implement only that sprint's tasks.\n\n${prompt}`;
    console.log(`[generator] Starting build agent (Sprint ${config.sprint} only)...`);
  } else {
    console.log("[generator] Starting build agent...");
  }

  const { durationMs } = await runAgent({
    prompt,
    ...tier,
    label: "generator",
    cwd: config.cwd,
    allowedTools: ["Read", "Write", "Edit", "Glob", "Grep", "Bash"],
    permissionMode: "acceptEdits",
    maxTurns: resolveTurnLimits(config).generator,
    phase: "generator",
    runId: ctx.runId,
    onProgress: () => process.stdout.write("."),
  });

  console.log(`\n[generator] Build complete (${Math.round(durationMs / 1000)}s)`);
}

// ── Improve mode: 1-3 parallel agents ───────────────────────────────

async function runImproveGenerators(
  tier: Tier,
  ctx: RunContext,
  template: string
): Promise<void> {
  const { config, runDir } = ctx;
  const planPath = join(runDir, "plan.md");
  const planContent = await readFile(planPath, "utf-8");

  // Split plan into sections for parallel agents
  const sections = planContent
    .split(/^###?\s+/m)
    .filter((s) => s.trim().length > 0);

  const agentCount = Math.min(logBudget(), Math.max(1, Math.ceil(sections.length / 4)));
  const principles = await loadPrinciples();
  console.log(`[generator] Launching ${agentCount} improvement agent(s)...`);

  // Round-robin assignment
  const assignments: string[][] = Array.from({ length: agentCount }, () => []);
  sections.forEach((section, i) => {
    assignments[i % agentCount].push(section.trim());
  });

  // Each round starts with no notes: a note left by an earlier round must not count as this round's progress.
  await Promise.all(Array.from({ length: agentCount }, (_, i) => rm(join(runDir, `progress-${i + 1}.md`), { force: true })));
  const before = await treeFingerprint(config.cwd);
  const tasks = assignments.map(async (assigned, i) => {
    const progressPath = join(runDir, `progress-${i + 1}.md`);
    const assignment = `You are improvement agent ${i + 1} of ${agentCount}. Your assigned improvements:\n\n${assigned.join("\n\n---\n\n")}`;

    const prompt = fillTemplate(template, {
      assignment,
      planPath,
      progressPath,
      harnessRoot: HARNESS_ROOT,
      principles,
    });

    console.log(`  [improve-${i + 1}] started`);

    try {
      await runAgent({
        prompt,
        ...tier,
        label: `improve-${i + 1}`,
        cwd: config.cwd,
        allowedTools: ["Read", "Write", "Edit", "Glob", "Grep", "Bash"],
        permissionMode: "acceptEdits",
        maxTurns: resolveTurnLimits(config).generator,
        phase: "generator",
        runId: ctx.runId,
      });
      console.log(`  [improve-${i + 1}] complete`);
    } catch (err) {
      console.error(
        `  [improve-${i + 1}] ERROR: ${err instanceof Error ? err.message : err}`
      );
    }
  });

  await Promise.all(tasks);

  // Merge individual progress files
  const merged: string[] = [];
  for (let i = 0; i < agentCount; i++) {
    try {
      const content = await readFile(join(runDir, `progress-${i + 1}.md`), "utf-8");
      merged.push(`# Agent ${i + 1}\n\n${content}`);
    } catch {
      merged.push(`# Agent ${i + 1}\n\n_No progress recorded._`);
    }
  }
  const after = await treeFingerprint(config.cwd);
  const treeChanged = before !== undefined && after !== undefined && before !== after;
  const warning = checkImproveFailures(merged, agentCount, treeChanged);
  // The warning goes into progress.md too, so the evaluator and the report see it, not only the console.
  if (warning) merged.unshift(`> **HiveKit warning:** ${warning}`);
  await writeFile(join(runDir, "progress.md"), merged.join("\n\n---\n\n"), "utf-8");

  console.log("[generator] All improvement agents complete");
}

/**
 * Coerce whatever a review agent wrote into DimensionFindings. Agents sometimes write a bare array
 * instead of { findings: [...] }; reading `.findings.length` on that crashed the whole run after every
 * specialist had finished. A bare array becomes the findings list; any other shape becomes an empty
 * dimension flagged with `error` (FAILED-TO-REVIEW) instead of an exception.
 */
export function normalizeFindings(parsed: unknown, dim: string, runId: string): DimensionFindings {
  const empty = { dimension: dim, agent: `Agent: ${dim}`, runId, findings: [] } as DimensionFindings;
  if (Array.isArray(parsed)) return { ...empty, findings: parsed } as DimensionFindings;
  if (parsed && typeof parsed === "object" && Array.isArray((parsed as { findings?: unknown }).findings)) {
    // Only hivekit sets `error`: an agent-written key must not flag a valid file as FAILED-TO-REVIEW.
    const { error: _agentError, ...rest } = parsed as Record<string, unknown>;
    return { ...empty, ...rest } as DimensionFindings;
  }
  console.warn(`  [${dim}] findings file has an unexpected shape — FAILED-TO-REVIEW`);
  return { ...empty, error: "findings file has an unexpected shape" };
}

/** Read the findings file a review agent wrote; an unreadable file is FAILED-TO-REVIEW, not "0 findings". */
export async function readFindings(findingsPath: string, dim: string, runId: string): Promise<DimensionFindings> {
  try {
    const raw = await readFile(findingsPath, "utf-8");
    return normalizeFindings(JSON.parse(raw), dim, runId);
  } catch (err) {
    return {
      dimension: dim,
      agent: `Agent: ${dim}`,
      runId,
      findings: [],
      error: `findings unreadable: ${err instanceof Error ? err.message : err}`,
    } as DimensionFindings;
  }
}

/**
 * Throw if a majority of improve agents produced no meaningful progress.
 *
 * A missing progress file is only evidence of "no progress" when the code did not change either: agents that edit
 * the target but cannot (or forget to) write their note must not abort finished work. When the working tree changed,
 * the run continues to the evaluator, which judges the actual diff.
 */
export function checkImproveFailures(merged: string[], agentCount: number, treeChanged = false): string | undefined {
  const failedCount = merged.filter(m => m.includes("_No progress recorded._")).length;
  if (failedCount <= agentCount / 2) return undefined;
  if (treeChanged) {
    const warning = `${failedCount}/${agentCount} improve agent(s) wrote no progress note, but the working tree changed — continuing to evaluation; judge the diff, not the notes.`;
    console.warn(`[generator] ${warning}`);
    return warning;
  }
  throw new Error(`Majority of improve agents failed (${failedCount}/${agentCount} produced no progress and the working tree is unchanged) — aborting`);
}

// ── Entry point ─────────────────────────────────────────────────────

export async function runGenerator(
  ctx: RunContext,
  evaluatorFeedback?: string,
  tier: Tier = TIERS.build
): Promise<GeneratorOutput> {
  const { config } = ctx;

  let template = await readFile(
    join(__dirname, "prompts", `generator-${config.mode}.md`),
    "utf-8"
  );

  if (evaluatorFeedback) {
    template = `## Previous Evaluation Feedback\n\nThe evaluator found issues. Address these:\n\n${evaluatorFeedback}\n\n---\n\n${template}`;
  }

  switch (config.mode) {
    case "review": {
      const findings = await runReviewGenerators(ctx, template);
      const coverage = ctx.coverage && await finishCoverage(ctx.coverage, findings, config.cwd, ctx.runDir);
      return { mode: "review", findings, coverage };
    }
    case "build": {
      await runBuildGenerator(tier, ctx, template);
      return { mode: "build", progressPath: join(ctx.runDir, "progress.md") };
    }
    case "improve": {
      await runImproveGenerators(tier, ctx, template);
      return { mode: "improve", progressPath: join(ctx.runDir, "progress.md") };
    }
  }
}
