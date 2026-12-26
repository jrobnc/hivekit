// advise(): what a reply, an empty reply or a failed call turns into. No model is called.
import { test, mock } from "node:test";
import assert from "node:assert/strict";

let reply = async () => ({ result: "OK" });
mock.module("../dist/sdk-utils.js", {
  namedExports: { runAgent: () => reply(), LEDGER: "/nonexistent/ledger.jsonl", positiveNumber: (_v, d) => d, TIERS: { advise: {}, adviseEscalated: {} } },
});
delete process.env.HIVEKIT_ADVISOR;
const { advise } = await import("../dist/advisor.js");
const done = () => advise("done", process.cwd(), "", "r1");
const failing = (m) => async () => { throw new Error(m); };

test("a verdict is a check that ran", async () => {
  reply = async () => ({ result: "OK\nall good" });
  assert.deepEqual(await done(), { ok: true, note: "OK\nall good" });
  reply = async () => ({ result: "Done.\n\nOBJECTION\n- x" });
  assert.equal((await done()).ok, false);
});

test("an empty reply or one without a verdict did not check anything", async () => {
  for (const r of ["", "Let me check the diff next."]) {
    reply = async () => ({ result: r });
    const a = await done();
    assert.equal(a.ok, true);
    assert.equal(a.notRun, "advisor gave no verdict");
  }
});

test("a failed call gives one of the fixed reasons, never the raw message", async () => {
  for (const [m, why] of [
    ["Claude Code returned an error result: Reached maximum number of turns (15)", "turn limit reached"],
    ["Claude Code returned an error result: You've reached your Fable limit. Switch to another model", "usage limit reached"],
    ["boom: private text", "advisor call failed"],
  ]) {
    reply = failing(m);
    const a = await done();
    assert.equal(a.ok, true);
    assert.equal(a.notRun, why);
    assert.ok(a.note.includes(m), "the note in the run directory keeps the full message");
  }
});

test("an objection in a reply that was cut off still counts", async () => {
  reply = failing("Agent failed (finish_length): OBJECTION\n- the tests were never");
  assert.equal((await done()).ok, false);
});
