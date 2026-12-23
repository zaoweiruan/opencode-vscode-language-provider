import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

interface TokenCountModule {
  estimateTokenCount(input: string | { content: readonly unknown[] }): number;
}

async function loadTokenCountModule(): Promise<TokenCountModule | undefined> {
  const modulePath = resolve(process.cwd(), "src/tokenCount.ts");
  const exists = existsSync(modulePath);
  expect(exists, "src/tokenCount.ts should exist").toBe(true);
  if (!exists) {
    return undefined;
  }

  return import(pathToFileURL(modulePath).href) as Promise<TokenCountModule>;
}

function textTokens(value: string): number {
  return Math.ceil(Buffer.byteLength(value, "utf8") / 3);
}

function message(...content: unknown[]): { content: readonly unknown[] } {
  return { content };
}

describe("local token-count estimate", () => {
  it("uses UTF-8 byte length for strings and text parts", async () => {
    const module = await loadTokenCountModule();
    if (!module) {
      return;
    }

    const value = "café 你好 🙂";
    expect(module.estimateTokenCount(value)).toBe(textTokens(value));
    expect(module.estimateTokenCount(message({ value }))).toBe(textTokens(value));
  });

  it("counts decoded text and valid JSON data as text", async () => {
    const module = await loadTokenCountModule();
    if (!module) {
      return;
    }

    const text = "decoded text";
    const json = '{"query":"你好"}';
    const textPart = { data: new TextEncoder().encode(text), mimeType: "text/plain" };
    const jsonPart = { data: new TextEncoder().encode(json), mimeType: "application/json" };

    expect(module.estimateTokenCount(message(textPart))).toBe(textTokens(text));
    expect(module.estimateTokenCount(message(jsonPart))).toBe(textTokens(json));
  });

  it("JSON-serializes tool-call input and tool-result content", async () => {
    const module = await loadTokenCountModule();
    if (!module) {
      return;
    }

    const toolInput = { query: "café" };
    const toolResult = [{ value: "done" }];
    const toolCallPart = { callId: "call-1", name: "search", input: toolInput };
    const toolResultPart = { callId: "call-1", content: toolResult };

    expect(module.estimateTokenCount(message(toolCallPart))).toBe(textTokens(JSON.stringify(toolInput)));
    expect(module.estimateTokenCount(message(toolResultPart))).toBe(textTokens(JSON.stringify(toolResult)));
  });

  it("adds 1024 tokens for each image or unknown non-text part", async () => {
    const module = await loadTokenCountModule();
    if (!module) {
      return;
    }

    const image = { data: Uint8Array.from([1, 2, 3]), mimeType: "image/png" };
    const unknown = { data: Uint8Array.from([4, 5]), mimeType: "application/octet-stream" };
    expect(module.estimateTokenCount(message(image, unknown))).toBe(2048);
  });

  it("counts mixed message parts once and does not clip estimates to model limits", async () => {
    const module = await loadTokenCountModule();
    if (!module) {
      return;
    }

    const value = "hello";
    const json = '{"ok":true}';
    const mixedCount = module.estimateTokenCount(
      message(
        { value },
        { data: new TextEncoder().encode(json), mimeType: "application/json" },
        { mimeType: "image/jpeg", data: Uint8Array.from([1]) },
      ),
    );
    expect(mixedCount).toBe(textTokens(value) + textTokens(json) + 1024);
    expect(module.estimateTokenCount("x".repeat(3000))).toBe(1000);
  });

  it("charges 1024 tokens for invalid JSON and unrecognized data MIME types", async () => {
    const module = await loadTokenCountModule();
    if (!module) {
      return;
    }

    const invalidJson = { data: new TextEncoder().encode("{invalid"), mimeType: "application/json" };
    const unknownMime = { data: new TextEncoder().encode("ignored"), mimeType: "application/xml" };
    expect(module.estimateTokenCount(message(invalidJson, unknownMime))).toBe(2048);
  });
});
