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
 * sentence first or puts markup around it. Read line by line; a word counts only where a line or a sentence opens:
 * 1. a first line that is just OK settles it, whatever later lines discuss;
 * 2. OBJECTION, in capitals or followed by punctuation, objects, unless the clause ends there with "none" or the like;
 * 3. OK approves when nothing or punctuation other than a comma follows ("OK, let me check" is not a verdict).
 * Everything else is "none": nothing recognisable was judged, and the caller must not report it as a check.
 */
export function advisorVerdict(reply: string): "ok" | "objection" | "none" {
  const lines = reply.replace(/[*_`#>"“”[\]]/g, "").split("\n").map((l) => l.trim()).filter(Boolean);
  if (/^\W*ok\W*$/i.test(lines[0] ?? "")) return "ok";
  // The text after each place where a verdict can stand: the line's start, or after a sentence end, dash, comma or bracket.
  const after = (word: string, flags: string) => lines.flatMap((l) =>
    [...l.matchAll(new RegExp(`(?:^[^\\p{L}\\d]*(?:\\d+[.)]\\s*)?|[.!?:;,(|–—]\\s*|\\s-\\s+)(?:(?:my|the|final)\\s+)*(?:verdict(?:\\s+is)?[^\\p{L}\\d]*)?(${word})\\b(.*)`, flags))]
      .map((m) => ({ word: m[1], rest: m[2] })));
  const dismissed = /^\W*(?:none|no|nil|n\/a|resolved|considered|dropped|withdrawn)\s*(?:[.,;!)]|$)/i;
  const objects = after("OBJECTION", "giu").some(({ word, rest }) =>
    !dismissed.test(rest) && (word === "OBJECTION" || /^\s*(?:[:.\-–—]|$)/.test(rest)));
  if (objects) return "objection";
  return after("OK", "giu").some(({ word, rest }) => (word === "OK" ? /^\s*(?:[:.;!)|\-–—]|$)/ : /^\W*$/).test(rest)) ? "ok" : "none";
}

/** One of a few fixed reasons, never the raw message: it goes into the result line and the ledger. */
function whyNotRun(message: string): string {
  if (/maximum number of turns|max_turns/i.test(message)) return "turn limit reached";
  if (/usage limit|(?:reached|hit) your .*limit|rate.?limit/i.test(message)) return "usage limit reached";
  return "advisor call failed";
}

export async function advise(checkpoint: Checkpoint, cwd: string, context: string, runId: string, escalate = false, mode: Mode = "build"): Promise<Advice> {
  if (process.env.HIVEKIT_ADVISOR === "0") return { ok: true, note: "advisor off", notRun: ADVISOR_OFF };
  try {
    const { result } = await runAgent({
      ...(escalate ? TIERS.adviseEscalated : TIERS.advise), // escalated tier is chosen by the loop (index.ts), never here
      label: `advisor-${checkpoint}${escalate ? "-escalated" : ""}`,
      runId,
      phase: "advisor",
      cwd,
      mode,
      allowedTools: toolsFor(mode, ["Read", "Glob", "Grep", "Bash"]),
      maxTurns: 15,
      prompt: `You are a silent advisor on a Planner -> Generator -> Evaluator run. ${ASKS[checkpoint]}

You never write or edit files. Speak only if something is actually wrong.
First line: exactly OK or OBJECTION. Then at most five short lines of reasons.

${context}`,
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
