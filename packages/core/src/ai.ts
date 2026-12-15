// AI and MCP monitoring: spans with the OpenTelemetry GenAI attribute names (gen_ai.*, mcp.*), which the panel's
// AI calls and MCP views read.

import { captureException } from "./sdk.js";
import { startSpan } from "./tracing/trace.js";
import type { Span } from "./tracing/span.js";

export interface AiCallInfo {
  /** The provider: "openai", "anthropic", "google", ... */
  provider: string;
  model: string;
  /** "chat" (default), "embeddings", "text_completion", "execute_tool", "invoke_agent" */
  operation?: string;
  /** Tool or agent name for execute_tool / invoke_agent. */
  name?: string;
  /** Records prompts and completions (may contain personal data). Off by default. */
  recordInputs?: boolean;
  input?: unknown;
}

interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  promptTokenCount?: number;
  candidatesTokenCount?: number;
}

function usageOf(result: unknown): Usage | undefined {
  const r = result as { usage?: Usage; usageMetadata?: Usage } | undefined;
  return r?.usage ?? r?.usageMetadata;
}

function recordResult(span: Span, result: unknown): void {
  const u = usageOf(result);
  if (u) {
    const input = u.input_tokens ?? u.prompt_tokens ?? u.inputTokens ?? u.promptTokenCount;
    const output = u.output_tokens ?? u.completion_tokens ?? u.outputTokens ?? u.candidatesTokenCount;
    if (input !== undefined) span.setAttribute("gen_ai.usage.input_tokens", input);
    if (output !== undefined) span.setAttribute("gen_ai.usage.output_tokens", output);
  }
  const model = (result as { model?: unknown })?.model;
  if (typeof model === "string") span.setAttribute("gen_ai.response.model", model);
}

/**
 * Wraps one call to an AI provider in a span: Loglize.instrumentAiCall({ provider: "openai", model: "gpt-4o" },
 * () => openai.chat.completions.create(...)). Token usage is read from the result.
 */
export function instrumentAiCall<T>(info: AiCallInfo, call: () => T): T {
  const operation = info.operation ?? "chat";
  const name = info.name ? `${operation} ${info.name}` : `${operation} ${info.model}`;
  return startSpan(
    {
      name,
      op: `gen_ai.${operation}`,
      origin: "manual.ai",
      attributes: {
        "gen_ai.operation.name": operation,
        "gen_ai.provider.name": info.provider,
        "gen_ai.system": info.provider,
        "gen_ai.request.model": info.model,
        ...(operation === "execute_tool" && info.name ? { "gen_ai.tool.name": info.name } : {}),
        ...(operation === "invoke_agent" && info.name ? { "gen_ai.agent.name": info.name } : {}),
        ...(info.recordInputs && info.input !== undefined ? { "gen_ai.request.messages": JSON.stringify(info.input).slice(0, 8192) } : {}),
      },
    },
    (span) => {
      const r = call();
      if (r && typeof (r as { then?: unknown }).then === "function") {
        return (r as unknown as Promise<unknown>).then((v) => {
          recordResult(span, v);
          return v;
        }) as unknown as T;
      }
      recordResult(span, r);
      return r;
    },
  );
}

type Handler = (...args: unknown[]) => unknown;

function wrapHandler(kind: "tools/call" | "resources/read" | "prompts/get", name: string, attr: string, handler: Handler): Handler {
  return function (this: unknown, ...args: unknown[]) {
    const extra = args[args.length - 1] as { sessionId?: string; requestInfo?: { headers?: Record<string, string> } } | undefined;
    return startSpan(
      {
        name: `${kind} ${name}`,
        op: "mcp.server",
        origin: "auto.function.mcp_server",
        forceTransaction: true,
        attributes: {
          "mcp.method.name": kind,
          [attr]: name,
          ...(extra?.sessionId ? { "mcp.session.id": extra.sessionId } : {}),
          ...(extra?.requestInfo?.headers?.["user-agent"] ? { "mcp.client.name": extra.requestInfo.headers["user-agent"] } : {}),
        },
      },
      (span) => {
        try {
          const r = handler.apply(this, args);
          if (r && typeof (r as { then?: unknown }).then === "function") {
            return (r as Promise<unknown>).then(
              (v) => {
                if ((v as { isError?: boolean })?.isError) span.setStatus("internal_error");
                return v;
              },
              (e: unknown) => {
                captureException(e, { mechanism: { type: "mcp_server", handled: false } });
                throw e;
              },
            );
          }
          return r;
        } catch (e) {
          captureException(e, { mechanism: { type: "mcp_server", handled: false } });
          throw e;
        }
      },
    );
  };
}

/**
 * Instruments an MCP server (@modelcontextprotocol/sdk McpServer): every tool call, resource read and prompt is a
 * span, failures are captured. Call it before registering tools.
 */
export function wrapMcpServer<S extends object>(server: S): S {
  const s = server as unknown as Record<string, unknown>;
  const patch = (method: string, kind: "tools/call" | "resources/read" | "prompts/get", attr: string) => {
    const orig = s[method];
    if (typeof orig !== "function") return;
    s[method] = function (this: unknown, name: string, ...rest: unknown[]) {
      const i = rest.length - 1;
      if (typeof rest[i] === "function") rest[i] = wrapHandler(kind, String(name), attr, rest[i] as Handler);
      return (orig as Handler).call(this, name, ...rest);
    };
  };
  patch("tool", "tools/call", "mcp.tool.name");
  patch("registerTool", "tools/call", "mcp.tool.name");
  patch("resource", "resources/read", "mcp.resource.uri");
  patch("registerResource", "resources/read", "mcp.resource.uri");
  patch("prompt", "prompts/get", "mcp.prompt.name");
  patch("registerPrompt", "prompts/get", "mcp.prompt.name");
  return server;
}
