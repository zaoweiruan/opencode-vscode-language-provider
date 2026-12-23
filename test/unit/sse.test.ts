import { describe, expect, it } from "vitest";
import { parseChatCompletionSse, type ChatStreamEvent } from "../../src/chat/sse";

function streamFromChunks(chunks: readonly (string | Uint8Array)[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      const chunk = chunks[index++];
      controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
    },
  });
}

function sseData(payload: unknown): string {
  return `data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`;
}

function deltaChunk(delta: Record<string, unknown>, finishReason: string | null = null): string {
  return sseData({ choices: [{ index: 0, delta, finish_reason: finishReason }] });
}

async function collect(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal = new AbortController().signal,
): Promise<ChatStreamEvent[]> {
  const events: ChatStreamEvent[] = [];
  for await (const event of parseChatCompletionSse(stream, signal)) {
    events.push(event);
  }
  return events;
}

async function collectUntilError(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal = new AbortController().signal,
): Promise<{ events: ChatStreamEvent[]; error: unknown }> {
  const events: ChatStreamEvent[] = [];
  try {
    for await (const event of parseChatCompletionSse(stream, signal)) {
      events.push(event);
    }
  } catch (error) {
    return { events, error };
  }
  throw new Error("Expected the SSE parser to fail");
}

describe("Chat Completions SSE parsing", () => {
  it("streams text deltas when UTF-8 characters are split across arbitrary byte chunks", async () => {
    const text = deltaChunk({ role: "assistant", content: "你好" });
    const bytes = new TextEncoder().encode(text);
    const chunks = Array.from(bytes, (byte) => Uint8Array.of(byte));
    chunks.push(new TextEncoder().encode(deltaChunk({ content: " world" }, "stop")));
    chunks.push(new TextEncoder().encode("data: [DONE]\n\n"));

    const events = await collect(streamFromChunks(chunks));

    expect(events).toEqual([
      { kind: "text", value: "你好" },
      { kind: "text", value: " world" },
    ]);
  });

  it("handles CRLF line endings split across chunks, comments, and multi-line data fields", async () => {
    const payload = JSON.stringify({ choices: [{ delta: { content: "split" }, finish_reason: "stop" }] });
    const body = [
      ": keep-alive\r\n",
      "\r\n",
      "event: message\r\n",
      `data: ${payload.slice(0, 10)}\r`,
      `\n`,
      `data: ${payload.slice(10)}\r\n\r\n`,
      `data: [DONE]\r\n\r\n`,
    ];

    const events = await collect(streamFromChunks(body));

    expect(events).toEqual([{ kind: "text", value: "split" }]);
  });

  it("ignores empty text deltas and non-data fields", async () => {
    const body = [
      "id: 42\n",
      "retry: 1000\n",
      deltaChunk({ role: "assistant", content: "" }),
      deltaChunk({ content: null }),
      deltaChunk({ content: "answer" }, "stop"),
      "data: [DONE]\n\n",
    ];

    const events = await collect(streamFromChunks(body));

    expect(events).toEqual([{ kind: "text", value: "answer" }]);
  });

  it("assembles interleaved tool-call deltas by index and emits each call once after completion", async () => {
    const body = [
      deltaChunk({ role: "assistant", content: "thinking" }),
      deltaChunk({
        tool_calls: [{ index: 1, id: "call-b", type: "function", function: { name: "beta", arguments: '{"b":' } }],
      }),
      deltaChunk({
        tool_calls: [{ index: 0, id: "call-a", type: "function", function: { name: "alpha", arguments: '{"a":' } }],
      }),
      deltaChunk({ tool_calls: [{ index: 0, function: { arguments: "1}" } }] }),
      deltaChunk({ tool_calls: [{ index: 1, function: { arguments: "2}" } }] }),
      deltaChunk({}, "tool_calls"),
      "data: [DONE]\n\n",
    ];

    const events = await collect(streamFromChunks(body));

    expect(events).toEqual([
      { kind: "text", value: "thinking" },
      { kind: "toolCall", callId: "call-b", name: "beta", input: { b: 2 } },
      { kind: "toolCall", callId: "call-a", name: "alpha", input: { a: 1 } },
    ]);
  });

  it("accepts a non-null finish_reason followed by a clean EOF without [DONE]", async () => {
    const body = [
      deltaChunk({
        tool_calls: [{ index: 0, id: "call-1", function: { name: "run", arguments: "{}" } }],
      }),
      deltaChunk({}, "tool_calls"),
    ];

    const events = await collect(streamFromChunks(body));

    expect(events).toEqual([{ kind: "toolCall", callId: "call-1", name: "run", input: {} }]);
  });

  it("emits tool calls only after the stream completes", async () => {
    const firstPart = [
      deltaChunk({ tool_calls: [{ index: 0, id: "call-1", function: { name: "run", arguments: '{"x":1}' } }] }),
      deltaChunk({}, "tool_calls"),
    ];
    const seen: ChatStreamEvent[] = [];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode(firstPart.join("")));
        controller.close();
      },
    });
    for await (const event of parseChatCompletionSse(stream, new AbortController().signal)) {
      seen.push(event);
    }
    expect(seen).toHaveLength(1);
    expect(seen[0].kind).toBe("toolCall");
  });

  it("ignores empty choices in usage-only or keepalive chunks", async () => {
    const body = [
      sseData({ id: "keepalive", choices: [] }),
      deltaChunk({ role: "assistant", content: "done" }, "stop"),
      sseData({ id: "usage", choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }),
      "data: [DONE]\n\n",
    ];

    const events = await collect(streamFromChunks(body));

    expect(events).toEqual([{ kind: "text", value: "done" }]);
  });

  it("still finalizes tool calls when a usage-only chunk follows the finish reason", async () => {
    const body = [
      deltaChunk({ tool_calls: [{ index: 0, id: "call-1", function: { name: "run", arguments: "{}" } }] }),
      deltaChunk({}, "tool_calls"),
      sseData({ id: "usage", choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }),
      "data: [DONE]\n\n",
    ];

    const events = await collect(streamFromChunks(body));

    expect(events).toEqual([{ kind: "toolCall", callId: "call-1", name: "run", input: {} }]);
  });

  it("rejects a stream containing only empty-choices chunks and no finish reason", async () => {
    const { error } = await collectUntilError(
      streamFromChunks([sseData({ id: "usage", choices: [], usage: { total_tokens: 1 } })]),
    );
    expect(error).toMatchObject({ name: "ChatRequestError", code: "malformedResponse" });
  });

  it.each([
    ["[DONE] without finish_reason", [deltaChunk({ content: "partial" }), "data: [DONE]\n\n"]],
    ["a stream ending without any terminal completion", [deltaChunk({ content: "partial" })]],
    [
      "text deltas after finish_reason",
      [deltaChunk({ content: "done" }, "stop"), deltaChunk({ content: "late" }), "data: [DONE]\n\n"],
    ],
    [
      "tool-call deltas after finish_reason",
      [
        deltaChunk({}, "stop"),
        deltaChunk({ tool_calls: [{ index: 0, id: "x", function: { name: "y", arguments: "{}" } }] }),
        "data: [DONE]\n\n",
      ],
    ],
    ["a second finish_reason", [deltaChunk({}, "stop"), deltaChunk({}, "stop"), "data: [DONE]\n\n"]],
    ["malformed JSON event data", [deltaChunk({ content: "ok" }, "stop"), "data: {not json\n\n"]],
    ["event data that is not an object", [deltaChunk({ content: "ok" }, "stop"), sseData("[1,2]")]],
    ["choices that are missing", [sseData({ id: "x" })]],
    ["choices that are not an array", [sseData({ choices: "x" })]],
    ["non-string text content", [deltaChunk({ content: 42 })]],
    [
      "tool-call entries without an index",
      [deltaChunk({ tool_calls: [{ id: "c", function: { name: "n", arguments: "{}" } }] })],
    ],
    ["non-string tool arguments", [deltaChunk({ tool_calls: [{ index: 0, function: { arguments: 5 } }] })]],
  ])("rejects %s", async (_label, body) => {
    const { error } = await collectUntilError(streamFromChunks(body));
    expect(error).toMatchObject({ name: "ChatRequestError", code: "malformedResponse" });
  });

  it.each([
    [
      "missing call ID",
      [
        deltaChunk({ tool_calls: [{ index: 0, function: { name: "run", arguments: "{}" } }] }),
        deltaChunk({}, "tool_calls"),
        "data: [DONE]\n\n",
      ],
    ],
    [
      "missing function name",
      [
        deltaChunk({ tool_calls: [{ index: 0, id: "call-1", function: { arguments: "{}" } }] }),
        deltaChunk({}, "tool_calls"),
        "data: [DONE]\n\n",
      ],
    ],
    [
      "incomplete JSON arguments",
      [
        deltaChunk({ tool_calls: [{ index: 0, id: "call-1", function: { name: "run", arguments: '{"a":' } }] }),
        deltaChunk({}, "tool_calls"),
        "data: [DONE]\n\n",
      ],
    ],
    [
      "empty argument fragments",
      [
        deltaChunk({ tool_calls: [{ index: 0, id: "call-1", function: { name: "run", arguments: "" } }] }),
        deltaChunk({}, "tool_calls"),
        "data: [DONE]\n\n",
      ],
    ],
    [
      "non-object JSON arguments",
      [
        deltaChunk({ tool_calls: [{ index: 0, id: "call-1", function: { name: "run", arguments: '"text"' } }] }),
        deltaChunk({}, "tool_calls"),
        "data: [DONE]\n\n",
      ],
    ],
    [
      "one malformed call alongside a valid one",
      [
        deltaChunk({ tool_calls: [{ index: 0, id: "call-1", function: { name: "ok", arguments: "{}" } }] }),
        deltaChunk({ tool_calls: [{ index: 1, id: "call-2", function: { name: "bad", arguments: "{oops" } }] }),
        deltaChunk({}, "tool_calls"),
        "data: [DONE]\n\n",
      ],
    ],
  ])("fails without emitting partial tool calls for %s", async (_label, body) => {
    const { events, error } = await collectUntilError(streamFromChunks(body));
    expect(events.filter((event) => event.kind === "toolCall")).toEqual([]);
    expect(error).toMatchObject({ name: "ChatRequestError", code: "malformedResponse" });
  });

  it("does not leak malformed payload contents in error messages", async () => {
    const secretLike = "sk-very-secret-token";
    const { error } = await collectUntilError(
      streamFromChunks([deltaChunk({ content: "ok" }, "stop"), `data: {"echo":"${secretLike}" broken\n\n`]),
    );
    expect((error as Error).message).not.toContain(secretLike);
    expect((error as Error).message).not.toContain("echo");
  });

  it("rejects with a cancelled error when aborted while waiting for more data", async () => {
    const abort = new AbortController();
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(deltaChunk({ content: "first" })));
      },
      pull() {
        return new Promise<void>(() => {
          // Never produces more data; the consumer aborts instead.
        });
      },
    });

    const iterator = parseChatCompletionSse(stream, abort.signal);
    const first = await iterator.next();
    expect(first).toEqual({ done: false, value: { kind: "text", value: "first" } });

    const pending = iterator.next();
    abort.abort();
    await expect(pending).rejects.toMatchObject({ name: "ChatRequestError", code: "cancelled" });
  });

  it("rejects immediately when the signal is already aborted", async () => {
    const abort = new AbortController();
    abort.abort();
    const { error } = await collectUntilError(
      streamFromChunks([deltaChunk({ content: "never" }, "stop"), "data: [DONE]\n\n"]),
      abort.signal,
    );
    expect(error).toMatchObject({ name: "ChatRequestError", code: "cancelled" });
  });
});
