export type ChatErrorCode =
  | "invalidEndpoint"
  | "invalidRequest"
  | "unsupportedContent"
  | "unsupportedImage"
  | "httpError"
  | "redirect"
  | "networkError"
  | "malformedResponse"
  | "missingCredential"
  | "cancelled";

export class ChatRequestError extends Error {
  constructor(
    readonly code: ChatErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ChatRequestError";
  }
}

export interface OpenAITextContentPart {
  readonly type: "text";
  readonly text: string;
}

export interface OpenAIImageContentPart {
  readonly type: "image_url";
  readonly image_url: { readonly url: string };
}

export type OpenAIContentPart = OpenAITextContentPart | OpenAIImageContentPart;

export interface OpenAIToolCall {
  readonly id: string;
  readonly type: "function";
  readonly function: { readonly name: string; readonly arguments: string };
}

export type OpenAIMessage =
  | { readonly role: "system"; readonly content: string }
  | { readonly role: "user"; readonly content: string | OpenAIContentPart[] }
  | {
      readonly role: "assistant";
      readonly content: string | null;
      readonly tool_calls?: OpenAIToolCall[];
    }
  | { readonly role: "tool"; readonly tool_call_id: string; readonly content: string };

export interface OpenAIFunctionTool {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters?: object;
  };
}

export interface OpenAIChatRequest {
  readonly model: string;
  readonly messages: OpenAIMessage[];
  readonly stream: true;
  readonly tools?: OpenAIFunctionTool[];
  readonly tool_choice?: "auto" | "required";
  readonly reasoning_effort?: string;
  readonly preserve_thinking?: boolean;
}
