import { readFileSync } from "fs";
import { z } from "zod";
import { claudeProvider } from "./claude.js";
import { checkCommandMode, commandTimeoutMinutes, createCommandProvider } from "./command.js";
import { OpenAICompatibleConfigSchema, createOpenAICompatibleProvider } from "./openai-compatible.js";
import type { Provider, Role } from "./types.js";
import type { HarnessConfig } from "../types.js";

function providerKey(env: NodeJS.ProcessEnv, role?: Role): string {
  if (!role) return "HIVEKIT_PROVIDER";
  const key = `HIVEKIT_PROVIDER_${role.split("-")[0].toUpperCase()}`;
  return env[key] ? key : "HIVEKIT_PROVIDER";
}

/** Check each configured provider once, including phases that might only run later. */
export function checkProviders(config: HarnessConfig, env: NodeJS.ProcessEnv = process.env): void {
  const checked = new Set<string>();
  const phases = ["plan", "build", "review", "evaluate", "advise"] as const;
  for (const role of phases) {
    const name = env[providerKey(env, role)] || "claude";
    if (!checked.has(name)) {
      getProvider(env, role);
      checked.add(name);
    }
    const runsInReview = role === "review" || role === "evaluate" || (role === "plan" && !config.planFile);
    if (name === "command" && runsInReview) checkCommandMode(config);
  }
  if (checked.has("command")) {
    console.warn(`[hivekit] command: turn caps do not apply. Time limit per call is ${commandTimeoutMinutes(env)} minutes.`);
  }
}

export function modelFor(role: Role): string {
  return getProvider(process.env, role).modelFor(role);
}

/** Selects the provider from env. No caching and no fallback: a bad value is an error. */
export function getProvider(env: NodeJS.ProcessEnv = process.env, role?: Role): Provider {
  const key = providerKey(env, role);
  const name = env[key] || "claude";
  if (name === "claude") return claudeProvider;
  if (name === "command") return createCommandProvider(env);
  if (name !== "openai-compatible") {
    throw new Error(`unknown ${key} "${name}" (expected "claude", "openai-compatible" or "command")`);
  }
  const path = env.HIVEKIT_PROVIDER_CONFIG;
  if (!path) throw new Error(`${key}=openai-compatible requires HIVEKIT_PROVIDER_CONFIG (path to a JSON provider config)`);
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    throw new Error(`cannot read HIVEKIT_PROVIDER_CONFIG ${path}: ${err instanceof Error ? err.message : err}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new Error(`HIVEKIT_PROVIDER_CONFIG ${path} is not valid JSON: ${err instanceof Error ? err.message : err}`);
  }
  const parsed = OpenAICompatibleConfigSchema.safeParse(json);
  if (!parsed.success) throw new Error(`invalid HIVEKIT_PROVIDER_CONFIG ${path}: ${z.prettifyError(parsed.error)}`);
  const cap = Number(env.HIVEKIT_MAX_USD_PER_AGENT); // same "unset" semantics as positiveNumber (not imported: circular)
  if (Number.isFinite(cap) && cap > 0) {
    for (const model of [parsed.data.models.frontier, parsed.data.models.workhorse]) {
      if (!parsed.data.pricesUsdPerMTok?.[model]) {
        throw new Error(`HIVEKIT_MAX_USD_PER_AGENT is set but ${path} has no pricesUsdPerMTok entry for model "${model}"; add one or unset the cap`);
      }
    }
  }
  return createOpenAICompatibleProvider(parsed.data);
}
