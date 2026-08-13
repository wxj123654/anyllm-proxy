import { describe, it, expect } from "vitest";
import { ResponsesAdapter } from "./responses-bridge.js";

const ctx = { path: "/chat/completions" };

/** Helper: run a chat/completions body through the request transform and parse the result. */
function transform(messages: unknown[], opts: { chatgptCodexMode?: boolean; modelMapping?: Record<string, string> } = {}): any {
  const adapter = new ResponsesAdapter({ chatgptCodexMode: opts.chatgptCodexMode });
  return JSON.parse(
    JSON.stringify(
      adapter.transformRequest({ model: "m", messages, stream: false }, { ...ctx, modelMapping: opts.modelMapping }),
    ),
  ) as any;
}

describe("ResponsesAdapter.transformRequest — vision", () => {
  it("converts OpenAI image_url (object form) into Responses input_image", () => {
    const out = transform([
      {
        role: "user",
        content: [
          { type: "text", text: "what is this?" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA", detail: "high" } },
        ],
      },
    ]);

    const msg = out.input[0];
    expect(msg.type).toBe("message");
    expect(msg.role).toBe("user");
    expect(msg.content).toEqual([
      { type: "input_text", text: "what is this?" },
      { type: "input_image", image_url: "data:image/png;base64,AAAA", detail: "high" },
    ]);
  });

  it("converts image_url bare-string form", () => {
    const out = transform([
      {
        role: "user",
        content: [{ type: "image_url", image_url: "https://x.example/img.png" }],
      },
    ]);
    expect(out.input[0].content).toEqual([
      { type: "input_image", image_url: "https://x.example/img.png" },
    ]);
  });

  it("keeps an image-only user message (previously dropped)", () => {
    const out = transform([
      { role: "user", content: [{ type: "image_url", image_url: { url: "u" } }] },
    ]);
    expect(out.input).toHaveLength(1);
    expect(out.input[0].content[0]).toEqual({ type: "input_image", image_url: "u" });
  });

  it("preserves multiple images in one message", () => {
    const out = transform([
      {
        role: "user",
        content: [
          { type: "text", text: "compare" },
          { type: "image_url", image_url: { url: "u1" } },
          { type: "image_url", image_url: { url: "u2" } },
        ],
      },
    ]);
    expect(out.input[0].content).toEqual([
      { type: "input_text", text: "compare" },
      { type: "input_image", image_url: "u1" },
      { type: "input_image", image_url: "u2" },
    ]);
  });
});

describe("ResponsesAdapter.transformRequest — text regressions", () => {
  it("plain string user content still maps to a single input_text", () => {
    const out = transform([{ role: "user", content: "hi" }]);
    expect(out.input[0]).toEqual({
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "hi" }],
    });
  });  it("system messages become top-level instructions, not input items", () => {
    const out = transform([
      { role: "system", content: "be brief" },
      { role: "user", content: "hi" },
    ]);
    expect(out.instructions).toBe("be brief");
    expect(out.input.every((i: any) => i.role !== "system")).toBe(true);
  });

  it("tool messages become function_call_output items (text only)", () => {
    const out = transform([
      { role: "user", content: "q" },
      { role: "tool", tool_call_id: "call_1", content: "result text" },
    ]);
    const toolItem = out.input.find((i: any) => i.type === "function_call_output");
    expect(toolItem).toEqual({
      type: "function_call_output",
      call_id: "call_1",
      output: "result text",
    });
  });

  it("assistant + tool_calls echo as function_call items with text", () => {
    const out = transform([
      {
        role: "assistant",
        content: "thinking",
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "do", arguments: "{}" } },
        ],
      },
    ]);
    const fc = out.input.find((i: any) => i.type === "function_call");
    expect(fc).toEqual({
      type: "function_call",
      call_id: "call_1",
      name: "do",
      arguments: "{}",
    });
    // text content preserved as an assistant message
    const textMsg = out.input.find((i: any) => i.type === "message" && i.role === "assistant");
    expect(textMsg.content).toEqual([{ type: "output_text", text: "thinking" }]);
  });

  it("drops empty messages entirely", () => {
    const out = transform([
      { role: "user", content: "" },
      { role: "user", content: "kept" },
    ]);
    expect(out.input).toHaveLength(1);
    expect(out.input[0].content).toEqual([{ type: "input_text", text: "kept" }]);
  });

  it("extracts tool calls/results from ZCode-style content parts", () => {
    const out = transform([
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "checking" },
          { type: "tool-call", toolCallId: "call_1", toolName: "shell", input: { command: "ls" } },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "call_1", toolName: "shell", output: { type: "text", value: "file.txt" } },
        ],
      },
    ]);
    const fc = out.input.find((i: any) => i.type === "function_call");
    expect(fc).toEqual({
      type: "function_call",
      call_id: "call_1",
      name: "shell",
      arguments: '{"command":"ls"}',
    });
    const fco = out.input.find((i: any) => i.type === "function_call_output");
    expect(fco).toEqual({
      type: "function_call_output",
      call_id: "call_1",
      output: "file.txt",
    });
  });

  it("drops tool messages with no referenceable call id instead of sending an invalid item", () => {
    const out = transform([
      { role: "user", content: "go" },
      { role: "tool", content: "orphan result" },
    ]);
    expect(out.input.every((i: any) => i.type !== "function_call_output")).toBe(true);
  });
});

describe("ResponsesAdapter.transformRequest — tools", () => {
  it("accepts tools as an array (CC nested form)", () => {
    const adapter = new ResponsesAdapter();
    const out = JSON.parse(
      JSON.stringify(
        adapter.transformRequest(
          {
            model: "m",
            messages: [{ role: "user", content: "hi" }],
            stream: false,
            tools: [{ type: "function", function: { name: "do", description: "d", parameters: { p: 1 } } }],
          },
          ctx,
        ),
      ),
    ) as any;
    expect(out.tools).toEqual([
      { type: "function", name: "do", description: "d", parameters: { p: 1 } },
    ]);
    expect(out.tool_choice).toBe("auto");
  });

  it("accepts tools as an object map {name: def} (does not crash)", () => {
    const adapter = new ResponsesAdapter();
    const out = JSON.parse(
      JSON.stringify(
        adapter.transformRequest(
          {
            model: "m",
            messages: [{ role: "user", content: "hi" }],
            stream: false,
            tools: {
              Agent: { description: "launch an agent", inputSchema: { type: "object" } },
              Read: { description: "read", inputSchema: { type: "object" } },
            },
          },
          ctx,
        ),
      ),
    ) as any;
    expect(out.tools).toEqual([
      { type: "function", name: "Agent", description: "launch an agent", parameters: { type: "object" } },
      { type: "function", name: "Read", description: "read", parameters: { type: "object" } },
    ]);
  });

  it("converts CC-format tool_choice {function:{name}} to Responses {type,name}", () => {
    const adapter = new ResponsesAdapter();
    const out = JSON.parse(
      JSON.stringify(
        adapter.transformRequest(
          {
            model: "m",
            messages: [{ role: "user", content: "hi" }],
            stream: false,
            tools: [{ type: "function", function: { name: "do" } }],
            tool_choice: { type: "function", function: { name: "do" } },
          },
          ctx,
        ),
      ),
    ) as any;
    expect(out.tool_choice).toEqual({ type: "function", name: "do" });
  });
});

describe("ResponsesAdapter.transformSseChunk — tool call ids", () => {
  const sse = (adapter: ResponsesAdapter, ev: unknown) => {
    const result = adapter.transformSseChunk({ event: "message", data: JSON.stringify(ev) });
    return (result.events ?? []).map((e) => JSON.parse(e.data));
  };

  it("emits tool_calls[].id from response.output_item.added call_id (upstream delta has no call_id)", () => {
    const adapter = new ResponsesAdapter();
    sse(adapter, { type: "response.created", response: { id: "resp_1", model: "gpt-x" } });
    sse(adapter, {
      type: "response.output_item.added",
      output_index: 0,
      item: {
        id: "fc_1",
        type: "function_call",
        call_id: "call_abc",
        name: "shell",
        arguments: "",
      },
    });
    const chunks = sse(adapter, {
      type: "response.function_call_arguments.delta",
      item_id: "fc_1",
      output_index: 0,
      delta: "{\"c",
    });
    expect(chunks).toHaveLength(1);
    const tc = chunks[0].choices[0].delta.tool_calls[0];
    expect(tc.id).toBe("call_abc");
    expect(tc.index).toBe(0);
    expect(tc.function.name).toBe("shell");
    expect(tc.function.arguments).toBe('{"c');
  });

  it("falls back to item_id when output_item.added was never seen", () => {
    const adapter = new ResponsesAdapter();
    sse(adapter, { type: "response.created", response: { id: "resp_1", model: "gpt-x" } });
    const chunks = sse(adapter, {
      type: "response.function_call_arguments.delta",
      item_id: "fc_9",
      output_index: 2,
      delta: "x",
    });
    const tc = chunks[0].choices[0].delta.tool_calls[0];
    expect(tc.id).toBe("fc_9");
    expect(tc.index).toBe(2);
  });

  it("every tool-call chunk carries a non-null string id", () => {
    const adapter = new ResponsesAdapter();
    sse(adapter, { type: "response.created", response: { id: "resp_1", model: "gpt-x" } });
    const evs = [
      { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: "{" },
      { type: "response.function_call_arguments.delta", item_id: "fc_2", output_index: 1, delta: "a" },
    ];
    for (const ev of evs) {
      for (const chunk of sse(adapter, ev)) {
        for (const tc of chunk.choices[0].delta.tool_calls ?? []) {
          expect(typeof tc.id).toBe("string");
          expect(tc.id.length).toBeGreaterThan(0);
        }
      }
    }
  });
});
