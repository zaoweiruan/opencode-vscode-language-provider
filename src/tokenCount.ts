import type * as vscode from "vscode";

const UNKNOWN_PART_TOKENS = 1024;

function textTokenCount(value: string): number {
  return Math.ceil(Buffer.byteLength(value, "utf8") / 3);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonTokenCount(value: unknown): number {
  const serialized = JSON.stringify(value);
  return serialized === undefined ? UNKNOWN_PART_TOKENS : textTokenCount(serialized);
}

function countDataPart(part: Record<string, unknown>): number {
  if (!(part.data instanceof Uint8Array) || typeof part.mimeType !== "string") {
    return UNKNOWN_PART_TOKENS;
  }

  const mimeType = part.mimeType.split(";", 1)[0].trim().toLowerCase();
  if (!mimeType.startsWith("text/") && mimeType !== "application/json") {
    return UNKNOWN_PART_TOKENS;
  }

  const text = new TextDecoder("utf-8").decode(part.data);
  if (mimeType === "application/json") {
    try {
      JSON.parse(text);
    } catch (error) {
      if (error instanceof SyntaxError) {
        return UNKNOWN_PART_TOKENS;
      }
      throw error;
    }
  }
  return textTokenCount(text);
}

function countPart(part: unknown): number {
  if (!isRecord(part)) {
    return UNKNOWN_PART_TOKENS;
  }
  if (typeof part.value === "string") {
    return textTokenCount(part.value);
  }
  if (typeof part.callId === "string" && typeof part.name === "string" && Object.hasOwn(part, "input")) {
    return jsonTokenCount(part.input);
  }
  if (typeof part.callId === "string" && Array.isArray(part.content)) {
    return jsonTokenCount(part.content);
  }
  if (Object.hasOwn(part, "data") || Object.hasOwn(part, "mimeType")) {
    return countDataPart(part);
  }
  return UNKNOWN_PART_TOKENS;
}

export function estimateTokenCount(input: string | vscode.LanguageModelChatRequestMessage): number {
  if (typeof input === "string") {
    return textTokenCount(input);
  }

  let tokenCount = 0;
  for (const part of input.content) {
    tokenCount += countPart(part);
  }
  return tokenCount;
}
