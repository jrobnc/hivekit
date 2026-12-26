import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// Isolate HOME before any import: the ledger path is fixed at module load.
const home = mkdtempSync(join(tmpdir(), "hivekit-home-"));
process.env.HOME = home;
const { jevYesNo, maskForJev, advise, advisorVerdict } = await import("../dist/advisor.js");

// None of these cases may reach the network: each returns null before fetch.
test("jev is off unless HIVEKIT_JEV=1, even with a key", async () => {
  process.env.JEV_API_KEY = "test-key";
  delete process.env.HIVEKIT_JEV;
  assert.equal(await jevYesNo("state", "question?"), null);
});

test("jev returns null without a key", async () => {
  process.env.HIVEKIT_JEV = "1";
  delete process.env.JEV_API_KEY;
  assert.equal(await jevYesNo("state", "question?"), null);
});

test("jev stops at the ledger budget", async () => {
  process.env.HIVEKIT_JEV = "1";
  process.env.JEV_API_KEY = "test-key";
  mkdirSync(join(home, ".cache", "hivekit"), { recursive: true });
  writeFileSync(join(home, ".cache", "hivekit", "ledger.jsonl"), JSON.stringify({ label: "jev", usd: 25 }) + "\n");
  assert.equal(await jevYesNo("state", "question?"), null);
});

test("maskForJev masks emails and phones and caps length", () => {
  const out = maskForJev("mail jane.doe@acme.co.uk or call +1 (617) 555-0100 now");
  assert.equal(out, "mail [email] or call [phone] now");
  assert.equal(maskForJev("x".repeat(9000)).length, 4000);
});

test("advisor can be switched off without spending", async () => {
  process.env.HIVEKIT_ADVISOR = "0";
  assert.deepEqual(await advise("plan", process.cwd(), ""), { ok: true, note: "advisor off", notRun: "switched off with HIVEKIT_ADVISOR=0" });
});

test("advisorVerdict: objection, ok or none, whatever stands around the word", () => {
  const cases = {
    objection: [
      "OBJECTION\n- wrong approach",
      "objection: wrong approach",
      "I have what I need for a verdict.\n\nOBJECTION\n- not committed",
      "Checked the diff.\n**OBJECTION**\n- x",
      "Done.\n## Verdict: OBJECTION\n- x",
      "I checked the diff. OBJECTION: tests were never run.",
      "Checked.\n- OBJECTION: x",
      "Checked.\n1. OBJECTION x",
      "**Verdict:** **OBJECTION**",
      "**Verdict**: **OBJECTION**",
      "Final verdict: OBJECTION",
      "My verdict is OBJECTION.",
      "❌ OBJECTION",
      "[OBJECTION] x",
      '"OBJECTION"',
      "OK, I have what I need.\n\nOBJECTION\n- not committed",
      "OBJECTION: no tests were run",
      "OBJECTION: none of the tests were run",
      "OBJECTION - no tests were run. The diff looks OK otherwise.",
      "I have what I need for a verdict.\n\nOBJECTION\n- no commit exists",
      "I have what I need for a verdict.\n\nOBJECTION\nno commit exists; build is OK",
      "I have what I need: check.sh prints CHECK OK.\n\nObjection: tests never ran.",
      "Checked — OBJECTION: x",
      "Checked, OBJECTION: x",
      "| Verdict | OBJECTION |",
      "Agent failed (finish_length): OBJECTION\n- tests were",
    ],
    ok: [
      "OK",
      "ok",
      "**OK**\nNothing skipped.",
      "Verdict: OK",
      "My verdict: ok",
      "OK. Nothing skipped.",
      "OK — nothing skipped",
      "Checked.\n\nOk\n- fine",
      "OK\n- OBJECTION from round 1 is fixed",
      "OK\nOBJECTION: resolved",
      "Checked.\nOBJECTION: N/A\nOK",
      "OK\nObjection considered and dropped: the test exists.",
      "Nothing further is needed. OK\n- Diff matches",
      "Checked the diff.\n\nObjection: none\n\nOK",
      "Checked.\nOBJECTION: none. OK",
      "Checked.\nObjection from round 1 is now fixed.\n\nOK",
      "The work is complete.\n\nOK\n\nObjection considered: the flag is fine",
    ],
    none: ["", "  \n", "Let me check the diff next.", "This is a note, not an objection.", "It is not OK yet, still reading",
      "check.sh printed CHECK OK. Let me read the diff next.",
      "Tests report 200 OK. Let me read the diff next.",
      "OK, let me check the diff next.",
      "I will reply OK or OBJECTION after reading the diff.",
      "This isn't OK",
      "I can't say OK until I see the diff",
      "NOT OK\n- tests missing",
      "Not OK: tests missing",
      "OBJECTION: none",
    ],
  };
  for (const [want, replies] of Object.entries(cases)) for (const r of replies) assert.equal(advisorVerdict(r), want, r);
});
