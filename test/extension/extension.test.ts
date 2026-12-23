import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "mocha";
import * as vscode from "vscode";
import type { CatalogResult } from "../../src/catalog";
import { ConfigStore } from "../../src/config/store";
import { Diagnostics } from "../../src/diagnostics";

const ROOT = process.env.OPENCODE_TEST_EXTENSION_ROOT ?? path.resolve(__dirname, "../../..");
const VENDOR = "freemodel-dev" as const;

const tempDirs: string[] = [];
const stores: ConfigStore[] = [];
const servers: http.Server[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) {
    store.dispose();
  }
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
  await delay(120);
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 });
  }
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-vscode-provider-"));
  tempDirs.push(dir);
  return dir;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  description: string,
  probe: () => T | undefined | false | null | Promise<T | undefined | false | null>,
  timeoutMs = 8000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${description}`);
    }
    await delay(40);
  }
}

const MODEL_A = { name: "Model A", limit: { context: 2000, output: 200 } };
const MODEL_B = { name: "Model B", limit: { context: 4000, output: 400 }, tool_call: true };

function sourceConfig(
  models: Record<string, unknown>,
  extra: { baseUrl?: string; apiKey?: string } = {},
): string {
  const provider: Record<string, unknown> = {
    options: {
      baseURL: extra.baseUrl ?? "https://api.example.test/v1",
      ...(extra.apiKey === undefined ? {} : { apiKey: extra.apiKey }),
    },
    models,
  };
  return JSON.stringify({ provider: { [VENDOR]: provider } }, null, 2);
}

interface MockProviderServer {
  baseUrl: string;
  upstreamIds: string[];
  fail: boolean;
  readonly requests: Array<{
    readonly method: string | undefined;
    readonly url: string | undefined;
    readonly authorization: string | undefined;
    readonly accept: string | undefined;
  }>;
}

async function startMockProviderServer(): Promise<MockProviderServer> {
  const state: MockProviderServer = {
    baseUrl: "",
    upstreamIds: ["model-a", "upstream-new"],
    fail: false,
    requests: [],
  };
  const server = http.createServer((request, response) => {
    state.requests.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization,
      accept: request.headers.accept,
    });
    if (request.method === "GET" && request.url === "/v1/models") {
      if (state.fail) {
        response.writeHead(503, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "raw mock failure" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: state.upstreamIds.map((id) => ({ id })) }));
      return;
    }
    if (request.method === "POST" && request.url === "/v1/chat/completions") {
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(
          [
            'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}',
            "",
            'data: {"choices":[{"index":0,"delta":{"content":""},"finish_reason":"stop"}]}',
            "",
            "data: [DONE]",
            "",
            "",
          ].join("\n"),
        );
      });
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end("{}");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  state.baseUrl = `http://127.0.0.1:${address.port}/v1`;
  return state;
}

interface StoreHarness {
  readonly store: ConfigStore;
  readonly sourcePath: string;
  readonly overridePath: string;
  readonly lines: string[];
  readonly warnings: string[];
}

async function createStore(options: {
  sourceText?: string;
  overrideText?: string;
  getPath?: () => string;
  defaultPath?: string;
  subscribe?: (listener: () => void) => vscode.Disposable;
}): Promise<StoreHarness> {
  const dir = makeTempDir();
  const sourcePath = path.join(dir, "opencode.jsonc");
  if (options.sourceText !== undefined) {
    fs.writeFileSync(sourcePath, options.sourceText, "utf8");
  }
  const overridePath = path.join(dir, "provider-env", "provider-env.jsonc");
  if (options.overrideText !== undefined) {
    fs.mkdirSync(path.dirname(overridePath), { recursive: true });
    fs.writeFileSync(overridePath, options.overrideText, "utf8");
  }

  const lines: string[] = [];
  const warnings: string[] = [];
  const diagnostics = new Diagnostics({
    output: { appendLine: (line) => lines.push(line) },
    showWarning: (message) => warnings.push(message),
  });
  const store = new ConfigStore({
    extensionPath: ROOT,
    getConfigPath: options.getPath ?? (() => sourcePath),
    defaultConfigPath: options.defaultPath ?? sourcePath,
    overridePath,
    diagnostics,
    debounceMs: 30,
    ...(options.subscribe === undefined ? {} : { subscribeConfigPathChanges: options.subscribe }),
  });
  stores.push(store);
  return { store, sourcePath, overridePath, lines, warnings };
}

async function startStore(store: ConfigStore): Promise<void> {
  await store.start();
  // VS Code file watchers are created asynchronously; allow them to settle before editing files.
  await delay(300);
}

describe("ConfigStore", () => {
  it("creates a missing override file from the packaged template without overwriting existing content", async () => {
    const fresh = await createStore({ sourceText: sourceConfig({ "model-a": MODEL_A }) });
    await startStore(fresh.store);

    const template = fs.readFileSync(
      path.join(ROOT, "resources", "provider-env.template.jsonc"),
      "utf8",
    );
    assert.equal(fs.readFileSync(fresh.overridePath, "utf8"), template);
    const templateValues = Object.values(fresh.store.getOverrides().apiKeyEnv);
    assert.equal(templateValues.length, 10);
    assert.ok(templateValues.every((value) => value === ""));
    assert.equal(fresh.warnings.length, 0);

    const existingText = '{ "apiKeyEnv": { "freemodel-dev": "EXISTING_KEY" } }\n';
    const existing = await createStore({
      sourceText: sourceConfig({ "model-a": MODEL_A }),
      overrideText: existingText,
    });
    await startStore(existing.store);
    assert.equal(fs.readFileSync(existing.overridePath, "utf8"), existingText);
    assert.equal(existing.store.getOverrides().apiKeyEnv[VENDOR], "EXISTING_KEY");
    assert.equal(existing.warnings.length, 0);
  });

  it("uses placeholder fallback for invalid override JSONC at startup and retains last-known-good overrides", async () => {
    const harness = await createStore({
      sourceText: sourceConfig({ "model-a": MODEL_A }, { apiKey: "{env:SOURCE_KEY}" }),
      overrideText: '{ "apiKeyEnv": { broken',
    });
    await startStore(harness.store);

    assert.equal(harness.warnings.length, 1);
    assert.match(harness.warnings[0], /provider-env\.jsonc/);
    assert.ok(!harness.warnings[0].includes("broken"));
    assert.ok(!harness.lines.join("\n").includes("broken"));
    assert.deepEqual(Object.keys(harness.store.getOverrides().apiKeyEnv), []);
    assert.equal(harness.store.getPlaceholderName(VENDOR), "SOURCE_KEY");

    let catalogEvents = 0;
    harness.store.onDidChangeCatalog(() => {
      catalogEvents += 1;
    });
    let overrideEvents = 0;
    harness.store.onDidChangeOverrides(() => {
      overrideEvents += 1;
    });

    fs.writeFileSync(
      harness.overridePath,
      '{ "apiKeyEnv": { "freemodel-dev": "OVERRIDE_KEY" } }',
      "utf8",
    );
    await waitFor(
      "override mapping to apply",
      () => harness.store.getOverrides().apiKeyEnv[VENDOR] === "OVERRIDE_KEY",
    );
    assert.equal(overrideEvents, 1);

    fs.writeFileSync(harness.overridePath, "{ not valid json", "utf8");
    await waitFor("warning for the invalid override edit", () => harness.warnings.length >= 2);
    assert.equal(harness.store.getOverrides().apiKeyEnv[VENDOR], "OVERRIDE_KEY");
    assert.equal(catalogEvents, 0);
    assert.equal(overrideEvents, 1);
  });

  it("deduplicates identical source warnings until the file changes or becomes valid", async () => {
    const invalid = '{ "provider": [ }';
    const harness = await createStore({
      sourceText: sourceConfig({ "model-a": MODEL_A }),
      overrideText: '{ "apiKeyEnv": {} }',
    });
    await startStore(harness.store);
    assert.equal(harness.warnings.length, 0);

    fs.writeFileSync(harness.sourcePath, invalid, "utf8");
    await waitFor("first source warning", () => harness.warnings.length === 1);
    const linesAfterFirst = harness.lines.length;

    fs.writeFileSync(harness.sourcePath, `${invalid}\n\n`, "utf8");
    await waitFor("the identical invalid source to be re-read", () => harness.lines.length > linesAfterFirst);
    assert.equal(harness.warnings.length, 1);

    fs.writeFileSync(harness.sourcePath, sourceConfig({ "model-b": MODEL_B }), "utf8");
    await waitFor("the valid replacement catalog", () =>
      harness.store.getModels(VENDOR).some((model) => model.id === "model-b"),
    );

    fs.writeFileSync(harness.sourcePath, invalid, "utf8");
    await waitFor("warning again after the file was valid", () => harness.warnings.length === 2);
  });

  it("retains the last-known-good catalog on invalid source JSONC and fires change events only for valid replacements", async () => {
    const harness = await createStore({
      sourceText: sourceConfig({ "model-a": MODEL_A }),
      overrideText: '{ "apiKeyEnv": {} }',
    });
    const events: CatalogResult[] = [];
    harness.store.onDidChangeCatalog((catalog) => events.push(catalog));
    await startStore(harness.store);

    assert.deepEqual(
      harness.store.getModels(VENDOR).map((model) => model.id),
      ["model-a"],
    );
    assert.equal(events.length, 1);

    fs.writeFileSync(harness.sourcePath, '{ "provider": { ', "utf8");
    await waitFor("invalid source warning", () => harness.warnings.length === 1);
    assert.match(harness.warnings[0], /opencode\.jsonc/);
    assert.deepEqual(
      harness.store.getModels(VENDOR).map((model) => model.id),
      ["model-a"],
    );
    assert.equal(events.length, 1);

    fs.writeFileSync(harness.sourcePath, sourceConfig({ "model-b": MODEL_B }), "utf8");
    await waitFor("valid catalog replacement", () =>
      harness.store.getModels(VENDOR).some((model) => model.id === "model-b"),
    );
    assert.deepEqual(
      harness.store.getModels(VENDOR).map((model) => model.id),
      ["model-b"],
    );
    assert.equal(events.length, 2);
    const model = harness.store.getModels(VENDOR)[0];
    assert.equal(model.name, "Model B");
    assert.equal(model.maxInputTokens, 3600);
    assert.equal(model.maxOutputTokens, 400);
  });

  it("rebinds the source watcher and reloads when the configured config path changes", async () => {
    const dir = makeTempDir();
    const pathA = path.join(dir, "a.jsonc");
    const pathB = path.join(dir, "b.jsonc");
    fs.writeFileSync(pathA, sourceConfig({ "model-a": MODEL_A }), "utf8");
    fs.writeFileSync(pathB, sourceConfig({ "model-b": MODEL_B }), "utf8");

    let current = pathA;
    let notify: (() => void) | undefined;
    const harness = await createStore({
      getPath: () => current,
      defaultPath: pathA,
      subscribe: (listener) => {
        notify = listener;
        return { dispose: () => undefined };
      },
    });
    await startStore(harness.store);
    assert.deepEqual(
      harness.store.getModels(VENDOR).map((model) => model.id),
      ["model-a"],
    );

    current = pathB;
    notify?.();
    await waitFor("models from the newly configured path", () =>
      harness.store.getModels(VENDOR).some((model) => model.id === "model-b"),
    );
    assert.deepEqual(
      harness.store.getModels(VENDOR).map((model) => model.id),
      ["model-b"],
    );

    fs.writeFileSync(pathA, sourceConfig({ "model-x": MODEL_A }), "utf8");
    await delay(500);
    assert.deepEqual(
      harness.store.getModels(VENDOR).map((model) => model.id),
      ["model-b"],
    );

    fs.writeFileSync(pathB, sourceConfig({ "model-y": MODEL_A }), "utf8");
    await waitFor("models from an edit to the newly configured path", () =>
      harness.store.getModels(VENDOR).some((model) => model.id === "model-y"),
    );
  });
});

describe("Registered language model provider", () => {
  it("enumerates live upstream models, refreshes on config edits, falls back on live failure, and keeps last-known-good on invalid edits", async function () {
    this.timeout(30000);
    const extension = vscode.extensions.getExtension("local-dev.opencode-vscode-language-provider");
    assert.ok(extension, "the extension should be loaded in the development host");
    await extension.activate();

    const configuration = vscode.workspace.getConfiguration("opencodeLanguageProvider");
    const originalConfigPath = configuration.inspect<string>("configPath")?.globalValue;
    const dir = makeTempDir();
    const sourcePath = path.join(dir, "opencode.jsonc");
    const server = await startMockProviderServer();
    const apiKey = "{env:OPENCODE_EXTENSION_TEST_KEY}";

    try {
      fs.writeFileSync(
        sourcePath,
        sourceConfig(
          { "model-a": MODEL_A, "stale-model": MODEL_A },
          { baseUrl: server.baseUrl, apiKey },
        ),
        "utf8",
      );
      await configuration.update("configPath", sourcePath, vscode.ConfigurationTarget.Global);

      const initialModels = await waitFor("selectChatModels to list live models", async () => {
        const models = await vscode.lm.selectChatModels({ vendor: VENDOR });
        const ids = models.map((model) => model.id);
        return ids.includes("model-a") && ids.includes("upstream-new") ? models : undefined;
      });
      assert.ok(initialModels.some((model) => model.id === "upstream-new"));
      assert.ok(!initialModels.some((model) => model.id === "stale-model"));
      const modelA = initialModels.find((model) => model.id === "model-a");
      assert.equal(modelA?.name, "Model A");
      assert.equal(modelA?.family, "model-a");
      assert.equal(modelA?.maxInputTokens, 1800);
      const upstreamNew = initialModels.find((model) => model.id === "upstream-new");
      assert.equal(upstreamNew?.name, "upstream-new");
      assert.equal(upstreamNew?.maxInputTokens, 119808);
      const initialListing = server.requests.find(
        (request) => request.method === "GET" && request.url === "/v1/models",
      );
      assert.equal(initialListing?.accept, "application/json");
      assert.equal(initialListing?.authorization, "Bearer extension-test-secret");

      server.upstreamIds = ["model-b", "extra-new"];
      fs.writeFileSync(
        sourcePath,
        sourceConfig({ "model-b": MODEL_B }, { baseUrl: server.baseUrl, apiKey }),
        "utf8",
      );
      const refreshedModels = await waitFor("selectChatModels to refetch after config edit", async () => {
        const models = await vscode.lm.selectChatModels({ vendor: VENDOR });
        const ids = models.map((model) => model.id);
        return ids.includes("model-b") && ids.includes("extra-new") ? models : undefined;
      });
      assert.ok(!refreshedModels.some((model) => model.id === "model-a"));
      const modelB = refreshedModels.find((model) => model.id === "model-b");
      assert.equal(modelB?.name, "Model B");
      assert.equal(modelB?.maxInputTokens, 3600);
      const extraNew = refreshedModels.find((model) => model.id === "extra-new");
      assert.equal(extraNew?.maxInputTokens, 119808);
      assert.ok(
        server.requests.filter((request) => request.method === "GET" && request.url === "/v1/models")
          .length >= 2,
        "the config edit should invalidate the cached live model list",
      );

      server.fail = true;
      fs.writeFileSync(
        sourcePath,
        sourceConfig({ "model-c": MODEL_A }, { baseUrl: server.baseUrl, apiKey }),
        "utf8",
      );
      const fallbackModels = await waitFor("selectChatModels to fall back to configured models", async () => {
        const models = await vscode.lm.selectChatModels({ vendor: VENDOR });
        return models.some((model) => model.id === "model-c") ? models : undefined;
      });
      assert.ok(!fallbackModels.some((model) => model.id === "extra-new"));

      fs.writeFileSync(sourcePath, "{ this is not valid JSONC", "utf8");
      await delay(900);
      const retainedModels = await vscode.lm.selectChatModels({ vendor: VENDOR });
      assert.ok(
        retainedModels.some((model) => model.id === "model-c"),
        "the last-known-good model list should be retained after invalid JSONC",
      );
    } finally {
      await configuration.update(
        "configPath",
        originalConfigPath ?? "",
        vscode.ConfigurationTarget.Global,
      );
    }
  });
});
