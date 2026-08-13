/**
 * ResponsesAdapter — bridges OpenAI chat/completions ↔ Responses API.
 *
 * Used by the Codex provider. Converts:
 *   Request:  chat/completions {messages, tools, stream} → Responses {input, tools, stream}
 *   Response: Responses {output[]} → chat/completions {choices[], usage}
 *
 * Field mapping reference (verified against OpenAI docs + Codex source):
 *   CC messages       → R input[] (typed items)
 *   CC system message → R instructions (top-level string)
 *   CC tools[].function.{name,...} → R tools[] (flat: {type,name,parameters})
 *   CC max_tokens     → R max_output_tokens (API-key mode only; ChatGPT Codex rejects it)
 *   CC reasoning_effort → R reasoning.effort
 *   R output[message].content[output_text].text → CC choices[0].message.content
 *   R output[function_call] → CC choices[0].message.tool_calls[]
 *   R call_id ↔ CC tool_call_id
 *
 * ChatGPT subscription endpoint (chatgpt.com/backend-api/codex) constraints:
 *   - stream must be true
 *   - store must be false
 *   - max_output_tokens is rejected
 * Enable via ResponsesAdapterOptions.chatgptCodexMode.
 */

import type { ProtocolAdapterWithSse, ProtocolContext, SseEvent, SseTransformResult } from "./types.js";
import { normalizeContent, partsToText, type NormalizedPart } from "./vision.js";

export interface ResponsesAdapterOptions {
  /**
   * ChatGPT Codex (subscription) endpoint constraints:
   * force stream=true, store=false, drop max_output_tokens.
   */
  chatgptCodexMode?: boolean;
}

// ---------------------------------------------------------------------------
// Request types (chat/completions → Responses)
// ---------------------------------------------------------------------------

interface CCMessage {
  role: string;
  content?: string | unknown[];
  tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
}

interface CCBody {
  model?: string;
  messages?: CCMessage[];
  tools?: Array<{ type: string; function: { name: string; description?: string; parameters?: unknown } }>;
  tool_choice?: unknown;
  stream?: boolean;
  max_tokens?: number;
  max_output_tokens?: number;
  temperature?: number;
  parallel_tool_calls?: boolean;
  /** OpenAI reasoning effort (none|low|medium|high|xhigh|max). */
  reasoning_effort?: string;
  reasoning?: { effort?: string };
}

// ---------------------------------------------------------------------------
// Response types (Responses → chat/completions)
// ---------------------------------------------------------------------------

interface ROutputItem {
  type: string;
  role?: string;
  content?: Array<{ type: string; text?: string }>;
  call_id?: string;
  name?: string;
  arguments?: string;
}

interface RResponse {
  id?: string;
  model?: string;
  output?: ROutputItem[];
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
  };
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export class ResponsesAdapter implements ProtocolAdapterWithSse {
  // --- SSE streaming state (isolated per stream via cloneForStream) ---
  private sseResponseId = "chatcmpl-unknown";
  private sseModel = "unknown";
  private sseCreated = Math.floor(Date.now() / 1000);
  private sseChunkIndex = 0;
  /**
   * Tool-call metadata recorded from `response.output_item.added` events,
   * keyed by output_index. The upstream `response.function_call_arguments.delta`
   * events only carry `item_id` — `call_id`/`name` live on the added item —
   * and the final chat/completions chunk must include a tool-call `id`
   * (ZCode's stream parser rejects a first chunk whose tool_calls[].id is null).
   */
  private sseToolCalls = new Map<number, { callId?: string; name?: string }>();
  private readonly chatgptCodexMode: boolean;

  constructor(opts: ResponsesAdapterOptions = {}) {
    this.chatgptCodexMode = !!opts.chatgptCodexMode;
  }

  /** Return a fresh instance for a new SSE stream (concurrent isolation). */
  cloneForStream(): ResponsesAdapter {
    return new ResponsesAdapter({ chatgptCodexMode: this.chatgptCodexMode });
  }

  transformRequest(body: unknown, ctx: ProtocolContext): unknown {
    const b = (typeof body === "object" && body !== null ? { ...(body as object) } : {}) as CCBody;

    if (b.model && ctx.modelMapping?.[b.model]) {
      b.model = ctx.modelMapping[b.model];
    }

    // Extract system message → instructions.
    let instructions: string | undefined;
    const inputItems: unknown[] = [];

    for (const msg of b.messages ?? []) {
      if (msg.role === "system") {
        // Merge multiple system messages into instructions.
        const text = extractText(msg.content);
        instructions = instructions ? `${instructions}\n${text}` : text;
        continue;
      }

      if (msg.role === "tool") {
        // Tool result → function_call_output item.
        // Standard wire puts the call id in tool_call_id; some clients
        // (ZCode-style) carry it inside a {type:"tool-result"} content part.
        const callId = msg.tool_call_id ?? findToolResultCallId(msg.content);
        if (!callId) continue; // unreferenceable → drop rather than send an invalid item
        inputItems.push({
          type: "function_call_output",
          call_id: callId,
          output: extractToolOutput(msg.content),
        });
        continue;
      }

      if (msg.role === "assistant") {
        if (msg.tool_calls) {
          // Echo back prior assistant tool calls as function_call items.
          for (const tc of msg.tool_calls) {
            inputItems.push({
              type: "function_call",
              call_id: tc.id,
              name: tc.function.name,
              arguments: tc.function.arguments,
            });
          }
          // Also include any text content from the same assistant message.
          const text = extractText(msg.content);
          if (text) {
            inputItems.push(toInputMessage("assistant", [{ type: "text", text }]));
          }
          continue;
        }

        // ZCode-style: tool calls as {type:"tool-call"} content parts.
        const partCalls = findToolCallParts(msg.content);
        if (partCalls.length > 0) {
          for (const pc of partCalls) {
            inputItems.push({
              type: "function_call",
              call_id: pc.id,
              name: pc.name,
              arguments: pc.arguments,
            });
          }
          const text = extractText(msg.content);
          if (text) {
            inputItems.push(toInputMessage("assistant", [{ type: "text", text }]));
          }
          continue;
        }
      }

      // Regular user/assistant message — preserve text AND image parts
      // (OpenAI image_url → Responses input_image). Previously images were
      // dropped by extractText, breaking vision on the Codex path.
      const parts = normalizeContent(msg.content);
      if (parts.length > 0) {
        inputItems.push(toInputMessage(msg.role, parts));
      }
    }

    // Convert tools: CC nested {type:"function",function:{name,...}} → R flat {type,name,...}
    // Also accept already-flat tools (name/description/parameters at top level)
    // and a map form {name: def} (some clients send tools as an object).
    const rawTools = b.tools;
    const toolsList = Array.isArray(rawTools)
      ? rawTools.map((t) => t as object)
      : rawTools && typeof rawTools === "object"
        ? // Map form: the key IS the tool name; inject it if the value lacks one.
          Object.entries(rawTools as Record<string, unknown>).map(([key, def]) =>
            def && typeof def === "object" ? { name: key, ...(def as object) } : { name: key },
          )
        : [];
    const tools = toolsList.map((t) => {
      const flat = t as {
        type?: string;
        name?: string;
        description?: string;
        parameters?: unknown;
        inputSchema?: unknown;
        function?: { name?: string; description?: string; parameters?: unknown };
      };
      const name = flat.function?.name ?? flat.name;
      const description = flat.function?.description ?? flat.description;
      const parameters = flat.function?.parameters ?? flat.parameters ?? flat.inputSchema;
      return {
        type: flat.type ?? "function",
        name,
        ...(description ? { description } : {}),
        ...(parameters ? { parameters } : {}),
      };
    });

    // ChatGPT Codex requires stream=true; API-key /v1/responses allows either.
    const stream = this.chatgptCodexMode ? true : (b.stream ?? false);

    const result: Record<string, unknown> = {
      model: b.model,
      input: inputItems,
      stream,
      store: false, // Required by ChatGPT Codex; also fine for API-key mode.
    };

    if (instructions) result.instructions = instructions;
    if (tools.length > 0) {
      result.tools = tools;
      // CC tool_choice {type:"function", function:{name}} → Responses {type:"function", name}.
      const tc = b.tool_choice;
      if (tc && typeof tc === "object" && !Array.isArray(tc)) {
        const tco = tc as { type?: string; name?: string; function?: { name?: string } };
        result.tool_choice =
          tco.type === "function" && typeof tco.function?.name === "string"
            ? { type: "function", name: tco.function.name }
            : tc;
      } else {
        result.tool_choice = tc ?? "auto";
      }
    }

    // ChatGPT Codex rejects max_output_tokens; only forward for public API mode.
    if (!this.chatgptCodexMode) {
      const maxOut = b.max_tokens ?? b.max_output_tokens;
      if (maxOut !== undefined) result.max_output_tokens = maxOut;
    }

    // Temperature is optional; omit when not provided (Codex defaults to 1.0).
    if (b.temperature !== undefined) result.temperature = b.temperature;
    if (b.parallel_tool_calls !== undefined) result.parallel_tool_calls = b.parallel_tool_calls;

    // Map OpenAI chat-completions reasoning_effort → Responses reasoning.effort.
    const effort = b.reasoning_effort ?? b.reasoning?.effort;
    if (effort) {
      result.reasoning = { effort };
    }

    return result;
  }

  transformResponse(rawBody: string, ctx: ProtocolContext): string {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      // Not valid JSON — return as-is so the Forwarder's safety check catches it.
      return rawBody;
    }

    // Preserve upstream errors instead of inventing an empty chat.completion.
    // ChatGPT Codex returns {detail: "..."} on 400; public API uses {error:{...}}.
    if (ctx.status !== undefined && ctx.status >= 400) {
      return normalizeErrorBody(parsed, rawBody);
    }
    if (isErrorPayload(parsed)) {
      return normalizeErrorBody(parsed, rawBody);
    }

    const resp = parsed as RResponse;

    // Flatten output items into a single assistant message + tool_calls.
    let content = "";
    const toolCalls: Array<{ id: string; type: string; function: { name: string; arguments: string } }> = [];
    let finishReason = "stop";

    for (const item of resp.output ?? []) {
      if (item.type === "message" && item.content) {
        for (const part of item.content) {
          if (part.type === "output_text" && part.text) {
            content += part.text;
          }
        }
      } else if (item.type === "function_call" && item.call_id && item.name) {
        toolCalls.push({
          id: item.call_id,
          type: "function",
          function: {
            name: item.name,
            arguments: item.arguments ?? "{}",
          },
        });
        finishReason = "tool_calls";
      }
      // reasoning items: dropped (no CC equivalent).
    }

    const message: Record<string, unknown> = { role: "assistant", content: content || null };
    if (toolCalls.length > 0) {
      message.tool_calls = toolCalls;
    }

    const ccResponse = {
      id: resp.id ?? "chatcmpl-unknown",
      object: "chat.completion",
      model: resp.model ?? "unknown",
      choices: [
        {
          index: 0,
          message,
          finish_reason: finishReason,
        },
      ],
      usage: {
        prompt_tokens: resp.usage?.input_tokens ?? 0,
        completion_tokens: resp.usage?.output_tokens ?? 0,
        total_tokens: resp.usage?.total_tokens ?? (resp.usage?.input_tokens ?? 0) + (resp.usage?.output_tokens ?? 0),
      },
    };

    return JSON.stringify(ccResponse);
  }

  mapPath(_subPath: string): string {
    // Any chat/completions call → /responses on the configured base URL.
    return "/responses";
  }

  /**
   * Convert Responses API SSE events → chat/completions SSE chunks.
   *
   * Key mappings (event types from the upstream `type` field in data JSON):
   *   response.created            → emit first chunk with role:"assistant"
   *   response.output_item.added  → record function_call call_id/name (per output_index)
   *   response.output_text.delta  → CC delta.content chunk
   *   response.function_call_arguments.delta → CC delta.tool_calls chunk (always with id)
   *   response.function_call_arguments.done  → finalize tool call (no-op, delta already sent)
   *   response.completed          → CC chunk with finish_reason + usage, then [DONE]
   *   response.failed / error     → CC chunk with finish_reason:"stop", then [DONE]
   *   all others                  → swallow (reasoning, annotations, etc.)
   */
  transformSseChunk(event: SseEvent): SseTransformResult {
    let parsed: { type?: string; [k: string]: unknown };
    try {
      parsed = JSON.parse(event.data);
    } catch {
      return { events: [] }; // swallow malformed
    }

    const type = parsed.type ?? event.event ?? "";

    switch (type) {
      case "response.created": {
        const resp = parsed.response as { id?: string; model?: string } | undefined;
        this.sseResponseId = resp?.id ?? this.sseResponseId;
        this.sseModel = resp?.model ?? this.sseModel;
        // First chunk: role only, no content yet.
        const chunk = this.makeCcChunk({
          role: "assistant",
          content: "",
        });
        return { events: [{ data: JSON.stringify(chunk) }] };
      }

      case "response.output_item.added": {
        // The upstream delta events don't carry call_id — it lives on the
        // added item. Record it (keyed by output_index) so the tool-call
        // chunk we emit later can include a real id.
        const item = parsed.item as
          | { type?: string; id?: string; call_id?: string; name?: string }
          | undefined;
        if (item?.type === "function_call") {
          const index = typeof parsed.output_index === "number" ? parsed.output_index : 0;
          this.sseToolCalls.set(index, {
            callId: item.call_id ?? item.id,
            name: item.name,
          });
        }
        return { events: [] };
      }

      case "response.output_text.delta": {
        const delta = parsed.delta as string | undefined;
        if (!delta) return { events: [] };
        const chunk = this.makeCcChunk({ content: delta });
        return { events: [{ data: JSON.stringify(chunk) }] };
      }

      case "response.function_call_arguments.delta": {
        const delta = parsed.delta as string | undefined;
        if (!delta) return { events: [] };
        const index = typeof parsed.output_index === "number" ? parsed.output_index : 0;
        const recorded = this.sseToolCalls.get(index);
        // Must emit a non-null id — ZCode's stream parser requires the first
        // tool-call chunk for an index to carry tool_calls[].id.
        const callId =
          (parsed.call_id as string | undefined) ??
          recorded?.callId ??
          (parsed.item_id as string | undefined) ??
          `call_${index}`;
        const name = (parsed.name as string | undefined) ?? recorded?.name ?? "";
        const chunk = this.makeCcChunk({
          toolCalls: [{
            index,
            id: callId,
            type: "function",
            function: { name, arguments: delta },
          }],
        });
        return { events: [{ data: JSON.stringify(chunk) }] };
      }

      case "response.completed": {
        const resp = parsed.response as {
          usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
        } | undefined;
        const chunk = this.makeCcChunk({
          finishReason: "stop",
          usage: {
            prompt_tokens: resp?.usage?.input_tokens ?? 0,
            completion_tokens: resp?.usage?.output_tokens ?? 0,
            total_tokens: resp?.usage?.total_tokens ?? 0,
          },
        });
        return {
          events: [
            { data: JSON.stringify(chunk) },
            { data: "[DONE]" },
          ],
          done: true,
        };
      }

      case "response.failed":
      case "error": {
        const chunk = this.makeCcChunk({ finishReason: "stop" });
        return {
          events: [
            { data: JSON.stringify(chunk) },
            { data: "[DONE]" },
          ],
          done: true,
        };
      }

      default:
        // Swallow: reasoning, annotations, content_part, output_item events, etc.
        return { events: [] };
    }
  }

  /** Build a chat/completions streaming chunk object. */
  private makeCcChunk(opts: {
    role?: string;
    content?: string;
    toolCalls?: unknown[];
    finishReason?: string;
    usage?: Record<string, number>;
  }): Record<string, unknown> {
    const delta: Record<string, unknown> = {};
    if (opts.role !== undefined) delta.role = opts.role;
    if (opts.content !== undefined) delta.content = opts.content;
    if (opts.toolCalls !== undefined) delta.tool_calls = opts.toolCalls;

    const chunk: Record<string, unknown> = {
      id: this.sseResponseId,
      object: "chat.completion.chunk",
      created: this.sseCreated,
      model: this.sseModel,
      choices: [{
        index: 0,
        delta,
        ...(opts.finishReason !== undefined ? { finish_reason: opts.finishReason } : {}),
      }],
    };
    if (opts.usage) chunk.usage = opts.usage;
    this.sseChunkIndex++;
    return chunk;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function extractText(content: string | unknown[] | undefined): string {
  return partsToText(normalizeContent(content));
}

// ---------------------------------------------------------------------------
// ZCode-style content parts (tool-call / tool-result) — fallback parsing for
// clients that carry tool state inside `content` instead of the top-level
// OpenAI wire fields (tool_calls / tool_call_id).
// ---------------------------------------------------------------------------

interface ToolCallPart {
  id: string;
  name: string;
  arguments: string;
}

function findToolCallParts(content: string | unknown[] | undefined): ToolCallPart[] {
  if (!Array.isArray(content)) return [];
  const out: ToolCallPart[] = [];
  for (const raw of content) {
    if (typeof raw !== "object" || raw === null) continue;
    const p = raw as Record<string, unknown>;
    if (p.type === "tool-call" && typeof p.toolCallId === "string" && typeof p.toolName === "string") {
      out.push({ id: p.toolCallId, name: p.toolName, arguments: serializeToolArguments(p.input) });
    }
  }
  return out;
}

function findToolResultCallId(content: string | unknown[] | undefined): string | undefined {
  if (!Array.isArray(content)) return undefined;
  for (const raw of content) {
    if (typeof raw !== "object" || raw === null) continue;
    const p = raw as Record<string, unknown>;
    if (p.type === "tool-result" && typeof p.toolCallId === "string") return p.toolCallId;
  }
  return undefined;
}

/** Text from a tool message: plain text parts + tool-result outputs. */
function extractToolOutput(content: string | unknown[] | undefined): string {
  const text = extractText(content);
  if (text) return text;
  if (!Array.isArray(content)) return "";
  for (const raw of content) {
    if (typeof raw !== "object" || raw === null) continue;
    const p = raw as Record<string, unknown>;
    if (p.type !== "tool-result") continue;
    const output = p.output as Record<string, unknown> | undefined;
    switch (output?.type) {
      case "text":
      case "error-text":
        if (typeof output.value === "string") return output.value;
        break;
      case "content":
      case "json":
      case "error-json":
        return serializeToolArguments(output.value);
      case "execution-denied":
        return typeof output.reason === "string" ? output.reason : "Tool execution denied.";
    }
  }
  return "";
}

function serializeToolArguments(input: unknown): string {
  if (typeof input === "string") return input;
  try {
    return JSON.stringify(input) ?? "{}";
  } catch {
    return "{}";
  }
}

function toInputMessage(role: string, parts: NormalizedPart[]): unknown {
  const textType = role === "assistant" ? "output_text" : "input_text";
  return {
    type: "message",
    role,
    content: parts.map((p) =>
      p.type === "text"
        ? { type: textType, text: p.text }
        : { type: "input_image", image_url: p.url, ...(p.detail ? { detail: p.detail } : {}) },
    ),
  };
}

function isErrorPayload(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== "object") return false;
  const obj = parsed as Record<string, unknown>;
  if ("detail" in obj) return true;
  if ("error" in obj) return true;
  // Successful Responses payloads have an output array (may be empty while streaming,
  // but non-stream success still uses this shape). Error bodies do not.
  if (!("output" in obj) && !("choices" in obj) && !("id" in obj)) return false;
  return false;
}

/**
 * Normalize upstream error JSON into OpenAI-compatible {error:{message,type}}
 * while preserving the original detail when possible.
 */
function normalizeErrorBody(parsed: unknown, rawBody: string): string {
  if (!parsed || typeof parsed !== "object") return rawBody;
  const obj = parsed as Record<string, unknown>;

  // Already OpenAI-shaped.
  if (obj.error && typeof obj.error === "object") {
    return JSON.stringify(parsed);
  }

  // ChatGPT Codex: {"detail":"..."}.
  if (typeof obj.detail === "string") {
    return JSON.stringify({
      error: {
        message: obj.detail,
        type: "invalid_request_error",
        param: null,
        code: null,
      },
    });
  }

  return JSON.stringify(parsed);
}
