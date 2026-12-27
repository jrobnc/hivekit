import { readFile, appendFile, mkdir } from "fs/promises";
import { homedir } from "os";
import { join, dirname } from "path";
import { runAgent, TIERS, LEDGER, positiveNumber } from "./sdk-utils.js";
import { toolsFor } from "./trust.js";
import { ADVISOR_OFF } from "./outcome.js";
import type { Mode } from "./types.js";

// ── Jev: cheap yes/no forks ─────────────────────────────────────────
// TypeSafe System One answers structured questions in well under a second at
// $0.042/MTok input (output free). Sharp answers stay in code; split answers,
// or no key, return null and the caller escalates to a model.
//
// Jev is a third-party service, so it is opt-in (HIVEKIT_JEV=1), the text is
// masked and capped before it leaves, and spend is capped per key via the ledger.

const JEV_URL = "https://api.typesafe.ai/v1/systemone";
const JEV_MODEL = process.env.JEV_MODEL ?? "jev-1.13.0"; // pinned: jev-latest drifts
const JEV_USD_PER_INPUT_TOKEN = 0.042 / 1_000_000; // output tokens are free
const JEV_BUDGET_USD = positiveNumber(process.env.HIVEKIT_JEV_BUDGET) ?? 25; // invalid -> default, never NaN
const JEV_MAX_CHARS = 4000;

/** Masks email addresses and phone numbers and caps length; comparing failures never needs them. */
export function maskForJev(text: string): string {
  // ponytail: the phone pattern also eats long digit runs such as dates; harmless for "same failure?"
  return text
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[email]")
    .replace(/\+?\d[\d\s().-]{7,}\d/g, "[phone]")
    .slice(0, JEV_MAX_CHARS);
}

async function jevSpentUsd(): Promise<number> {
  try {
    const raw = await readFile(LEDGER, "utf-8");
    let usd = 0;
    for (const line of raw.split("\n")) {
      if (!line.includes('"label":"jev"')) continue;
      usd += JSON.parse(line).usd ?? 0;
    }
    return usd;
  } catch {
    return 0;
  }
}

async function jevKey(): Promise<string | null> {
  if (process.env.JEV_API_KEY) return process.env.JEV_API_KEY;
  try {
    const raw = await readFile(join(homedir(), ".config", "jev", "credentials"), "utf-8");
    return raw.match(/JEV_API_KEY\s*=\s*["']?([^\s"']+)/)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** true / false when Jev is sharp (>= 0.8 / <= 0.2); null when split or unavailable. */
export async function jevYesNo(state: string, question: string): Promise<boolean | null> {
  if (process.env.HIVEKIT_JEV !== "1") return null;
  const key = await jevKey();
  if (!key) return null;
  if ((await jevSpentUsd()) >= JEV_BUDGET_USD) {
    console.warn(`[jev] budget $${JEV_BUDGET_USD} reached (ledger); escalating instead`);
    return null;
  }
  try {
    const r = await fetch(JEV_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        state: maskForJev(state),
        model: JEV_MODEL,
        questions: { q: { type: "noul", instructions: question } },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) return null;
    const d = await r.json();
    const tok = Number(d?.usage?.input_tokens ?? 0);
    await mkdir(dirname(LEDGER), { recursive: true });
    await appendFile(
      LEDGER,
      JSON.stringify({ ts: new Date().toISOString(), label: "jev", model: JEV_MODEL, usd: tok * JEV_USD_PER_INPUT_TOKEN, tokens: tok }) + "\n",
      "utf-8"
    );
    const p = d?.answers?.q?.noul;
    if (typeof p !== "number") return null;
    return p >= 0.8 ? true : p <= 0.2 ? false : null;
  } catch {
    return null;
  }
}

// ── Advisor: frontier model at three checkpoints, never writes code ──────────

export type Checkpoint = "plan" | "stuck" | "done";

const ASKS: Record<Checkpoint, string> = {
  plan: "A plan is about to be executed. Is it the right call for the objective? Look for a wrong approach, a missed constraint, or scope creep.",
  stuck: "The evaluator failure has come back. Is the generator going in circles? Name the root cause and the one change that breaks the loop.",
  done: "The evaluator just passed this work. Was anything skipped, faked, or left unverified? Check the actual diff (git diff), not the report's claims.",
};

export interface Advice {
  ok: boolean;
  note: string;
  /** Why there was no check at all; `ok` is true then, but nothing was looked at. */
  notRun?: string;
}

/**
 * The verdict in an advisor's reply. It is asked for exactly OK or OBJECTION on the first line, but often writes a
 * sentence first or puts markup around it. Approval is read strictly and objection broadly:
 * 1. a line that is only OBJECTION objects, whatever stands before or after it;
 * 2. so does OBJECTION where a line or sentence opens, unless that clause withdraws it ("none", "from round 1 is fixed");
 * 3. any other unexplained mention of an objection leaves no verdict, unless the first line is just OK;
 * 4. OK approves only alone on its line, or as its own sentence at the end of one ("Tests: OK" approves nothing).
 * Everything else is "none": nothing recognisable was judged, and the caller must not report it as a check.
 */
export function advisorVerdict(reply: string): "ok" | "objection" | "none" {
  const lines = reply.replace(/[*_`#>"“”[\]]/g, "").split("\n").map((l) => l.trim()).filter(Boolean);
  const alone = (word: string) => new RegExp(`^\\W*(?:(?:my|the|final)\\s+)*(?:verdict(?:\\s+is)?\\W*)?${word}\\W*$`, "i");
  if (lines.some((l) => alone("objection").test(l))) return "objection";
  const okFirst = /^\W*ok\W*$/i.test(lines[0] ?? "");

  // Withdrawn only by a plain statement that it is: "is now fixed", "considered". "hasn't been addressed", "only partly
  // fixed" and "the retry test was dropped" keep it standing. An objection that opens the reply is never withdrawn this way.
  const isNothing = /^\W*(?:none|no|nil|n\/a|fixed|resolved|considered|dropped|withdrawn|addressed)(?:\s+(?:found|remaining|left|raised))?\s*(?:[.;!)–—]|-\s|$)/i;
  const isSettled = /^(?:\s+(?:considered|dropped|withdrawn|resolved|fixed|addressed)\b|[^.;:]*\b(?:is|are|was|were|has been|have been)\s+(?:(?:now|all|both|already)\s+)*(?:fixed|resolved|withdrawn|addressed)\s*(?:[.,;:)]|in\b|by\b|$))/i;
  let unexplained = false;
  for (const [n, line] of lines.entries()) {
    for (const m of line.matchAll(/\bobjections?\b/gi)) {
      // A bounded look around the word keeps a very long line cheap; the "x" stops a cut from looking like a line start.
      const before = (m.index > 60 ? "x" : "") + line.slice(Math.max(0, m.index - 60), m.index);
      let rest = line.slice(m.index + m[0].length).slice(0, 300);
      if (/^\s*:?$/.test(rest)) rest += ` ${(lines[n + 1] ?? "").slice(0, 60)}`; // "Objections:" with "- none" below it
      const reason = /^\s*(?:[:.,\-–—]|$)/.test(rest);
      if (/\b(?:no|any|without)\s+$/i.test(before) || isNothing.test(rest) || ((n > 0 || before.trim()) && !/^\s*[:–—-]/.test(rest) && isSettled.test(rest))) continue;
      const opens = /(?:^[^\p{L}\d]*(?:\d+[.)]\s*)?|[.!?:;,(|–—]\s*|\s-\s+)(?:(?:my|the|final)\s+)*(?:verdict(?:\s+is)?[^\p{L}\d]*)?$/iu.test(before);
      const capitals = m[0] === m[0].toUpperCase();
      if (opens && (reason || (!okFirst && (capitals || (n === 0 && !before.trim()))))) return "objection";
      unexplained = true;
    }
  }
  if (okFirst) return "ok";
  return !unexplained && lines.some((l) => !l.endsWith("?") && (alone("ok").test(l) || /[.!?]\s+OK\W*$/.test(l))) ? "ok" : "none";
}

/** One of a few fixed reasons, never the raw message: it goes into the result line and the ledger. */
function whyNotRun(message: string): string {
  if (/maximum number of turns|max_turns/i.test(message)) return "turn limit reached";
  if (/usage limit|(?:reached|hit) your .*limit|rate.?limit|→ 429:/i.test(message)) return "usage limit reached";
  return "advisor call failed";
}

export async function advise(checkpoint: Checkpoint, cwd: string, context: string, runId: string, escalate = false, mode: Mode = "build", instructionNotice = ""): Promise<Advice> {
  if (process.env.HIVEKIT_ADVISOR === "0") return { ok: true, note: "advisor off", notRun: ADVISOR_OFF };
  try {
    const { result } = await runAgent({
      ...(escalate ? TIERS.adviseEscalated : TIERS.advise), // escalated tier is chosen by the loop (index.ts), never here
      label: `advisor-${checkpoint}${escalate ? "-escalated" : ""}`,
      runId,
      phase: "advisor",
      cwd,
      mode,
      ...(instructionNotice && { projectFiles: false }),
      allowedTools: toolsFor(mode, ["Read", "Glob", "Grep", "Bash"]),
      maxTurns: 15,
      prompt: `You are a silent advisor on a Planner -> Generator -> Evaluator run. ${ASKS[checkpoint]}

You never write or edit files. Speak only if something is actually wrong.
First line: exactly OK or OBJECTION. Then at most five short lines of reasons.

${context}${instructionNotice && `\n\n${instructionNotice}`}`,
    });
    const verdict = advisorVerdict(result);
    if (verdict === "none") return { ok: true, note: result.trim() || "advisor gave an empty reply", notRun: "advisor gave no verdict" };
    return { ok: verdict === "ok", note: result.trim() };
  } catch (err) {
    // An unavailable advisor must not sink the run; say so and carry on.
    const why = err instanceof Error ? err.message : String(err);
    // A reply that was cut off is thrown with its text; an objection in it still counts.
    if (advisorVerdict(why) === "objection") return { ok: false, note: why };
    return { ok: true, note: `advisor unavailable: ${why}`, notRun: whyNotRun(why) };
  }
}
