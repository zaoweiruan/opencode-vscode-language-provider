import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type * as vscode from "vscode";

vi.mock("vscode", () => {
  class LanguageModelTextPart {
    constructor(public value: string) {}
  }
  class LanguageModelToolCallPart {
    constructor(
      public callId: string,
      public name: string,
      public input: object,
    ) {}
  }
  return { LanguageModelTextPart, LanguageModelToolCallPart };
});

import { LanguageModelTextPart, LanguageModelToolCallPart } from "vscode";
import type { ModelDescriptor } from "../../src/catalog";
import type { ProviderEnvOverrides } from "../../src/config/types";
import { Diagnostics } from "../../src/diagnostics";
import { OpenAICompatibleProvider } from "../../src/chat/provider";

const VENDOR = "openai-compatible" as const;
const USER = 1;
const ASSISTANT = 2;

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

async function startServer(handler: RequestListener): Promise<{ baseUrl: string; port: number }> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${address.port}`, port: address.port };
}

function makeModel(baseUrl: string, extra: Partial<ModelDescriptor> = {}): ModelDescriptor {
  return {
    id: "alias",
    vendorId: VENDOR,
    modelId: "upstream/model",
    name: "Model",
    family: "alias",
    version: "default",
    baseUrl,
    maxInputTokens: 100,
    maxOutputTokens: 10,
    capabilities: { imageInput: false, toolCalling: true },
    bodyOverrides: {},
    ...extra,
  } as unknown as ModelDescriptor;
}

function userMessage(...parts: unknown[]): vscode.LanguageModelChatRequestMessage {
  return { role: USER, content: parts, name: undefined } as unknown as vscode.LanguageModelChatRequestMessage;
}

function text(value: string): { value: string } {
  return { value };
}

function sseLine(payload: unknown): string {
  return `data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`;
}

function delta(deltaValue: Record<string, unknown>, finishReason: string | null = null): string {
  return sseLine({ choices: [{ index: 0, delta: deltaValue, finish_reason: finishReason }] });
}

const TEXT_SSE = [
  delta({ role: "assistant", content: "" }),
  delta({ content: "hel" }),
  delta({ content: "lo" }, "stop"),
  sseLine("[DONE]"),
].join("");

function createCancellationToken(): { token: vscode.CancellationToken; cancel: () => void } {
  let cancelled = false;
  const listeners = new Set<() => void>();
  return {
    token: {
      get isCancellationRequested() {
        return cancelled;
      },
      onCancellationRequested(listener: () => void) {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) };
      },
    } as unknown as vscode.CancellationToken,
    cancel() {
      cancelled = true;
      for (const listener of [...listeners]) {
        listener();
      }
    },
  };
}

interface HarnessOptions {
  model: ModelDescriptor;
  placeholder?: string | undefined;
  overrides?: Record<string, string | null>;
  env?: NodeJS.ProcessEnv;
  models?: ModelDescriptor[];
  fetchImpl?: typeof fetch;
  getBaseUrl?: () => string | undefined;
  diagnostics?: Diagnostics;
}

function makeProvider(options: HarnessOptions): OpenAICompatibleProvider {
  const state = {
    models: options.models ?? [options.model],
    placeholder: options.placeholder,
    overrides: options.overrides ?? {},
    env: options.env ?? {},
  };
  const provider = new OpenAICompatibleProvider(VENDOR, {
    getModels: () => state.models,
    ...(options.getBaseUrl === undefined ? {} : { getBaseUrl: options.getBaseUrl }),
    getPlaceholderName: () => state.placeholder,
    getOverrides: () => ({ apiKeyEnv: state.overrides }) as ProviderEnvOverrides,
    ...(options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }),
    env: state.env,
    ...(options.fetchImpl === undefined ? {} : { fetch: options.fetchImpl }),
  });
  return provider;
}

function responseOptions(extra: Partial<vscode.ProvideLanguageModelChatResponseOptions> = {}): vscode.ProvideLanguageModelChatResponseOptions {
  return { toolMode: 1, tools: [], ...extra } as unknown as vscode.ProvideLanguageModelChatResponseOptions;
}

async function run(
  provider: OpenAICompatibleProvider,
  model: ModelDescriptor,
  messages: readonly vscode.LanguageModelChatRequestMessage[],
  options: vscode.ProvideLanguageModelChatResponseOptions = responseOptions(),
  token: vscode.CancellationToken = createCancellationToken().token,
  onPart?: (part: vscode.LanguageModelResponsePart) => void,
): Promise<vscode.LanguageModelResponsePart[]> {
  const parts: vscode.LanguageModelResponsePart[] = [];
  await provider.provideLanguageModelChatResponse(
    model,
    messages,
    options,
    {
      report(part: vscode.LanguageModelResponsePart) {
        parts.push(part);
        onPart?.(part);
      },
    },
    token,
  );
  return parts;
}

function createFetchSpy(): ReturnType<typeof vi.fn> {
  return vi.fn(async () => {
    throw new Error("fetch must not be called");
  });
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => resolve(body));
  });
}

describe("OpenAICompatibleProvider model information", () => {
  it("returns the current catalog models for the provider vendor", async () => {
    const model = makeModel("https://api.example.test/v1");
    const provider = makeProvider({ model });
    const models = await provider.provideLanguageModelChatInformation(
      { silent: true } as vscode.PrepareLanguageModelChatModelOptions,
      createCancellationToken().token,
    );
    expect(models).toEqual([model]);
  });

  it("returns the local approximate token count", async () => {
    const provider = makeProvider({ model: makeModel("https://api.example.test/v1") });
    const token = createCancellationToken().token;
    expect(await provider.provideTokenCount(makeModel("https://api.example.test/v1"), "abcdef", token)).toBe(2);
    expect(
      await provider.provideTokenCount(
        makeModel("https://api.example.test/v1"),
        userMessage(text("abcdef"), text("ghi")),
        token,
      ),
    ).toBe(3);
  });
});

describe("OpenAICompatibleProvider requests", () => {
  it("reads the bearer credential from the environment on every request", async () => {
    const authorizationHeaders: Array<string | undefined> = [];
    const { baseUrl } = await startServer(async (request, response) => {
      authorizationHeaders.push(request.headers.authorization);
      await readBody(request);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(TEXT_SSE);
    });
    const env: NodeJS.ProcessEnv = { MY_TEST_KEY: "first-secret" };
    const model = makeModel(`${baseUrl}/v1`);
    const provider = makeProvider({ model, placeholder: "MY_TEST_KEY", env });

    const firstParts = await run(provider, model, [userMessage(text("hello"))]);
    env.MY_TEST_KEY = "second-secret";
    const secondParts = await run(provider, model, [userMessage(text("hello again"))]);

    expect(authorizationHeaders).toEqual(["Bearer first-secret", "Bearer second-secret"]);
    expect(firstParts).toEqual([new LanguageModelTextPart("hel"), new LanguageModelTextPart("lo")]);
    expect(secondParts).toEqual([new LanguageModelTextPart("hel"), new LanguageModelTextPart("lo")]);
  });

  it("gives an explicit override precedence over the OpenCode placeholder", async () => {
    const authorizationHeaders: Array<string | undefined> = [];
    const { baseUrl } = await startServer(async (request, response) => {
      authorizationHeaders.push(request.headers.authorization);
      await readBody(request);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(TEXT_SSE);
    });
    const model = makeModel(`${baseUrl}/v1`);
    const provider = makeProvider({
      model,
      placeholder: "PLACEHOLDER_KEY",
      overrides: { [VENDOR]: "OVERRIDE_KEY" },
      env: { PLACEHOLDER_KEY: "placeholder-secret", OVERRIDE_KEY: "override-secret" },
    });

    await run(provider, model, [userMessage(text("hello"))]);

    expect(authorizationHeaders).toEqual(["Bearer override-secret"]);
  });

  it("sends no Authorization header for a null override only on loopback endpoints", async () => {
    const authorizationHeaders: Array<string | undefined> = [];
    const { baseUrl } = await startServer(async (request, response) => {
      authorizationHeaders.push(request.headers.authorization);
      await readBody(request);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(TEXT_SSE);
    });
    const loopbackModel = makeModel(`${baseUrl}/v1`);
    const provider = makeProvider({
      model: loopbackModel,
      placeholder: "PLACEHOLDER_KEY",
      overrides: { [VENDOR]: null },
      env: { PLACEHOLDER_KEY: "placeholder-secret" },
    });

    await run(provider, loopbackModel, [userMessage(text("hello"))]);
    expect(authorizationHeaders).toEqual([undefined]);

    const remoteModel = makeModel("https://api.example.test/v1");
    const fetchSpy = createFetchSpy();
    const remoteProvider = makeProvider({
      model: remoteModel,
      placeholder: "PLACEHOLDER_KEY",
      overrides: { [VENDOR]: null },
      env: { PLACEHOLDER_KEY: "placeholder-secret" },
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    await expect(run(remoteProvider, remoteModel, [userMessage(text("hello"))])).rejects.toMatchObject({
      name: "ChatRequestError",
      code: "missingCredential",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("fails clearly when the mapped variable is missing, empty, or unmapped, without calling fetch", async () => {
    const fetchSpy = createFetchSpy();
    const model = makeModel("https://api.example.test/v1");
    const fetchImpl = fetchSpy as unknown as typeof fetch;

    const emptyProvider = makeProvider({ model, placeholder: "MY_TEST_KEY", env: { MY_TEST_KEY: "" }, fetchImpl });
    await expect(run(emptyProvider, model, [userMessage(text("hi"))])).rejects.toMatchObject({
      name: "ChatRequestError",
      code: "missingCredential",
      message: expect.stringMatching(/MY_TEST_KEY.*openai-compatible|openai-compatible.*MY_TEST_KEY/),
    });

    const unsetProvider = makeProvider({ model, placeholder: "MY_TEST_KEY", env: {}, fetchImpl });
    await expect(run(unsetProvider, model, [userMessage(text("hi"))])).rejects.toMatchObject({
      name: "ChatRequestError",
      code: "missingCredential",
    });

    const unmappedProvider = makeProvider({ model, env: {}, fetchImpl });
    await expect(run(unmappedProvider, model, [userMessage(text("hi"))])).rejects.toMatchObject({
      name: "ChatRequestError",
      code: "missingCredential",
      message: expect.stringMatching(/openai-compatible/),
    });
    await expect(run(unmappedProvider, model, [userMessage(text("hi"))])).rejects.toThrow(/apiKeyEnv/);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("builds an OpenAI-compatible request body with protocol fields and validated overrides", async () => {
    let capturedBody: unknown;
    const { baseUrl } = await startServer(async (request, response) => {
      capturedBody = JSON.parse(await readBody(request));
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(TEXT_SSE);
    });
    const model = makeModel(`${baseUrl}/v1`, {
      bodyOverrides: { reasoning_effort: "high", preserve_thinking: true },
    });
    const provider = makeProvider({ model, placeholder: "MY_TEST_KEY", env: { MY_TEST_KEY: "secret" } });

    await run(
      provider,
      model,
      [userMessage(text("hello"))],
      responseOptions({
        toolMode: 2,
        tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }],
      }),
    );

    expect(capturedBody).toEqual({
      reasoning_effort: "high",
      preserve_thinking: true,
      model: "upstream/model",
      messages: [{ role: "user", content: "hello" }],
      stream: true,
      tools: [
        {
          type: "function",
          function: { name: "search", description: "Search", parameters: { type: "object" } },
        },
      ],
      tool_choice: "required",
    });
  });

  it("streams text incrementally and emits complete tool calls exactly once", async () => {
    const earlyPart = [delta({ role: "assistant", content: "early" }), delta({ content: "more" })].join("");
    const restPart = [
      delta({ tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "search", arguments: '{"q":' } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] }),
      delta({}, "tool_calls"),
      sseLine("[DONE]"),
    ].join("");

    let releaseRest: (() => void) | undefined;
    const restReleased = new Promise<void>((resolve) => {
      releaseRest = resolve;
    });
    const { baseUrl } = await startServer(async (request, response) => {
      await readBody(request);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(earlyPart);
      await restReleased;
      response.end(restPart);
    });
    const model = makeModel(`${baseUrl}/v1`);
    const provider = makeProvider({ model, placeholder: "MY_TEST_KEY", env: { MY_TEST_KEY: "secret" } });

    const parts: vscode.LanguageModelResponsePart[] = [];
    const seenBeforeRelease: string[] = [];
    const result = await run(
      provider,
      model,
      [userMessage(text("hello"))],
      responseOptions(),
      createCancellationToken().token,
      (part) => {
        parts.push(part);
        seenBeforeRelease.push(part.constructor.name);
        if (parts.length === 1) {
          releaseRest?.();
        }
      },
    );

    expect(seenBeforeRelease.slice(0, 1)).toEqual(["LanguageModelTextPart"]);
    expect(result).toEqual([
      new LanguageModelTextPart("early"),
      new LanguageModelTextPart("more"),
      new LanguageModelToolCallPart("call-1", "search", { q: "x" }),
    ]);
  });

  it("surfaces redirects as errors without following or forwarding credentials", async () => {
    let redirectedRequests = 0;
    const redirected = await startServer(async (request, response) => {
      redirectedRequests += 1;
      await readBody(request);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(TEXT_SSE);
    });
    const { baseUrl } = await startServer(async (request, response) => {
      await readBody(request);
      response.writeHead(302, { location: `${redirected.baseUrl}/v1/chat/completions` });
      response.end();
    });
    const model = makeModel(`${baseUrl}/v1`);
    const provider = makeProvider({ model, placeholder: "MY_TEST_KEY", env: { MY_TEST_KEY: "secret-token" } });

    const error = await run(provider, model, [userMessage(text("hello"))]).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ name: "ChatRequestError", code: "redirect", status: 302 });
    expect((error as Error).message).not.toContain("secret-token");
    expect((error as Error).message).not.toContain(redirected.baseUrl);
    expect(redirectedRequests).toBe(0);
  });

  it("fails with a safe status-only error for non-2xx responses", async () => {
    const { baseUrl } = await startServer(async (request, response) => {
      await readBody(request);
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "invalid api key secret-token" }));
    });
    const model = makeModel(`${baseUrl}/v1`);
    const provider = makeProvider({ model, placeholder: "MY_TEST_KEY", env: { MY_TEST_KEY: "secret-token" } });

    const error = await run(provider, model, [userMessage(text("hello"))]).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ name: "ChatRequestError", code: "httpError", status: 401 });
    expect((error as Error).message).toContain("401");
    expect((error as Error).message).not.toContain("secret-token");
    expect((error as Error).message).not.toContain("invalid api key");
  });

  it("aborts the HTTP request when the cancellation token is cancelled", async () => {
    let markRequestStarted: (() => void) | undefined;
    const requestStarted = new Promise<void>((resolve) => {
      markRequestStarted = resolve;
    });
    let markRequestClosed: (() => void) | undefined;
    const requestClosed = new Promise<void>((resolve) => {
      markRequestClosed = resolve;
    });
    const { baseUrl } = await startServer(async (request) => {
      const socket = request.socket;
      if (socket.destroyed) {
        markRequestClosed?.();
      } else {
        socket.once("close", () => markRequestClosed?.());
      }
      await readBody(request);
      markRequestStarted?.();
      // Intentionally never respond.
    });
    const model = makeModel(`${baseUrl}/v1`);
    const provider = makeProvider({ model, placeholder: "MY_TEST_KEY", env: { MY_TEST_KEY: "secret-token" } });
    const cancellation = createCancellationToken();

    const pending = run(provider, model, [userMessage(text("hello"))], responseOptions(), cancellation.token);
    await requestStarted;
    cancellation.cancel();

    await expect(pending).rejects.toMatchObject({ name: "ChatRequestError", code: "cancelled" });
    await requestClosed;
  });

  it("rejects immediately for an already-cancelled token without calling fetch", async () => {
    const fetchSpy = createFetchSpy();
    const model = makeModel("https://api.example.test/v1");
    const provider = makeProvider({
      model,
      placeholder: "MY_TEST_KEY",
      env: { MY_TEST_KEY: "secret-token" },
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    const cancellation = createCancellationToken();
    cancellation.cancel();

    await expect(
      run(provider, model, [userMessage(text("hello"))], responseOptions(), cancellation.token),
    ).rejects.toMatchObject({ name: "ChatRequestError", code: "cancelled" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does not leak network error details or credentials", async () => {
    const model = makeModel("https://api.example.test/v1");
    const fetchImpl = vi.fn(async () => {
      throw new Error("connect ECONNREFUSED with Authorization: Bearer secret-token");
    });
    const provider = makeProvider({
      model,
      placeholder: "MY_TEST_KEY",
      env: { MY_TEST_KEY: "secret-token" },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    const error = await run(provider, model, [userMessage(text("hello"))]).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ name: "ChatRequestError", code: "networkError" });
    expect((error as Error).message).not.toContain("secret-token");
    expect((error as Error).message).not.toContain("Authorization");
  });

  it("rejects invalid or unsupported endpoint URLs before fetching", async () => {
    const fetchSpy = createFetchSpy();
    const fetchImpl = fetchSpy as unknown as typeof fetch;
    const insecure = makeModel("http://api.example.test/v1");
    const provider = makeProvider({
      model: insecure,
      placeholder: "MY_TEST_KEY",
      env: { MY_TEST_KEY: "secret-token" },
      fetchImpl,
    });
    await expect(run(provider, insecure, [userMessage(text("hello"))])).rejects.toMatchObject({
      name: "ChatRequestError",
      code: "invalidEndpoint",
    });

    const oddPath = makeModel("https://api.example.test/v2");
    const oddProvider = makeProvider({
      model: oddPath,
      placeholder: "MY_TEST_KEY",
      env: { MY_TEST_KEY: "secret-token" },
      fetchImpl,
    });
    await expect(run(oddProvider, oddPath, [userMessage(text("hello"))])).rejects.toMatchObject({
      name: "ChatRequestError",
      code: "invalidEndpoint",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects unsupported message content before fetching", async () => {
    const fetchSpy = createFetchSpy();
    const model = makeModel("https://api.example.test/v1");
    const provider = makeProvider({
      model,
      placeholder: "MY_TEST_KEY",
      env: { MY_TEST_KEY: "secret-token" },
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    await expect(
      run(provider, model, [userMessage({ unknown: true })]),
    ).rejects.toMatchObject({ name: "ChatRequestError", code: "unsupportedContent" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects models that are not part of the current catalog", async () => {
    const fetchSpy = createFetchSpy();
    const model = makeModel("https://api.example.test/v1");
    const provider = makeProvider({
      model,
      models: [],
      placeholder: "MY_TEST_KEY",
      env: { MY_TEST_KEY: "secret-token" },
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    await expect(run(provider, model, [userMessage(text("hello"))])).rejects.toMatchObject({
      name: "ChatRequestError",
      code: "invalidRequest",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("fails malformed tool-call streams without emitting partial tool calls", async () => {
    const body = [
      delta({ role: "assistant", content: "partial text" }),
      delta({ tool_calls: [{ index: 0, id: "call-1", function: { name: "search", arguments: '{"q":' } }] }),
      delta({}, "tool_calls"),
      sseLine("[DONE]"),
    ].join("");
    const { baseUrl } = await startServer(async (request, response) => {
      await readBody(request);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(body);
    });
    const model = makeModel(`${baseUrl}/v1`);
    const provider = makeProvider({ model, placeholder: "MY_TEST_KEY", env: { MY_TEST_KEY: "secret" } });
    const parts: vscode.LanguageModelResponsePart[] = [];

    const error = await run(
      provider,
      model,
      [userMessage(text("hello"))],
      responseOptions(),
      createCancellationToken().token,
      (part) => parts.push(part),
    ).catch((reason: unknown) => reason);

    expect(error).toMatchObject({ name: "ChatRequestError", code: "malformedResponse" });
    expect(parts).toEqual([new LanguageModelTextPart("partial text")]);
  });

  it("maps assistant tool calls and tool results through to the upstream request", async () => {
    let capturedBody: any;
    const { baseUrl } = await startServer(async (request, response) => {
      capturedBody = JSON.parse(await readBody(request));
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(TEXT_SSE);
    });
    const model = makeModel(`${baseUrl}/v1`);
    const provider = makeProvider({ model, placeholder: "MY_TEST_KEY", env: { MY_TEST_KEY: "secret" } });
    const messages = [
      userMessage(text("question")),
      {
        role: ASSISTANT,
        content: [{ callId: "call-1", name: "search", input: { q: "x" } }],
        name: undefined,
      },
      userMessage({ callId: "call-1", content: [text('{"ok":true}')] }),
    ] as unknown as vscode.LanguageModelChatRequestMessage[];

    await run(provider, model, messages);

    expect(capturedBody.messages).toEqual([
      { role: "user", content: "question" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call-1", type: "function", function: { name: "search", arguments: '{"q":"x"}' } },
        ],
      },
      { role: "tool", tool_call_id: "call-1", content: '{"ok":true}' },
    ]);
  });
});

describe("OpenAICompatibleProvider live model listing", () => {
  function listingToken(): vscode.CancellationToken {
    return createCancellationToken().token;
  }

  function modelOptions(): vscode.PrepareLanguageModelChatModelOptions {
    return { silent: true } as unknown as vscode.PrepareLanguageModelChatModelOptions;
  }

  it("merges live upstream models with configured metadata, authenticates, and caches", async () => {
    const requests: Array<{ method: string | undefined; url: string | undefined; headers: IncomingMessage["headers"] }> = [];
    const { baseUrl } = await startServer(async (request, response) => {
      requests.push({ method: request.method, url: request.url, headers: request.headers });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          data: [
            { id: "upstream/new" },
            { id: "upstream/configured" },
            { id: "upstream/new" },
            { id: "upstream/other" },
          ],
        }),
      );
    });
    const configured = makeModel(`${baseUrl}/v1`, {
      id: "alias",
      modelId: "upstream/configured",
      name: "Configured Model",
    });
    const stale = makeModel(`${baseUrl}/v1`, { id: "stale-alias", modelId: "upstream/stale" });
    const provider = makeProvider({
      model: configured,
      models: [configured, stale],
      placeholder: "MY_TEST_KEY",
      env: { MY_TEST_KEY: "secret-token" },
      getBaseUrl: () => `${baseUrl}/v1`,
    });

    const first = await provider.provideLanguageModelChatInformation(modelOptions(), listingToken());

    expect(first.map((model) => model.id)).toEqual([
      "upstream/new",
      "alias",
      "upstream/other",
    ]);
    expect(first[0]).toMatchObject({
      vendorId: VENDOR,
      modelId: "upstream/new",
      name: "upstream/new",
      family: "upstream/new",
      version: "default",
      baseUrl: `${baseUrl}/v1`,
      maxInputTokens: 119808,
      maxOutputTokens: 8192,
      capabilities: { toolCalling: true },
    });
    expect(first[0].capabilities.imageInput).toBeUndefined();
    expect(first[1]).toBe(configured);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: "GET",
      url: "/v1/models",
      headers: {
        accept: "application/json",
        authorization: "Bearer secret-token",
      },
    });

    const second = await provider.provideLanguageModelChatInformation(modelOptions(), listingToken());
    expect(second.map((model) => model.id)).toEqual(first.map((model) => model.id));
    expect(requests).toHaveLength(1);

    provider.invalidateLiveModels();
    await provider.provideLanguageModelChatInformation(modelOptions(), listingToken());
    expect(requests).toHaveLength(2);
  });

  it("sends no Authorization header for explicit loopback no-auth", async () => {
    let authorizationHeader: string | string[] | undefined = "not-called";
    const { baseUrl } = await startServer(async (request, response) => {
      authorizationHeader = request.headers.authorization;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ data: [{ id: "upstream/model" }, { id: "upstream/one" }] }),
      );
    });
    const configured = makeModel(`${baseUrl}/v1`);
    const provider = makeProvider({
      model: configured,
      models: [configured],
      overrides: { [VENDOR]: null },
      env: {},
      getBaseUrl: () => `${baseUrl}/v1`,
    });

    const models = await provider.provideLanguageModelChatInformation(modelOptions(), listingToken());

    expect(authorizationHeader).toBeUndefined();
    expect(models.map((model) => model.id)).toEqual(["alias", "upstream/one"]);
  });

  it("falls back to configured models on HTTP failure and logs deduplicated safe diagnostics", async () => {
    let requests = 0;
    const { baseUrl } = await startServer(async (request, response) => {
      requests += 1;
      await readBody(request);
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "raw server message secret-token" }));
    });
    const configured = makeModel(`${baseUrl}/v1`, { id: "configured-alias" });
    const lines: string[] = [];
    const diagnostics = new Diagnostics({ output: { appendLine: (line) => lines.push(line) } });
    const provider = makeProvider({
      model: configured,
      placeholder: "MY_TEST_KEY",
      env: { MY_TEST_KEY: "secret-token" },
      getBaseUrl: () => `${baseUrl}/v1`,
      diagnostics,
    });

    const first = await provider.provideLanguageModelChatInformation(modelOptions(), listingToken());
    const second = await provider.provideLanguageModelChatInformation(modelOptions(), listingToken());

    expect(first).toEqual([configured]);
    expect(second).toEqual([configured]);
    expect(requests).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('provider "openai-compatible"');
    expect(lines[0]).toContain("httpError");
    expect(lines[0]).toContain("HTTP 404");
    expect(lines[0]).toContain(new URL(baseUrl).host);
    expect(lines[0]).not.toContain("secret-token");
    expect(lines[0]).not.toContain("raw server message");
  });

  it("falls back on redirects without following them", async () => {
    let redirectedRequests = 0;
    const redirected = await startServer(async (request, response) => {
      redirectedRequests += 1;
      await readBody(request);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "should-not-load" }] }));
    });
    const { baseUrl } = await startServer(async (request, response) => {
      await readBody(request);
      response.writeHead(302, { location: `${redirected.baseUrl}/v1/models` });
      response.end();
    });
    const configured = makeModel(`${baseUrl}/v1`);
    const lines: string[] = [];
    const diagnostics = new Diagnostics({ output: { appendLine: (line) => lines.push(line) } });
    const provider = makeProvider({
      model: configured,
      placeholder: "MY_TEST_KEY",
      env: { MY_TEST_KEY: "secret-token" },
      getBaseUrl: () => `${baseUrl}/v1`,
      diagnostics,
    });

    const models = await provider.provideLanguageModelChatInformation(modelOptions(), listingToken());

    expect(models).toEqual([configured]);
    expect(redirectedRequests).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("redirect");
    expect(lines[0]).toContain("HTTP 302");
    expect(lines[0]).not.toContain(redirected.baseUrl);
  });

  it("falls back on malformed JSON without leaking the body", async () => {
    const { baseUrl } = await startServer(async (request, response) => {
      await readBody(request);
      response.writeHead(200, { "content-type": "application/json" });
      response.end("not json secret-token");
    });
    const configured = makeModel(`${baseUrl}/v1`);
    const lines: string[] = [];
    const diagnostics = new Diagnostics({ output: { appendLine: (line) => lines.push(line) } });
    const provider = makeProvider({
      model: configured,
      placeholder: "MY_TEST_KEY",
      env: { MY_TEST_KEY: "secret-token" },
      getBaseUrl: () => `${baseUrl}/v1`,
      diagnostics,
    });

    const models = await provider.provideLanguageModelChatInformation(modelOptions(), listingToken());

    expect(models).toEqual([configured]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("malformedResponse");
    expect(lines[0]).not.toContain("secret-token");
    expect(lines[0]).not.toContain("not json");
  });

  it("falls back without fetching for missing credentials, invalid endpoints, and cancelled tokens", async () => {
    const fetchSpy = createFetchSpy();
    const configured = makeModel("https://api.example.test/v1");

    const missingLines: string[] = [];
    const missingProvider = makeProvider({
      model: configured,
      env: {},
      getBaseUrl: () => "https://api.example.test/v1",
      fetchImpl: fetchSpy as unknown as typeof fetch,
      diagnostics: new Diagnostics({ output: { appendLine: (line) => missingLines.push(line) } }),
    });
    expect(
      await missingProvider.provideLanguageModelChatInformation(modelOptions(), listingToken()),
    ).toEqual([configured]);
    expect(missingLines).toHaveLength(1);
    expect(missingLines[0]).toContain("missingCredential");

    const invalidLines: string[] = [];
    const invalidProvider = makeProvider({
      model: configured,
      placeholder: "MY_TEST_KEY",
      env: { MY_TEST_KEY: "secret-token" },
      getBaseUrl: () => "https://api.example.test/v2",
      fetchImpl: fetchSpy as unknown as typeof fetch,
      diagnostics: new Diagnostics({ output: { appendLine: (line) => invalidLines.push(line) } }),
    });
    expect(
      await invalidProvider.provideLanguageModelChatInformation(modelOptions(), listingToken()),
    ).toEqual([configured]);
    expect(invalidLines).toHaveLength(1);
    expect(invalidLines[0]).toContain("invalidEndpoint");

    const cancellation = createCancellationToken();
    cancellation.cancel();
    const cancelProvider = makeProvider({
      model: configured,
      placeholder: "MY_TEST_KEY",
      env: { MY_TEST_KEY: "secret-token" },
      getBaseUrl: () => "https://api.example.test/v1",
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });
    expect(
      await cancelProvider.provideLanguageModelChatInformation(modelOptions(), cancellation.token),
    ).toEqual([configured]);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("falls back on network errors without leaking details", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("connect failed with Authorization: Bearer secret-token");
    });
    const configured = makeModel("https://api.example.test/v1");
    const lines: string[] = [];
    const provider = makeProvider({
      model: configured,
      placeholder: "MY_TEST_KEY",
      env: { MY_TEST_KEY: "secret-token" },
      getBaseUrl: () => "https://api.example.test/v1",
      fetchImpl: fetchImpl as unknown as typeof fetch,
      diagnostics: new Diagnostics({ output: { appendLine: (line) => lines.push(line) } }),
    });

    const models = await provider.provideLanguageModelChatInformation(modelOptions(), listingToken());

    expect(models).toEqual([configured]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("networkError");
    expect(lines[0]).toContain("api.example.test");
    expect(lines[0]).not.toContain("secret-token");
    expect(lines[0]).not.toContain("connect failed");
  });
});
