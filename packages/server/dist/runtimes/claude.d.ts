import type { Provider, ProviderStatus, RunEvent, RunResult } from "@agenticview/shared";
import type { query as sdkQuery, tool as sdkTool, createSdkMcpServer as sdkCreateServer } from "@anthropic-ai/claude-agent-sdk";
import type { EventSink, Runtime, RunRequest } from "./types.js";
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
export declare const CLAUDE_CREDENTIAL_ENV: readonly ["ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_USE_ANTHROPIC_AWS"];
export declare const CLAUDE_MISSING_KEY_REASON = "Claude (API) needs ANTHROPIC_API_KEY (or a cloud provider env); it does not use the Claude Code login. Max/Pro subscribers: use the \"Claude Code session\" provider by running /agenticview-work in Claude Code.";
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
export declare function claudeOptionsFor(req: RunRequest): ClaudeOptionSubset;
type ToolUseInfo = {
    name: string;
    input: Record<string, unknown>;
};
/** Pure mapping from one SDK message to zero or more RunEvents. `pending` pairs tool results with their tool_use. */
export declare function mapClaudeMessage(raw: unknown, pending: Map<string, ToolUseInfo>): RunEvent[];
export declare class ClaudeRuntime implements Runtime {
    readonly provider: Provider;
    private sdk?;
    private readonly apiKey?;
    private readonly custom?;
    constructor(opts?: ClaudeRuntimeOptions);
    private hasCredential;
    check(): Promise<ProviderStatus>;
    private loadSdk;
    run(req: RunRequest, sink: EventSink, signal: AbortSignal): Promise<RunResult>;
}
/** Model (alias or full id) and `effort` for the Agent SDK. Claude has no "ultra"/"minimal"; those are dropped upstream by effectiveEffort(). */
export declare function claudeModelOptions(req: Pick<RunRequest, "model" | "effort">): {
    model?: string;
    effort?: string;
};
/**
 * Env for the Agent SDK subprocess, or undefined to inherit ours unchanged. A custom Anthropic-compatible
 * endpoint gets ANTHROPIC_BASE_URL plus its key (and no routing env that would override them): as
 * ANTHROPIC_API_KEY (x-api-key header), or for "bearer" endpoints as ANTHROPIC_AUTH_TOKEN with
 * ANTHROPIC_API_KEY set to "" (empty, not unset, so Claude Code cannot fall back to the user's own login).
 * The built-in provider gets its stored key only when the environment has none. Never mutates `base`.
 */
export declare function claudeChildEnv(base: NodeJS.ProcessEnv, opts: {
    apiKey?: string;
    custom?: Pick<ClaudeCustomEndpoint, "baseUrl" | "apiKey" | "auth">;
}): Record<string, string | undefined> | undefined;
export {};
