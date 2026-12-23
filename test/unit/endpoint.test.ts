import { describe, expect, it } from "vitest";
import {
  resolveChatCompletionsUrl,
  resolveModelsUrl,
  validateEndpoint,
} from "../../src/chat/endpoint";

describe("Chat Completions endpoint resolution", () => {
  it.each([
    ["https://api.example.test", "https://api.example.test/chat/completions"],
    ["https://api.example.test/", "https://api.example.test/chat/completions"],
    ["https://api.example.test/v1", "https://api.example.test/v1/chat/completions"],
    ["https://api.example.test/v1/", "https://api.example.test/v1/chat/completions"],
    ["https://api.example.test/v1///", "https://api.example.test/v1/chat/completions"],
    [
      "https://api.example.test/v1/chat/completions",
      "https://api.example.test/v1/chat/completions",
    ],
    [
      "https://api.example.test/v1/chat/completions/",
      "https://api.example.test/v1/chat/completions",
    ],
    ["https://api.example.test/chat/completions", "https://api.example.test/chat/completions"],
    ["https://api.example.test/proxy/v1", "https://api.example.test/proxy/v1/chat/completions"],
  ])("normalizes %s", (baseUrl, expected) => {
    expect(resolveChatCompletionsUrl(baseUrl).href).toBe(expected);
  });

  it.each([
    "https://api.example.test/v2",
    "https://api.example.test/v10",
    "https://api.example.test/v1/models",
    "https://api.example.test/chat/completions/extra",
    "not a url",
  ])("rejects unsupported base URL %s", (baseUrl) => {
    expect(() => resolveChatCompletionsUrl(baseUrl)).toThrow();
  });
});

describe("Models endpoint resolution", () => {
  it.each([
    ["https://api.example.test", "https://api.example.test/models"],
    ["https://api.example.test/", "https://api.example.test/models"],
    ["https://api.example.test/v1", "https://api.example.test/v1/models"],
    ["https://api.example.test/v1/", "https://api.example.test/v1/models"],
    ["https://api.example.test/v1///", "https://api.example.test/v1/models"],
    [
      "https://api.example.test/proxy/v1",
      "https://api.example.test/proxy/v1/models",
    ],
    [
      "https://api.example.test/v1/chat/completions",
      "https://api.example.test/v1/models",
    ],
    [
      "https://api.example.test/v1/chat/completions/",
      "https://api.example.test/v1/models",
    ],
    ["https://api.example.test/chat/completions", "https://api.example.test/models"],
  ])("normalizes %s", (baseUrl, expected) => {
    expect(resolveModelsUrl(baseUrl).href).toBe(expected);
  });

  it.each([
    "https://api.example.test/v2",
    "https://api.example.test/v10",
    "https://api.example.test/v1/models",
    "https://api.example.test/chat/completions/extra",
    "not a url",
  ])("rejects unsupported base URL %s", (baseUrl) => {
    expect(() => resolveModelsUrl(baseUrl)).toThrow();
  });
});

describe("endpoint validation", () => {
  it("allows HTTPS endpoints and preserves canonical components", () => {
    const url = validateEndpoint(resolveChatCompletionsUrl("https://API.Example.test:8443/v1"));
    expect(url.href).toBe("https://api.example.test:8443/v1/chat/completions");
  });

  it.each([
    "http://127.0.0.1:11434/v1",
    "http://127.1.2.3/v1",
    "http://127.255.255.254:9/v1",
    "http://[::1]:11434/v1",
  ])("allows loopback HTTP endpoint %s", (baseUrl) => {
    const url = validateEndpoint(resolveChatCompletionsUrl(baseUrl));
    expect(url.protocol).toBe("http:");
  });

  it("canonicalizes exact localhost to 127.0.0.1", () => {
    const url = validateEndpoint(resolveChatCompletionsUrl("http://localhost:11434/v1"));
    expect(url.href).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect(validateEndpoint(resolveChatCompletionsUrl("http://LOCALHOST/v1")).hostname).toBe("127.0.0.1");
  });

  it.each([
    "http://api.example.test/v1",
    "http://localhost.example.test/v1",
    "http://sub.localhost/v1",
    "http://localhost./v1",
    "http://127.0.0.1.nip.io/v1",
    "http://localtest-me.example/v1",
    "http://[::ffff:127.0.0.1]/v1",
    "http://[::2]/v1",
    "http://0.0.0.0/v1",
  ])("rejects non-loopback or non-literal HTTP endpoint %s", (baseUrl) => {
    expect(() => validateEndpoint(resolveChatCompletionsUrl(baseUrl))).toThrow();
  });

  it.each([
    "https://user:pass@api.example.test/v1",
    "https://user@api.example.test/v1",
    "https://api.example.test/v1?key=value",
    "https://api.example.test/v1?",
    "https://api.example.test/v1#fragment",
    "https://api.example.test/v1#",
  ])("rejects unsafe URL components in %s", (baseUrl) => {
    expect(() => validateEndpoint(resolveChatCompletionsUrl(baseUrl))).toThrow();
  });

  it.each(["file:///tmp/x", "ftp://api.example.test/v1", "ws://127.0.0.1/v1", "javascript:alert(1)"])(
    "rejects unsupported scheme %s",
    (baseUrl) => {
      expect(() => validateEndpoint(new URL(baseUrl))).toThrow();
    },
  );

  it("returns a defensive canonical URL without userinfo or fragments", () => {
    const original = new URL("https://api.example.test/v1");
    const validated = validateEndpoint(original);
    expect(validated).not.toBe(original);
    expect(validated.href).toBe("https://api.example.test/v1");
  });
});
