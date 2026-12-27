import { query } from "@anthropic-ai/claude-agent-sdk";
import type { Options, PermissionMode, SettingSource } from "@anthropic-ai/claude-agent-sdk";
import { originalAtSigns, plainAtSigns } from "./prompt-text.js";
import type { Provider, ProviderRunInput, ProviderRunOutput, Role } from "./types.js";

/** Aliases, not pinned ids, so each new release is picked up. */
export const CLAUDE_MODELS: Record<Role, string> = {
  plan: "opus",
  build: "sonnet",
  review: "sonnet",
  evaluate: "opus",
  advise: "opus",
  "build-escalated": "opus",
  "advise-escalated": "fable",
};

export const claudeProvider: Provider = {
  name: "claude",

  modelFor: (role) => CLAUDE_MODELS[role],

  async run(input: ProviderRunInput): Promise<ProviderRunOutput> {
    const sdkOpts: Options = {
      model: input.model,
      cwd: input.cwd,
      allowedTools: input.allowedTools,
      // allowedTools only AUTO-APPROVES; `tools` is what removes a tool from the model's context.
      // An agent with no Write in its list is meant to be read-only (evaluator, advisor, every review agent):
      // make its list the hard set. Writers keep the SDK default set, so build/improve generators are unchanged.
      tools: input.allowedTools.includes("Write") ? undefined : input.allowedTools,
      // `tools` does not cover MCP: the user's connected services still load into a read-only agent, and with the
      // tool-search tool gone their full descriptions go into every request (measured: 140k tokens at the start
      // instead of 3k). A read-only agent gets none of them.
      ...(!input.allowedTools.includes("Write") && { mcpServers: {}, strictMcpConfig: true }),
      // Claude keeps notes per project (its auto-memory) and starts every agent with them, whatever settingSources says.
      // The builder works in the same project and can write them, so a checking agent starts without. `env` replaces
      // the whole environment, hence the spread.
      ...(!input.allowedTools.includes("Write") && { env: { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } }),
      permissionMode: input.permissionMode as PermissionMode,
      maxTurns: input.maxTurns,
      effort: input.effort,
      // ponytail: one optional per-agent cap; per-run caps when the ledger shows a need
      maxBudgetUsd: input.maxBudgetUsd,
      // SDK doc: "When omitted, all sources are loaded (matches CLI defaults)" — i.e. the reviewed repo's
      // .claude/settings.json + settings.local.json, whose hooks run shell commands. Review mode runs on
      // unfamiliar code, so it loads the user's settings only. The same for a checking agent when those
      // files changed during the run (src/instructions.ts). Conditional spread: otherwise the key stays absent.
      ...((input.mode === "review" || input.projectFiles === false) && { settingSources: ["user"] as SettingSource[] }),
    };

    let result = "";
    let sessionId = "";
    let durationMs = 0;
    let totalCostUsd = 0;
    let isError = false;
    let subtype: string | undefined;
    let turns = 0;
    let usage: Record<string, unknown> | undefined;
    let thrown: unknown;

    let messageCount = 0;
    try {
      for await (const message of query({ prompt: plainAtSigns(input.prompt), options: sdkOpts })) {
        messageCount++;

        // Log message types for debugging
        if (process.env.HARNESS_DEBUG) {
          const msg = message as Record<string, unknown>;
          console.error(`  [agent] msg#${messageCount} type=${msg.type}`);
        }

        // Progress indicator for assistant messages
        if (message.type === "assistant" && input.onProgress) {
          input.onProgress(".");
        }

        // Capture the final result
        if (message.type === "result") {
          const msg = message as Record<string, unknown>;
          result = originalAtSigns((msg.result as string) ?? "");
          sessionId = (msg.session_id as string) ?? "";
          durationMs = (msg.duration_ms as number) ?? 0;
          totalCostUsd = (msg.total_cost_usd as number) ?? 0;
          isError = (msg.is_error as boolean) ?? false;
          subtype = msg.subtype as string | undefined;
          turns = (msg.num_turns as number) ?? 0;
          usage = msg.usage as Record<string, unknown> | undefined;
        }
      }
    } catch (err) {
      thrown = err;
    }

    if (messageCount === 0) {
      console.warn("[agent] WARNING: No messages received from SDK query");
    } else {
      console.log(`  [agent] ${messageCount} messages, ${Math.round(durationMs / 1000)}s, $${totalCostUsd.toFixed(2)}`);
    }

    return {
      thrown,
      result,
      sessionId,
      durationMs,
      totalCostUsd,
      isError,
      subtype,
      turns,
      usage: {
        input_tokens: Number(usage?.input_tokens ?? 0),
        output_tokens: Number(usage?.output_tokens ?? 0),
        cache_read_input_tokens: Number(usage?.cache_read_input_tokens ?? 0),
        cache_creation_input_tokens: Number(usage?.cache_creation_input_tokens ?? 0),
      },
      model: input.model,
    };
  },
};
