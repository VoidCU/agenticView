import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type { PermissionMode, Provider, ProviderStatus, RunEvent, RunResult } from "@agenticview/shared";
import type { query as sdkQuery, tool as sdkTool, createSdkMcpServer as sdkCreateServer } from "@anthropic-ai/claude-agent-sdk";
import type { EventSink, Runtime, RunRequest } from "./types.js";
import { extractCliError } from "./errors.js";

export interface ClaudeSdk {
  query: typeof sdkQuery;
  tool: typeof sdkTool;
  createSdkMcpServer: typeof sdkCreateServer;
}

export interface ClaudeCustomEndpoint {
  /** Provider id this runtime serves ("custom:<slug>"). */
  provider: Provider;
  name: string;
  /** Anthropic-compatible base URL, passed as ANTHROPIC_BASE_URL. */
  baseUrl: string;
  apiKey?: string;
  /** "bearer" sends the key as ANTHROPIC_AUTH_TOKEN (OpenRouter, gateways); default "x-api-key" as ANTHROPIC_API_KEY. */
  auth?: "x-api-key" | "bearer";
  defaultModel?: string | null;
}

export interface ClaudeRuntimeOptions {
  sdk?: ClaudeSdk;
  apiKey?: string;
  /** Run against a custom Anthropic-compatible endpoint (engine "anthropic" custom providers). */
  custom?: ClaudeCustomEndpoint;
}

export const CLAUDE_CREDENTIAL_ENV = [
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
] as const;

export const CLAUDE_MISSING_KEY_REASON =
  "Claude (API) needs ANTHROPIC_API_KEY (or a cloud provider env); it does not use the Claude Code login. Max/Pro subscribers: use the \"Claude Code session\" provider by running /agenticview-work in Claude Code.";

const READ_TOOLS = ["Read", "Glob", "Grep"];
const EDIT_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];
const WEB_TOOLS = ["WebSearch", "WebFetch"];
const MEDIA: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };

export type ClaudePermissionMode = "default" | "acceptEdits" | "bypassPermissions";

export interface ClaudeOptionSubset {
  /** Which built-in tools exist for this run (availability). */
  tools: string[];
  /** Tools that never prompt: read-only tools and our own bridge tools. Edit/Bash are deliberately absent so `canUseTool` sees them. */
  allowedTools: string[];
  disallowedTools: string[];
  permissionMode: ClaudePermissionMode;
  allowDangerouslySkipPermissions?: boolean;
}

export function claudeOptionsFor(req: RunRequest): ClaudeOptionSubset {
  const tools: string[] = [...READ_TOOLS];
  const allowed: string[] = [...READ_TOOLS];
  const disallowed: string[] = [];
  if (req.tools.edit) tools.push(...EDIT_TOOLS);
  else disallowed.push(...EDIT_TOOLS);
  if (req.tools.shell) tools.push("Bash");
  else disallowed.push("Bash");
  if (req.tools.web) tools.push(...WEB_TOOLS);
  else disallowed.push(...WEB_TOOLS);
  for (const t of req.bridgeTools) {
    tools.push(`mcp__agenticview__${t.name}`);
    allowed.push(`mcp__agenticview__${t.name}`);
  }
  const modes: Record<PermissionMode, ClaudePermissionMode> = { auto: "bypassPermissions", "auto-edit": "acceptEdits", ask: "default" };
  // A restricted run (read-only task, mail work) never bypasses permissions: canUseTool denies anything
  // outside allowedTools, including MCP servers from project settings.
  const permissionMode = req.readOnly ? "default" : modes[req.permissionMode];
  const out: ClaudeOptionSubset = { tools, allowedTools: allowed, disallowedTools: disallowed, permissionMode };
  if (permissionMode === "bypassPermissions") out.allowDangerouslySkipPermissions = true;
  return out;
}

type Block = { type: string; [k: string]: unknown };
type ToolUseInfo = { name: string; input: Record<string, unknown> };

function blocksOf(msg: Record<string, unknown>): Block[] {
  const m = msg.message as { content?: unknown } | undefined;
  const c = m?.content;
  if (typeof c === "string") return [{ type: "text", text: c }];
  return Array.isArray(c) ? (c as Block[]) : [];
}

function summarize(content: unknown): string {
  if (typeof content === "string") return content.slice(0, 200);
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === "object" && typeof (b as Block).text === "string" ? (b as Block).text : ""))
      .join(" ")
      .trim()
      .slice(0, 200);
  }
  return "";
}

/** Pure mapping from one SDK message to zero or more RunEvents. `pending` pairs tool results with their tool_use. */
export function mapClaudeMessage(raw: unknown, pending: Map<string, ToolUseInfo>): RunEvent[] {
  const msg = raw as Record<string, unknown>;
  const out: RunEvent[] = [];
  if (!msg || typeof msg !== "object") return out;
  if (msg.type === "assistant") {
    for (const b of blocksOf(msg)) {
      if (b.type === "text" && typeof b.text === "string" && b.text.length > 0) out.push({ type: "text", text: b.text });
      else if (b.type === "tool_use") {
        const info: ToolUseInfo = { name: String(b.name), input: (b.input as Record<string, unknown>) ?? {} };
        if (typeof b.id === "string") pending.set(b.id, info);
        out.push({ type: "tool_start", name: info.name, input: info.input });
      }
    }
  } else if (msg.type === "user") {
    for (const b of blocksOf(msg)) {
      if (b.type !== "tool_result") continue;
      const info = typeof b.tool_use_id === "string" ? pending.get(b.tool_use_id) : undefined;
      if (typeof b.tool_use_id === "string") pending.delete(b.tool_use_id);
      const name = info?.name ?? "tool";
      const ok = b.is_error !== true;
      out.push({ type: "tool_end", name, ok, summary: summarize(b.content) });
      const filePath = info?.input.file_path;
      if (ok && info && EDIT_TOOLS.includes(info.name) && typeof filePath === "string") {
        out.push({ type: "file_changed", path: filePath, kind: info.name === "Write" ? "create" : "modify" });
      }
    }
  }
  return out;
}

function resultOf(msg: Record<string, unknown>, text: string): RunResult {
  const subtype = String(msg.subtype ?? "");
  const usage = msg.usage as { input_tokens?: number; output_tokens?: number } | undefined;
  const base: RunResult = {
    text: typeof msg.result === "string" && msg.result.length > 0 ? msg.result : text,
    stopReason: "done",
    sessionId: typeof msg.session_id === "string" ? msg.session_id : undefined,
    costUsd: typeof msg.total_cost_usd === "number" ? msg.total_cost_usd : undefined,
    usage: usage ? { inputTokens: usage.input_tokens ?? 0, outputTokens: usage.output_tokens ?? 0 } : undefined,
  };
  if (subtype === "success") return base;
  if (subtype === "error_max_turns") return { ...base, stopReason: "max_turns", error: "error_max_turns" };
  const errors = Array.isArray(msg.errors) ? (msg.errors as unknown[]).map(String).join("; ") : "";
  const rawErr = errors ? `${subtype}: ${errors}` : subtype;
  return { ...base, stopReason: "error", error: extractCliError(rawErr) };
}

async function imageBlock(path: string): Promise<Block> {
  const data = (await readFile(path)).toString("base64");
  return { type: "image", source: { type: "base64", media_type: MEDIA[extname(path).toLowerCase()] ?? "image/png", data } };
}

export class ClaudeRuntime implements Runtime {
  readonly provider: Provider;
  private sdk?: ClaudeSdk;
  private readonly apiKey?: string;
  private readonly custom?: ClaudeCustomEndpoint;

  constructor(opts: ClaudeRuntimeOptions = {}) {
    this.sdk = opts.sdk;
    this.apiKey = opts.apiKey;
    this.custom = opts.custom;
    this.provider = opts.custom?.provider ?? "claude";
  }

  private hasCredential(): boolean {
    return Boolean(this.apiKey) || CLAUDE_CREDENTIAL_ENV.some((k) => Boolean(process.env[k]));
  }

  async check(): Promise<ProviderStatus> {
    if (this.custom) {
      if (!this.custom.apiKey) return { provider: this.provider, ok: false, reason: `Set an API key for ${this.custom.name} in Settings > Providers.` };
      return { provider: this.provider, ok: true, version: `agent-sdk via ${this.custom.baseUrl}` };
    }
    if (this.hasCredential()) return { provider: "claude", ok: true, version: "agent-sdk" };
    return { provider: "claude", ok: false, reason: CLAUDE_MISSING_KEY_REASON };
  }

  private async loadSdk(): Promise<ClaudeSdk> {
    if (!this.sdk) this.sdk = (await import("@anthropic-ai/claude-agent-sdk")) as unknown as ClaudeSdk;
    return this.sdk;
  }

  async run(req: RunRequest, sink: EventSink, signal: AbortSignal): Promise<RunResult> {
    let text = "";
    try {
      if (signal.aborted) return { text, stopReason: "aborted" };
      const sdk = await this.loadSdk();
      const subset = claudeOptionsFor(req);
      const abortController = new AbortController();
      const onAbort = () => abortController.abort();
      signal.addEventListener("abort", onAbort, { once: true });

      const options: Record<string, unknown> = {
        ...subset,
        cwd: req.cwd,
        systemPrompt: { type: "preset", preset: "claude_code", append: req.systemPrompt },
        maxTurns: req.maxTurns ?? 60,
        // An untrusted run (it reads Gmail threads) loads no settings at all: no project MCP servers and no
        // permission allow-rules from .claude/settings*.json can reach it.
        settingSources: req.untrusted ? [] : ["project"],
        abortController,
      };
      if (req.sessionId) options.resume = req.sessionId;
      Object.assign(options, claudeModelOptions(req));
      if (this.custom && !options.model && this.custom.defaultModel) options.model = this.custom.defaultModel;
      // The configured key goes to the SDK subprocess only, never into this process's env (other providers' CLIs inherit that).
      const env = claudeChildEnv(process.env, { apiKey: this.apiKey, custom: this.custom });
      if (env) options.env = env;
      if (req.bridgeTools.length > 0) {
        const tools = req.bridgeTools.map((t) =>
          sdk.tool(t.name, t.description, t.schema, async (args: unknown) => {
            try {
              return { content: [{ type: "text" as const, text: await t.handler(args as Record<string, unknown>) }] };
            } catch (e) {
              return { content: [{ type: "text" as const, text: `ERROR: ${(e as Error).message}` }], isError: true };
            }
          }),
        );
        options.mcpServers = { agenticview: sdk.createSdkMcpServer({ name: "agenticview", version: "0.1.0", tools: tools as never }) };
      }
      if (subset.permissionMode !== "bypassPermissions") {
        // `default` prompts for edits and shell; `acceptEdits` still prompts for shell. Both need a handler or the SDK denies.
        const onPermission = req.onPermission;
        options.canUseTool = async (toolName: string, input: Record<string, unknown>) => {
          if (req.readOnly) return { behavior: "deny", message: "This run is restricted (read-only) in AgenticView" };
          if (!onPermission) return { behavior: "deny", message: "No permission handler attached in AgenticView" };
          const id = `${req.runId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
          sink({ type: "permission", id, tool: toolName, input });
          const allow = await onPermission({ id, tool: toolName, input });
          return allow ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: "Denied by user in AgenticView" };
        };
      }

      const content: Block[] = [];
      for (const p of req.prompt) {
        if (p.type === "text") content.push({ type: "text", text: p.text });
        else content.push(await imageBlock(p.path));
      }
      const prompt = (async function* () {
        yield { type: "user" as const, message: { role: "user" as const, content }, parent_tool_use_id: null };
      })();

      const pending = new Map<string, ToolUseInfo>();
      try {
        for await (const raw of sdk.query({ prompt: prompt as never, options: options as never })) {
          const msg = raw as unknown as Record<string, unknown>;
          if (msg.type === "result") return resultOf(msg, text);
          for (const ev of mapClaudeMessage(msg, pending)) {
            if (ev.type === "text") text += ev.text;
            sink(ev);
          }
        }
        return { text, stopReason: signal.aborted ? "aborted" : "error", error: signal.aborted ? undefined : "Agent SDK ended without a result" };
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    } catch (e) {
      if (signal.aborted) return { text, stopReason: "aborted" };
      return { text, stopReason: "error", error: extractCliError((e as Error).message) };
    }
  }
}

/** Model (alias or full id) and `effort` for the Agent SDK. Claude has no "ultra"/"minimal"; those are dropped upstream by effectiveEffort(). */
export function claudeModelOptions(req: Pick<RunRequest, "model" | "effort">): { model?: string; effort?: string } {
  const out: { model?: string; effort?: string } = {};
  if (req.model) out.model = req.model;
  if (req.effort) out.effort = req.effort;
  return out;
}

/**
 * Env vars that would route a custom-endpoint run somewhere else (cloud providers, another base URL or
 * token) or authenticate it as the user. CLAUDE_CODE_ENTRYPOINT is inherited from the Claude Code session
 * that started the office (e.g. "claude-vscode"); with it set, Claude Code ignores ANTHROPIC_API_KEY and
 * sends the user's own claude.ai login token to the custom endpoint. Without it the SDK sets its own.
 */
const CLAUDE_ROUTING_ENV = [
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_OAUTH_TOKEN",
] as const;

/**
 * Env for the Agent SDK subprocess, or undefined to inherit ours unchanged. A custom Anthropic-compatible
 * endpoint gets ANTHROPIC_BASE_URL plus its key (and no routing env that would override them): as
 * ANTHROPIC_API_KEY (x-api-key header), or for "bearer" endpoints as ANTHROPIC_AUTH_TOKEN with
 * ANTHROPIC_API_KEY set to "" (empty, not unset, so Claude Code cannot fall back to the user's own login).
 * The built-in provider gets its stored key only when the environment has none. Never mutates `base`.
 */
export function claudeChildEnv(
  base: NodeJS.ProcessEnv,
  opts: { apiKey?: string; custom?: Pick<ClaudeCustomEndpoint, "baseUrl" | "apiKey" | "auth"> },
): Record<string, string | undefined> | undefined {
  if (opts.custom) {
    const env: Record<string, string | undefined> = { ...base };
    for (const k of CLAUDE_ROUTING_ENV) delete env[k];
    env.ANTHROPIC_BASE_URL = opts.custom.baseUrl;
    if (opts.custom.apiKey && opts.custom.auth === "bearer") {
      env.ANTHROPIC_AUTH_TOKEN = opts.custom.apiKey;
      env.ANTHROPIC_API_KEY = "";
    } else if (opts.custom.apiKey) env.ANTHROPIC_API_KEY = opts.custom.apiKey;
    else delete env.ANTHROPIC_API_KEY;
    return env;
  }
  if (opts.apiKey && !base.ANTHROPIC_API_KEY) return { ...base, ANTHROPIC_API_KEY: opts.apiKey };
  return undefined;
}
