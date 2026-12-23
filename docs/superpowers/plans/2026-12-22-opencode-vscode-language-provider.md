# OpenCode VS Code Language Model Provider Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Build and locally install a VS Code extension that exposes the configured OpenCode chat models through the Model Picker and reads credentials from the VS Code process environment.

**Architecture:** Register the 10 static vendor IDs required by VS Code, load model metadata from OpenCode JSONC, and use a separate override file only for environment-variable names. A typed catalog and request serializer feed a cancellable OpenAI-compatible Chat Completions client with incremental SSE parsing; VS Code file/config changes refresh the catalog.

**Tech Stack:** TypeScript, VS Code extension API 1.151.1, Node.js, `jsonc-parser`, esbuild, Vitest, `@vscode/test-electron` with Mocha, and `@vscode/vsce`.

**Spec:** [2026-12-22-opencode-vscode-language-provider-design.md](../specs/2026-12-22-opencode-vscode-language-provider-design.md)

## Global Constraints

- Minimum editor baseline: VS Code 1.151.1; use the stable `languageModelChatProviders` contribution and `vscode.lm.registerLanguageModelChatProvider`.
- Keep the extension separate at `C:\Users\dsm\.config\opencode\vscode-provider`; do not modify the C++ application repository or `opencode.jsonc`.
- Register exactly these vendor IDs, with manifest display names equal to IDs: `freemodel-dev`, `orcarouter_another`, `100milionseek`, `amd-cn-radeon`, `SenseNova`, `nvidia_mirror`, `tokenrouter`, `openai-compatible`, `agnes`, `ant-ling`.
- Recognize only exact OpenCode `{env:NAME}` placeholders; `provider-env.jsonc` overrides may contain variable names or explicit `null`, never key values. Read a key value from `process.env` for each request.
- Never use, persist, echo, or log non-placeholder `options.apiKey` values, environment values, request/response bodies, headers, or provider error text.
- Only permit HTTPS or the specified loopback HTTP targets; reject redirects and do not resolve arbitrary hostnames to classify loopback.
- Include non-tool text chat models; advertise image input only when declared; exclude non-text output models and unsupported content rather than silently dropping it.
- The target directory is not currently a Git worktree; do not initialize a repository or create commits without an explicit request.

## Review Focus

- Malformed or partially written JSONC must preserve last-known-good source/catalog state; test in Task 6.
- Literal or malformed `options.apiKey` strings must never become credentials or variable names; test in Task 2.
- URL tricks, non-loopback HTTP, redirects, and arbitrary DNS names must not receive credentials; test in Task 4.
- Mixed text/image/tool messages and unsupported MIME/content must fail explicitly without data loss; test in Task 4.
- Fragmented or malformed SSE and cancellation must not emit incomplete/duplicate tool calls; test in Task 5.

---

### Task 1: Create the Extension Shell and Static Vendor Contract

**Files:**
- Create: `package.json`
- Create: `package-lock.json`
- Create: `tsconfig.json`
- Create: `esbuild.mjs`
- Create: `.vscodeignore`
- Create: `src/extension.ts`
- Create: `src/constants.ts`
- Create: `resources/provider-env.template.jsonc`
- Test: `test/unit/manifest.test.ts`

**Interfaces:**
- Produces a compileable entrypoint stub in `src/extension.ts` and `VENDOR_IDS` in `src/constants.ts` as a readonly tuple containing the 10 IDs listed in Global Constraints.
- Produces extension manifest contributions for those vendors and the `opencodeLanguageProvider.configPath` setting. Empty setting value means use `%USERPROFILE%\.config\opencode\opencode.jsonc`.
- Produces a JSONC template with exactly one `apiKeyEnv` object and each current vendor ID mapped to `""`.

- [x] **Step 1: Define the package scripts and installable toolchain.** Add `compile`, `watch`, `test:unit`, `test:extension`, `test`, and `package` scripts. Use esbuild to bundle `src/extension.ts` to `dist/extension.js`, externalizing `vscode`; pin dependencies in the lockfile.
- [x] **Step 2: Write `test/unit/manifest.test.ts`.** Assert the contribution list and `VENDOR_IDS` contain exactly the same 10 IDs, every manifest `displayName` equals its vendor ID, the minimum VS Code engine is 1.151.1, the config setting defaults to `""`, and the template has blank values for all IDs and no credential values.
- [x] **Step 3: Run `npm run test:unit -- test/unit/manifest.test.ts` and verify it fails because the manifest/constants/template are not yet implemented.**
- [x] **Step 4: Implement the manifest, TypeScript build configuration, constants, packaged template, and compileable no-op `activate(_context: vscode.ExtensionContext): void` entrypoint.** Declare `onStartupFinished` activation so registration and config diagnostics are available after editor startup. Add test-only dependencies for Vitest and VS Code extension-host tests.
- [x] **Step 5: Run `npm run test:unit -- test/unit/manifest.test.ts` and `npm run compile`; both must pass.**

### Task 2: Parse OpenCode Configuration and Resolve Credentials

**Files:**
- Create: `src/config/types.ts`
- Create: `src/config/jsonc.ts`
- Create: `src/config/openCode.ts`
- Create: `src/config/providerEnv.ts`
- Test: `test/unit/openCode.test.ts`
- Test: `test/unit/providerEnv.test.ts`

**Interfaces:**
- `parseJsonc(text: string, sourceLabel: string): unknown` accepts comments/trailing commas and raises a safe error containing only the source label, parser code, and 1-based line/column.
- `parseOpenCodeConfig(text: string): ParsedOpenCodeConfig` parses JSONC and returns provider IDs, base URLs, model metadata, and only an extracted optional environment-variable name; it never returns raw `options.apiKey`.
- `parseProviderEnvConfig(text: string): ProviderEnvOverrides` accepts exactly the top-level `apiKeyEnv` key, known vendor IDs, and values of `""`, `null`, or a valid environment-variable name.
- `selectCredential(providerId: string, placeholderName: string | undefined, overrides: ProviderEnvOverrides): CredentialSelection` returns `{ kind: "environment", variableName }`, `{ kind: "none" }`, or `{ kind: "missing" }`. Non-empty override wins, then exact placeholder; `null` selects no-auth.
- `readCredential(selection: CredentialSelection, env: NodeJS.ProcessEnv): CredentialResult` returns the current environment value or a safe missing/empty-variable error, without embedding the value in error text.

- [x] **Step 1: Write parser tests.** Cover JSONC comments, all expected fields, exact `{env:NAME}` matching, model-map identity, malformed source JSONC, and literal/malformed `apiKey` values being ignored and absent from parsed output.
- [x] **Step 2: Run `npm run test:unit -- test/unit/openCode.test.ts` and verify the expected failures.**
- [x] **Step 3: Write credential-map tests.** Cover valid/invalid root keys, unknown provider IDs, invalid variable names, override-over-placeholder precedence, blank fallback, `null` no-auth selection, missing mapping, and unset/empty environment values.
- [x] **Step 4: Run `npm run test:unit -- test/unit/providerEnv.test.ts` and verify the expected failures.**
- [x] **Step 5: Implement the parsers and resolver using `jsonc-parser`.** Keep source parsing and override parsing separate; report line/column and safe field names only. The parser must not retain any non-placeholder key string.
- [x] **Step 6: Run `npm run test:unit -- test/unit/openCode.test.ts test/unit/providerEnv.test.ts`; all tests must pass.**

### Task 3: Build Model Catalogs and Token Estimates

**Files:**
- Create: `src/catalog.ts`
- Create: `src/tokenCount.ts`
- Test: `test/unit/catalog.test.ts`
- Test: `test/unit/tokenCount.test.ts`

**Interfaces:**
- `buildCatalog(config: ParsedOpenCodeConfig): CatalogResult` returns one descriptor list per statically declared vendor plus safe diagnostics for undeclared providers or skipped models.
- Each `ModelDescriptor` extends `vscode.LanguageModelChatInformation` and adds `vendorId`, upstream `modelId`, endpoint `baseUrl`, and validated body overrides.
- `estimateTokenCount(input: string | vscode.LanguageModelChatRequestMessage): number` implements the local approximation for the VS Code API's `provideTokenCount` input shape.

- [x] **Step 1: Write catalog tests.** Assert model `id` is the OpenCode map key; upstream ID uses configured `id` or key; `name`, `family`, and `version` use their specified fallbacks; limits split into input/output budgets; non-tool models remain listed; image input requires explicit modality; non-text output and invalid limits are skipped; unsupported provider/model body keys omit the required scope; undeclared provider IDs are diagnosed.
- [x] **Step 2: Run `npm run test:unit -- test/unit/catalog.test.ts` and verify the expected failures.**
- [x] **Step 3: Implement `buildCatalog` with output modalities, capability flags, token limits, static vendor IDs, and the `reasoning_effort` / `preserve_thinking` allowlist.**
- [x] **Step 4: Write token-estimate tests.** Assert `ceil(UTF-8 byte length / 3)` for strings/text/JSON and tool content, 1024 tokens per image or unknown non-text part, one count per part, and no clipping to the model limit.
- [x] **Step 5: Run `npm run test:unit -- test/unit/tokenCount.test.ts` and verify the expected failures.**
- [x] **Step 6: Implement `estimateTokenCount` and run `npm run test:unit -- test/unit/catalog.test.ts test/unit/tokenCount.test.ts`; all tests must pass.**

### Task 4: Validate Endpoints and Serialize Requests

**Files:**
- Create: `src/chat/endpoint.ts`
- Create: `src/chat/serialize.ts`
- Create: `src/chat/types.ts`
- Test: `test/unit/endpoint.test.ts`
- Test: `test/unit/serialize.test.ts`

**Interfaces:**
- `resolveChatCompletionsUrl(baseUrl: string): URL` applies the exact path normalization rules in the spec.
- `validateEndpoint(url: URL): URL` rejects unsafe schemes/URL components and returns the canonical URL; exact `localhost` becomes `127.0.0.1`.
- `serializeMessages(messages: readonly vscode.LanguageModelChatRequestMessage[], imageInput: boolean): OpenAIMessage[]` maps supported parts and throws a safe typed error for unsupported content.
- `buildRequestBody(model: ModelDescriptor, messages: OpenAIMessage[], options: vscode.ProvideLanguageModelChatResponseOptions): OpenAIChatRequest` combines validated overrides with protocol-owned fields, with protocol fields taking precedence.

- [x] **Step 1: Write URL tests.** Cover root, `/v1`, and existing `/chat/completions` paths; trailing slashes; unsupported terminal paths; HTTPS; loopback IPv4 `/8`, `::1`, exact `localhost` canonicalization; userinfo/query/fragment; non-loopback HTTP; and arbitrary DNS names, including names that resolve to loopback.
- [x] **Step 2: Run `npm run test:unit -- test/unit/endpoint.test.ts` and verify the expected failures.**
- [x] **Step 3: Write serialization tests.** Cover user text, `text/*`, valid JSON, declared image data URI, assistant tool call, tool-result message, mixed content, unsupported part/MIME, and explicit errors for images on models without image capability.
- [x] **Step 4: Run `npm run test:unit -- test/unit/serialize.test.ts` and verify the expected failures.**
- [x] **Step 5: Implement endpoint validation and serialization.** Never resolve arbitrary names for HTTP loopback classification; never forward credentials across redirects. Reject unsupported body overrides before building the request.
- [x] **Step 6: Run `npm run test:unit -- test/unit/endpoint.test.ts test/unit/serialize.test.ts`; all tests must pass.**

### Task 5: Implement SSE Streaming and Chat Provider Requests

**Files:**
- Create: `src/chat/sse.ts`
- Create: `src/chat/provider.ts`
- Test: `test/unit/sse.test.ts`
- Test: `test/unit/provider.test.ts`

**Interfaces:**
- `parseChatCompletionSse(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<ChatStreamEvent>` yields text and complete tool-call events.
- `OpenAICompatibleProvider` implements `vscode.LanguageModelChatProvider<ModelDescriptor>`, uses injected catalog/credential/HTTP dependencies for tests, and implements `provideLanguageModelChatInformation(options, token)`, `provideLanguageModelChatResponse(model, messages, options, progress, token)`, and `provideTokenCount(model, text, token)` with the VS Code 1.151.1 signatures.
- `ChatStreamEvent` is either `{ kind: "text"; value: string }` or `{ kind: "toolCall"; callId: string; name: string; input: object }`.

- [x] **Step 1: Write SSE tests.** Cover arbitrary UTF-8 chunk boundaries, text deltas, tool-call interleaving by index, ordered arguments, one-time emission, `finish_reason` plus `[DONE]`, clean EOF after finish, malformed JSON/arguments, missing terminal completion, `[DONE]` without finish, deltas after completion, and abort.
- [x] **Step 2: Run `npm run test:unit -- test/unit/sse.test.ts` and verify the expected failures.**
- [x] **Step 3: Implement incremental SSE parsing.** Do not emit tool calls until stream completion and complete JSON arguments are validated; on malformed/incomplete calls fail without emitting partial tool calls.
- [x] **Step 4: Write provider tests using a local mock HTTP server.** Assert bearer credentials are read at request time, null auth sends no Authorization header only to loopback, redirects and non-2xx statuses fail safely, errors do not include response text or secrets, text/tool response parts stream once, and cancellation aborts the HTTP request.
- [x] **Step 5: Run `npm run test:unit -- test/unit/provider.test.ts` and verify the expected failures.**
- [x] **Step 6: Implement `OpenAICompatibleProvider` using `fetch` with manual redirects, cancellation propagation, request serialization, SSE parsing, and safe status-only errors.**
- [x] **Step 7: Run `npm run test:unit -- test/unit/sse.test.ts test/unit/provider.test.ts`; all tests must pass.**

### Task 6: Register Vendors and Add Hot-Reload Lifecycle

**Files:**
- Create: `src/extension.ts`
- Create: `src/config/store.ts`
- Create: `src/diagnostics.ts`
- Test: `test/extension/extension.test.ts`

**Interfaces:**
- `ConfigStore.start(): Promise<void>` loads source and override config, creates the override file from the packaged template only if absent, and starts watchers.
- `ConfigStore.onDidChangeCatalog: vscode.Event<CatalogResult>` fires only after a valid catalog replacement.
- `activate(context: vscode.ExtensionContext): Promise<void>` creates diagnostics, starts the store, and registers one `OpenAICompatibleProvider` plus one change emitter for each vendor.

- [x] **Step 1: Write extension-host tests with temporary source/override files.** Assert `vscode.lm.selectChatModels({ vendor })` enumerates contributed models, a valid source edit refreshes the models, invalid source JSONC retains the previous catalog, invalid override JSONC retains last-good overrides after startup, invalid override JSONC at startup uses placeholder fallback, warning notifications are deduplicated, and a missing override file is created without overwriting existing content.
- [x] **Step 2: Run `npm run test:extension` and verify the expected failures.**
- [x] **Step 3: Implement the config store and watcher lifecycle.** Watch parent directories so replacement/deletion/recreation is observed; debounce changes; rebind the source watcher when `opencodeLanguageProvider.configPath` changes; retain last-known-good state on invalid input.
- [x] **Step 4: Implement diagnostics.** Use a dedicated output channel and a warning notification with a “Show Output” action; deduplicate identical warnings until the file changes or becomes valid; include no source excerpts or credential values.
- [x] **Step 5: Implement `activate` and per-vendor registration.** Fire each affected provider's `onDidChangeLanguageModelChatInformation` event after a valid model-catalog change.
- [x] **Step 6: Run `npm run test:extension` and `npm run test`; all unit and extension-host tests must pass.**

### Task 7: Document, Package, Install, and Verify

**Files:**
- Create: `README.md`
- Modify: `package.json`
- Create: `dist/opencode-vscode-language-provider-<version>.vsix`

**Interfaces:**
- `README.md` documents installation, the config-path setting, `provider-env.jsonc` semantics, starting VS Code from the PowerShell process that owns the environment variables, supported modalities, and safe troubleshooting.
- `npm run package` produces a VSIX containing runtime files and the blank template, excluding source tests and development dependencies.

- [x] **Step 1: Write `README.md` with installation, config path, override-file, PowerShell environment inheritance, supported model, and troubleshooting instructions.** Confirm it never requests/publishes secret values and explains that the extension does not modify OpenCode configuration.
- [x] **Step 2: Run `npm run test` and `npm run compile`; record exit codes and test totals before packaging.**
- [x] **Step 3: Package with `npm run package` and verify the VSIX manifest contains all 10 vendor IDs and no tests, environment values, or local secret files.**
- [x] **Step 4: Install the VSIX into the VS Code Stable `Default` profile with `code --install-extension <vsix> --profile Default`; reload VS Code.**
- [x] **Step 5: Verify the Model Picker shows the expected models and capability flags; do not send requests to real provider endpoints. Confirm extension-host tests used dummy keys and that the installed VS Code process has the intended environment-variable names without displaying values.**

## Plan Self-Review

- **Spec coverage:** Configuration parsing, credential-source precedence, metadata/capabilities, token estimates, endpoint validation, request serialization, SSE, cancellation, diagnostics, hot reload, testing, packaging, installation, and Model Picker validation each have an owning task.
- **Step scan:** Tasks 1-6 contain a failing-test cycle followed by bounded implementation and passing-test commands. The setup task first installs the test runner and defines package scripts; Task 7 uses documentation and packaging acceptance checks because it adds no runtime behavior.
- **Type consistency:** Parsed provider configuration feeds the catalog; catalog descriptors feed endpoint/request/provider code; the provider implements the inspected VS Code 1.151.1 signatures, including `provideTokenCount(model, text, token)`.
- **Review Focus:** All five listed input/failure classes have explicit tests in their owning tasks.
- **Proportion:** Seven tasks separate scaffolding, config, catalog, transport, streaming, lifecycle, and packaging; no task creates product behavior without a focused test.
