import { spawn } from "child_process";
import { randomUUID } from "crypto";
import { once } from "events";
import { accessSync, constants, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { isAbsolute, join, resolve } from "path";
import { setTimeout as delay } from "timers/promises";
import { childEnv } from "./tools.js";
import type { Provider, ProviderRunInput } from "./types.js";

export function commandTimeoutMinutes(env: NodeJS.ProcessEnv): number {
  const minutes = Number(env.HIVEKIT_COMMAND_TIMEOUT_MINUTES ?? 45);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new Error("HIVEKIT_COMMAND_TIMEOUT_MINUTES must be a positive number");
  }
  return minutes;
}

export function checkCommandMode({ mode, projectFiles }: Pick<ProviderRunInput, "mode" | "projectFiles">): void {
  if (mode === "review") throw new Error("command cannot run in review mode because it cannot exclude the project's settings");
  if (projectFiles === false) throw new Error("command cannot exclude project instruction files that changed during the run");
}

export function createCommandProvider(env: NodeJS.ProcessEnv): Provider {
  const command = env.HIVEKIT_COMMAND;
  if (!command || !isAbsolute(command)) throw new Error("HIVEKIT_COMMAND must be the absolute path of an executable");
  try {
    accessSync(command, constants.X_OK);
    if (!statSync(command).isFile()) throw new Error("expected a file");
  } catch (err) {
    throw new Error(`HIVEKIT_COMMAND is not executable: ${command} (${(err as Error).message})`);
  }
  if (env.HIVEKIT_MAX_USD_PER_AGENT !== undefined) {
    throw new Error("command cannot enforce HIVEKIT_MAX_USD_PER_AGENT. Unset it to use this provider.");
  }
  const minutes = commandTimeoutMinutes(env);

  return {
    name: "command",
    modelFor: (role) => role,

    async run(input) {
      checkCommandMode(input);
      const started = Date.now();
      const dir = mkdtempSync(resolve(tmpdir(), "hivekit-command-"));
      try {
        const result = await runCommand(command, input, dir, minutes);
        return {
          result, model: input.model, sessionId: randomUUID(), durationMs: Date.now() - started,
          isError: false, turns: 0, totalCostUsd: 0,
          usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try { return process.kill(-pid, signal); } catch { return false; } // already gone
}

// The registry calls process.exit on a signal. Every parallel agent must clean up synchronously there.
function onShutdown(pid: number, dir: string): () => void {
  const cleanup = () => {
    signalGroup(pid, "SIGKILL");
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* exiting */ }
  };
  const interrupt = () => process.exit(130);
  const terminate = () => process.exit(143);
  process.once("exit", cleanup);
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  return () => {
    process.off("exit", cleanup);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  };
}

function timeLimit(pid: number, minutes: number) {
  let timer: NodeJS.Timeout;
  let expired = false;
  let killed = false;
  const deadline = Date.now() + minutes * 60_000;
  const schedule = () => {
    const remaining = deadline - Date.now();
    if (remaining > 0) {
      timer = setTimeout(schedule, Math.min(remaining, 2 ** 31 - 1));
      return;
    }
    expired = true;
    signalGroup(pid, "SIGTERM");
    timer = setTimeout(() => {
      killed = true;
      signalGroup(pid, "SIGKILL");
    }, 10_000);
  };
  schedule();
  return {
    /** Call it once the command has exited: the rest of its group still gets the full ten seconds after SIGTERM. */
    async timedOut() {
      while (expired && !killed && signalGroup(pid, 0)) await delay(100);
      clearTimeout(timer);
      return expired;
    },
    cancel: () => clearTimeout(timer),
  };
}

async function runCommand(command: string, input: ProviderRunInput, dir: string, minutes: number): Promise<string> {
  const cwd = resolve(input.cwd ?? ".");
  const access = input.allowedTools.some((t) => t === "Write" || t === "Edit") ? "write" : "read-only";
  const prompt = join(dir, "prompt");
  const answer = join(dir, "answer");
  writeFileSync(prompt, input.prompt, "utf-8");
  const child = spawn(command, [access, cwd, prompt, answer], {
    cwd, env: { ...childEnv(), HIVEKIT_ROLE: input.model },
    shell: false, detached: true, stdio: ["ignore", "ignore", "pipe"],
  });
  await once(child, "spawn"); // rejects on spawn errors, before there is a group to signal
  const pipe = child.stderr!;
  let stderr = "";
  pipe.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-300); });
  const failed = (reason: string) => new Error(`command ${reason}${stderr ? `\nstderr: ${stderr}` : ""}`);

  const removeHooks = onShutdown(child.pid!, dir);
  const limit = timeLimit(child.pid!, minutes);
  const closed = new Promise<void>((done) => child.once("close", () => done()));
  try {
    // Not "close": a background process that inherited stderr would hold it back until the time limit.
    const [code, signal] = await once(child, "exit");
    const timedOut = await limit.timedOut();
    signalGroup(child.pid!, "SIGKILL"); // whatever the command left running ends with the call
    // One that left the group can still hold stderr; the last lines get a second to arrive.
    const drain = setTimeout(() => pipe.destroy(), 1000);
    await closed;
    clearTimeout(drain);
    if (timedOut) throw failed(`timed out after ${minutes} minutes`);
    if (signal) throw failed(`killed by signal ${signal}`);
    if (code !== 0) throw failed(`failed with exit code ${code}`);
    let result: string;
    try {
      result = readFileSync(answer, "utf-8");
    } catch (err) {
      throw failed((err as NodeJS.ErrnoException).code === "ENOENT" ? "missing answer file" : `cannot read answer file: ${(err as Error).message}`);
    }
    if (!result.trim()) throw failed("empty answer file");
    return result;
  } finally {
    limit.cancel();
    removeHooks();
  }
}
