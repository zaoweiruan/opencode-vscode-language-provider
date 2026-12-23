import type * as vscode from "vscode";
import type { ModelDescriptor } from "../catalog";
import { ChatRequestError, type OpenAIChatRequest, type OpenAIContentPart, type OpenAIFunctionTool, type OpenAIMessage, type OpenAIToolCall } from "./types";

const ROLE_USER = 1;
const ROLE_ASSISTANT = 2;
// VS Code 1.151+ exposes LanguageModelChatMessageRole.System = 3; 0 is the wire/legacy value.
const ROLE_SYSTEM = 3;
const ROLE_SYSTEM_LEGACY = 0;
const TOOL_MODE_REQUIRED = 2;

const REASONING_EFFORTS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unsupported(message: string): never {
  throw new ChatRequestError("unsupportedContent", message);
}

function normalizeMimeType(mimeType: string): string {
  return mimeType.split(";", 1)[0].trim().toLowerCase();
}

function decodeUtf8(data: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return unsupported("Message data part is not valid UTF-8");
  }
}

type ConvertedPart =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "image"; readonly mimeType: string; readonly data: Uint8Array };

function convertTextLikeOrImage(part: unknown): ConvertedPart {
  if (!isRecord(part)) {
    return unsupported("Unsupported message content part");
  }

  if (typeof part.value === "string" && !Object.hasOwn(part, "data")) {
    return { kind: "text", text: part.value };
  }

  if (part.data instanceof Uint8Array && typeof part.mimeType === "string") {
    const mimeType = normalizeMimeType(part.mimeType);
    if (mimeType.startsWith("image/")) {
      return { kind: "image", mimeType, data: part.data };
    }
    if (mimeType.startsWith("text/")) {
      return { kind: "text", text: decodeUtf8(part.data) };
    }
    if (mimeType === "application/json") {
      const decoded = decodeUtf8(part.data);
      let parsed: unknown;
      try {
        parsed = JSON.parse(decoded);
      } catch {
        return unsupported("Unsupported Content: application/json data is not valid JSON");
      }
      const serialized = JSON.stringify(parsed);
      return { kind: "text", text: serialized === undefined ? decoded : serialized };
    }
    return unsupported("Unsupported data MIME type");
  }

  return unsupported("Unsupported message content part");
}

function isToolCallPart(part: unknown): part is { callId: string; name: string; input: unknown } {
  return (
    isRecord(part) &&
    typeof part.callId === "string" &&
    typeof part.name === "string" &&
    Object.hasOwn(part, "input")
  );
}

function isToolResultPart(part: unknown): part is { callId: string; content: readonly unknown[] } {
  return isRecord(part) && typeof part.callId === "string" && Array.isArray(part.content);
}

function convertToolCall(part: { callId: string; name: string; input: unknown }): OpenAIToolCall {
  if (part.callId === "" || part.name === "") {
    return unsupported("Assistant tool call must include a call ID and name");
  }
  let args: string;
  try {
    const serialized = JSON.stringify(part.input ?? {});
    if (serialized === undefined) {
      return unsupported("Assistant tool call input is not JSON serializable");
    }
    args = serialized;
  } catch {
    return unsupported("Assistant tool call input is not JSON serializable");
  }
  return {
    id: part.callId,
    type: "function",
    function: { name: part.name, arguments: args },
  };
}

function convertToolResultContent(part: { callId: string; content: readonly unknown[] }): string {
  if (part.callId === "") {
    return unsupported("Tool result must include a call ID");
  }
  const pieces: string[] = [];
  for (const contentPart of part.content) {
    const converted = convertTextLikeOrImage(contentPart);
    if (converted.kind !== "text") {
      return unsupported("Tool results support only text and JSON content");
    }
    pieces.push(converted.text);
  }
  return pieces.join("");
}

function buildUserMessages(
  message: vscode.LanguageModelChatRequestMessage,
  imageInput: boolean,
  output: OpenAIMessage[],
): void {
  const startLength = output.length;
  let pending: ConvertedPart[] = [];

  const flush = (): void => {
    if (pending.length === 0) {
      return;
    }
    if (pending.every((entry) => entry.kind === "text")) {
      output.push({
        role: "user",
        content: pending.map((entry) => (entry as { text: string }).text).join(""),
      });
    } else {
      const content: OpenAIContentPart[] = pending.map((entry) => {
        if (entry.kind === "text") {
          return { type: "text", text: entry.text };
        }
        if (!imageInput) {
          throw new ChatRequestError("unsupportedImage", "Image input is not supported by this model");
        }
        const base64 = Buffer.from(entry.data).toString("base64");
        return {
          type: "image_url",
          image_url: { url: `data:${entry.mimeType};base64,${base64}` },
        };
      });
      output.push({ role: "user", content });
    }
    pending = [];
  };

  for (const part of message.content) {
    if (isToolResultPart(part)) {
      flush();
      output.push({
        role: "tool",
        tool_call_id: part.callId,
        content: convertToolResultContent(part),
      });
      continue;
    }
    if (isToolCallPart(part)) {
      return unsupported("Tool calls are only supported in assistant messages");
    }
    pending.push(convertTextLikeOrImage(part));
  }
  flush();
  if (output.length === startLength && message.content.length === 0) {
    // Empty user messages are preserved as empty text so no turn is silently dropped.
    output.push({ role: "user", content: "" });
  }
}

function buildAssistantMessage(
  message: vscode.LanguageModelChatRequestMessage,
  output: OpenAIMessage[],
): void {
  const textPieces: string[] = [];
  const toolCalls: OpenAIToolCall[] = [];

  for (const part of message.content) {
    if (isToolCallPart(part)) {
      toolCalls.push(convertToolCall(part));
      continue;
    }
    if (isToolResultPart(part)) {
      return unsupported("Tool results are only supported in user messages");
    }
    const converted = convertTextLikeOrImage(part);
    if (converted.kind !== "text") {
      return unsupported("Assistant messages support only text and tool-call content");
    }
    textPieces.push(converted.text);
  }

  const text = textPieces.join("");
  output.push({
    role: "assistant",
    content: text.length > 0 ? text : toolCalls.length > 0 ? null : text,
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  });
}

function buildSystemMessage(
  message: vscode.LanguageModelChatRequestMessage,
  output: OpenAIMessage[],
): void {
  const pieces: string[] = [];
  for (const part of message.content) {
    if (isToolCallPart(part) || isToolResultPart(part)) {
      return unsupported("System messages support only text content");
    }
    const converted = convertTextLikeOrImage(part);
    if (converted.kind !== "text") {
      return unsupported("System messages support only text content");
    }
    pieces.push(converted.text);
  }
  output.push({ role: "system", content: pieces.join("") });
}

export function serializeMessages(
  messages: readonly vscode.LanguageModelChatRequestMessage[],
  imageInput: boolean,
): OpenAIMessage[] {
  const output: OpenAIMessage[] = [];
  for (const message of messages) {
    const role = message.role as unknown;
    if (role === ROLE_ASSISTANT || role === "assistant") {
      buildAssistantMessage(message, output);
    } else if (role === ROLE_USER || role === "user") {
      buildUserMessages(message, imageInput, output);
    } else if (role === ROLE_SYSTEM || role === ROLE_SYSTEM_LEGACY || role === "system") {
      buildSystemMessage(message, output);
    } else {
      throw new ChatRequestError("unsupportedContent", "Unsupported message role");
    }
  }
  return output;
}

export function buildRequestBody(
  model: ModelDescriptor,
  messages: OpenAIMessage[],
  options: vscode.ProvideLanguageModelChatResponseOptions,
): OpenAIChatRequest {
  const overrides: Record<string, string | boolean> = {};
  for (const [key, value] of Object.entries(model.bodyOverrides ?? {})) {
    if (key === "reasoning_effort") {
      if (typeof value !== "string" || !REASONING_EFFORTS.has(value)) {
        throw new ChatRequestError("invalidRequest", "Unsupported body override: reasoning_effort");
      }
      overrides.reasoning_effort = value;
    } else if (key === "preserve_thinking") {
      if (typeof value !== "boolean") {
        throw new ChatRequestError("invalidRequest", "Unsupported body override: preserve_thinking");
      }
      overrides.preserve_thinking = value;
    } else {
      throw new ChatRequestError("invalidRequest", "Unsupported body override key");
    }
  }

  let tools: OpenAIFunctionTool[] | undefined;
  let toolChoice: "auto" | "required" | undefined;
  if (options.tools !== undefined && options.tools.length > 0) {
    tools = options.tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        ...(tool.inputSchema === undefined ? {} : { parameters: tool.inputSchema }),
      },
    }));
    toolChoice = options.toolMode === TOOL_MODE_REQUIRED ? "required" : "auto";
  }

  return {
    ...overrides,
    model: model.modelId,
    messages,
    stream: true,
    ...(tools === undefined ? {} : { tools }),
    ...(toolChoice === undefined ? {} : { tool_choice: toolChoice }),
  };
}
