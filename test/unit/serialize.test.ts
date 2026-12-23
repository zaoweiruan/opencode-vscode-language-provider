import { describe, expect, it } from "vitest";
import type * as vscode from "vscode";
import type { ModelDescriptor } from "../../src/catalog";
import { buildRequestBody, serializeMessages } from "../../src/chat/serialize";

const USER = 1;
const ASSISTANT = 2;

function message(role: number, ...content: unknown[]): vscode.LanguageModelChatRequestMessage {
  return { role, content, name: undefined } as unknown as vscode.LanguageModelChatRequestMessage;
}

function text(value: string): { value: string } {
  return { value };
}

function data(bytes: Uint8Array | string, mimeType: string): { data: Uint8Array; mimeType: string } {
  return {
    data: typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes,
    mimeType,
  };
}

const model = {
  id: "alias",
  vendorId: "freemodel-dev",
  modelId: "upstream/model",
  name: "Model",
  family: "alias",
  version: "default",
  baseUrl: "https://api.example.test/v1",
  maxInputTokens: 100,
  maxOutputTokens: 10,
  capabilities: { imageInput: true, toolCalling: true },
  bodyOverrides: { reasoning_effort: "high", preserve_thinking: true },
} as unknown as ModelDescriptor;

describe("message serialization", () => {
  it("maps user text and system roles", () => {
    expect(serializeMessages([message(USER, text("hello")), message(0, text("be brief"))], false)).toEqual([
      { role: "user", content: "hello" },
      { role: "system", content: "be brief" },
    ]);
  });

  it("maps VS Code 1.151+ system role value 3", () => {
    expect(
      serializeMessages([message(3, text("be brief")), message(USER, text("hello"))], false),
    ).toEqual([
      { role: "system", content: "be brief" },
      { role: "user", content: "hello" },
    ]);
  });

  it("converts text/* and valid JSON data parts", () => {
    expect(
      serializeMessages(
        [
          message(
            USER,
            text("before "),
            data("plain text", "text/plain; charset=utf-8"),
            data('{"a": 1}', "application/json"),
          ),
        ],
        false,
      ),
    ).toEqual([{ role: "user", content: 'before plain text{"a":1}' }]);
  });

  it("encodes declared image data URIs and mixed text/image content", () => {
    const bytes = Uint8Array.from([137, 80, 78, 71]);
    const result = serializeMessages(
      [message(USER, text("look"), data(bytes, "image/png"))],
      true,
    );
    expect(result).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image_url", image_url: { url: `data:image/png;base64,${Buffer.from(bytes).toString("base64")}` } },
        ],
      },
    ]);
  });

  it("rejects images when the model lacks image input capability", () => {
    expect(() =>
      serializeMessages([message(USER, data(Uint8Array.from([1]), "image/png"))], false),
    ).toThrow(/image input is not supported/i);
    expect(() =>
      serializeMessages([message(USER, data(Uint8Array.from([1]), "image/png"))], false),
    ).toThrow(expect.objectContaining({ code: "unsupportedImage" }));
  });

  it("converts assistant text and tool calls", () => {
    expect(
      serializeMessages(
        [
          message(
            ASSISTANT,
            text("checking"),
            { callId: "call-1", name: "search", input: { query: "hello" } },
          ),
          message(ASSISTANT, { callId: "call-2", name: "noop", input: {} }),
        ],
        false,
      ),
    ).toEqual([
      {
        role: "assistant",
        content: "checking",
        tool_calls: [
          {
            id: "call-1",
            type: "function",
            function: { name: "search", arguments: '{"query":"hello"}' },
          },
        ],
      },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call-2", type: "function", function: { name: "noop", arguments: "{}" } },
        ],
      },
    ]);
  });

  it("converts tool results to tool messages and preserves mixed user content", () => {
    const result = serializeMessages(
      [
        message(USER, text("question")),
        message(
          USER,
          { callId: "call-1", content: [text("first "), data('{"ok":true}', "application/json")] },
          text("follow-up"),
        ),
      ],
      false,
    );
    expect(result).toEqual([
      { role: "user", content: "question" },
      { role: "tool", tool_call_id: "call-1", content: 'first {"ok":true}' },
      { role: "user", content: "follow-up" },
    ]);
  });

  it("rejects unsupported parts, MIME types, invalid JSON, and misplaced content", () => {
    const cases: Array<readonly [vscode.LanguageModelChatRequestMessage[], boolean]> = [
      [[message(USER, { unknown: true })], false],
      [[message(USER, data(Uint8Array.from([1, 2]), "application/octet-stream"))], false],
      [[message(USER, data("{bad", "application/json"))], false],
      [[message(USER, { callId: "c", content: [data(Uint8Array.from([1]), "image/png")] })], true],
      [[message(USER, { callId: "c", content: [{ unknown: 1 }] })], false],
      [[message(ASSISTANT, data(Uint8Array.from([1]), "image/png"))], true],
      [[message(ASSISTANT, { callId: "c", content: [text("x")] })], false],
      [[message(USER, { callId: "c", name: "tool", input: {} })], false],
      [[message(99, text("x"))], false],
    ];
    for (const [messages, imageInput] of cases) {
      expect(() => serializeMessages(messages, imageInput)).toThrow(/support|unsupported|Content|role/i);
    }
  });

  it("rejects non-JSON-serializable tool call input safely", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() =>
      serializeMessages([message(ASSISTANT, { callId: "c", name: "tool", input: circular })], false),
    ).toThrow(/not JSON serializable/i);
  });
});

describe("request body construction", () => {
  it("merges validated body overrides with protocol-owned fields", () => {
    const body = buildRequestBody(
      model,
      [{ role: "user", content: "hi" }],
      {
        toolMode: 1,
        tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }],
      } as unknown as vscode.ProvideLanguageModelChatResponseOptions,
    );
    expect(body).toEqual({
      reasoning_effort: "high",
      preserve_thinking: true,
      model: "upstream/model",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      tools: [
        {
          type: "function",
          function: { name: "search", description: "Search", parameters: { type: "object" } },
        },
      ],
      tool_choice: "auto",
    });
  });

  it("uses required tool_choice when requested and omits empty tool lists", () => {
    const required = buildRequestBody(model, [], {
      toolMode: 2,
      tools: [{ name: "t", description: "" }],
    } as unknown as vscode.ProvideLanguageModelChatResponseOptions);
    expect(required.tool_choice).toBe("required");
    const none = buildRequestBody(model, [], {
      toolMode: 1,
      tools: [],
    } as unknown as vscode.ProvideLanguageModelChatResponseOptions);
    expect(none.tools).toBeUndefined();
    expect(none.tool_choice).toBeUndefined();
  });

  it.each([
    { model: "other" },
    { messages: [] },
    { stream: false },
    { tools: [] },
    { tool_choice: "none" },
    { reasoning_effort: "extreme" },
    { preserve_thinking: "yes" },
    { max_tokens: 1 },
  ])("rejects unsupported or invalid body override %o", (bodyOverrides) => {
    const unsafeModel = { ...model, bodyOverrides } as unknown as ModelDescriptor;
    expect(() =>
      buildRequestBody(unsafeModel, [], {
        toolMode: 1,
      } as unknown as vscode.ProvideLanguageModelChatResponseOptions),
    ).toThrow();
  });
});
