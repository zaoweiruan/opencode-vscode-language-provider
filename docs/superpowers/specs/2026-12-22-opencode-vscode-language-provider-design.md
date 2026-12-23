# OpenCode VS Code Language Model Provider

- Date: 2026-12-22
- Status: Approved for implementation
- Target: `C:\Users\dsm\.config\opencode\vscode-provider`
- VS Code baseline: 1.151.1

## Intent

Expose the configured OpenCode providers and compatible chat models in the VS Code Model Picker. Requests must use credentials read at runtime from PowerShell environment variables, without copying key values into extension files or VS Code model JSON.

## Goals

- Build a standalone, locally installable VS Code extension in the target directory.
- Register the 10 currently configured OpenCode provider groups through VS Code's static `languageModelChatProviders` contribution point and `vscode.lm.registerLanguageModelChatProvider`.
- Read provider IDs, endpoints, and model metadata from `%USERPROFILE%\.config\opencode\opencode.jsonc`.
- Resolve environment-variable names from exact `{env:NAME}` placeholders in OpenCode `options.apiKey`, with an extension-owned override map; read values only from `process.env`.
- Support OpenAI-compatible Chat Completions, streaming text, tool calls/results, cancellation, and image input where the model metadata declares it.
- Refresh provider/model metadata when the source file changes, without restarting VS Code.
- Package the extension as a local VSIX and install it in the active VS Code Stable `Default` profile after approval.

## Non-goals

- Do not modify OpenCode provider definitions, their literal `apiKey` values, or other OpenCode settings.
- Do not use `chatLanguageModels.json`, `${env:...}` interpolation, or VS Code's API-key prompt as a credential source.
- Do not execute provider-specific `npm` adapters or spawn the OpenCode CLI.
- Do not support Responses API, Anthropic Messages API, image/video generation, or arbitrary provider-specific authentication schemes in the first version.
- Do not publish the extension to the Marketplace or enable proposed APIs.
- Do not change the C++ application repository.

## Constraints and observed inputs

- The extension is a separate project at the user-selected path; the current C++ workspace contains no VS Code extension project.
- VS Code 1.151.1 declares the provider registration API and `languageModelChatProviders` contribution point in its stable extension API.
- VS Code requires each vendor to be declared statically in `package.json` before its provider can be registered. The first version supports the provider IDs present at design time; adding a new provider ID requires updating and reinstalling the extension.
- The OpenCode config currently has 10 provider groups. Their `options` contain a `baseURL` and `apiKey`; several `apiKey` fields use `{env:NAME}` placeholders, while others are non-placeholder values. The extension may recognize only the exact placeholder syntax and must never use any other `apiKey` value. Most endpoints use `/v1` URLs and OpenAI-compatible model definitions.
- Model entries contain `name`, `limit`, `tool_call`, `modalities`, and in some cases `body.reasoning_effort` or `settings.cache`. The config has one video-output model and models without declared tool support.
- Explicit `provider-env.jsonc` entries override exact OpenCode `{env:NAME}` placeholders; non-placeholder `apiKey` values are never credentials or variable-name sources.
- Extension-host environment variables are inherited when VS Code starts. Changes made in a PowerShell profile after VS Code has started require restarting VS Code from that PowerShell process to become visible.
- The active VS Code Stable process currently uses the `Default` profile and the standard `%APPDATA%\Code` user-data directory.
- API keys must never be persisted, interpolated into logs, or included in errors. Only environment-variable names may be stored in `provider-env.jsonc`.

## Approaches considered

1. **Dynamic local provider extension — selected.** Read OpenCode metadata at runtime, resolve environment-variable names from exact `{env:NAME}` placeholders with optional extension-file overrides, read values from the process environment, and call compatible endpoints directly. This meets the runtime credential requirement and avoids duplicating the provider catalog.
2. **Static `chatLanguageModels.json` BYOK entries.** Rejected because the supported secure-input flow stores keys in VS Code Secret Storage rather than dynamically reading PowerShell variables.
3. **OpenCode CLI or configured npm adapters as a backend.** Rejected because it adds a second runtime dependency, executes configuration-selected adapter code, and is unnecessary for the configured OpenAI-compatible endpoints.

## Proposed behavior

### Configuration

- Default source path: `%USERPROFILE%\.config\opencode\opencode.jsonc`.
- Use a JSONC parser; allow an extension setting to override the source path.
- Read an extension-owned `%USERPROFILE%\.config\opencode\vscode-provider\provider-env.jsonc` file containing a map such as:

  ```json
  {
    "apiKeyEnv": {
      "freemodel-dev": "MY_FREEMODEL_VARIABLE",
      "openai-compatible": null
    }
  }
  ```

- The map stores variable names only. A non-empty string overrides the matching OpenCode placeholder; `null` explicitly requests no Authorization header and is allowed only for a loopback endpoint; an empty string or absent key falls back to an exact OpenCode placeholder. If neither source supplies a variable name, fail the request and direct the user to configure `apiKeyEnv`.
- If the file is absent, create it from a packaged template listing all 10 current provider IDs with blank values; never overwrite an existing file or guess mappings. An unset/empty mapped variable must name both the provider and variable. Only accept placeholders matching `^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$`; never use, persist, echo, or log any other `options.apiKey` value.
- Validate the override file as a whole: its only top-level key is `apiKeyEnv`; provider IDs must be among the statically declared vendors; each value is an empty string, `null`, or a valid environment-variable name. Unknown keys/IDs and other value types invalidate the whole file. On invalid edits retain its last-known-good contents; if invalid at startup, use an empty override map, continue to use exact placeholders, and report the parse/validation error. Changes to this file affect credential lookup on the next request and do not change the model catalog.
- The extension does not modify `opencode.jsonc`; `${env:...}` interpolation in VS Code model JSON is unrelated and not used.
- Declare these current vendor IDs statically in `package.json`, with each manifest `displayName` fixed to that exact vendor ID: `freemodel-dev`, `orcarouter_another`, `100milionseek`, `amd-cn-radeon`, `SenseNova`, `nvidia_mirror`, `tokenrouter`, `openai-compatible`, `agnes`, and `ant-ling`. Ignore runtime provider display-name changes; changing a vendor ID or manifest label requires updating and reinstalling the extension. Runtime config entries with undeclared IDs are not registered and produce an actionable warning.
- Read `process.env[variableName]` for each request. Environment values are not cached to disk.
- Watch both the source file and `provider-env.jsonc`, debounce changes, parse and validate before replacing state. On invalid source JSONC, retain the last-known-good source/catalog. On invalid override JSONC, follow the startup/last-known-good behavior above. Report parse/schema errors in a dedicated output channel and a warning notification with a “Show Output” action; deduplicate identical warnings until the file changes or becomes valid. Show only file path and line/column or safe field names, never source excerpts or credential-like values.
- After replacing a valid catalog, fire each affected provider's `onDidChangeLanguageModelChatInformation` event so VS Code refreshes the model picker.

### Model catalog and capabilities

- Register one VS Code vendor group per OpenCode provider ID; its static manifest display name is the vendor ID, not a runtime provider name.
- Map each model's VS Code `id` to its OpenCode model-map key; send a non-empty configured model `id` as the upstream request model ID, falling back to that key. Set `name` from the configured non-empty `name`, falling back to the key; set `family` from the configured non-empty `family`, falling back to the key; set `version` from a configured non-empty `version`, falling back to `"default"`.
- Read `modalities.input` and `modalities.output` as arrays of strings. If input modalities are absent, advertise text-only; advertise image input only when `"image"` is explicitly listed. Include a model only when output modalities are absent or contain `"text"` and no non-text output modality; skip explicit image/video/unknown output models with a diagnostic.
- Do not advertise tool calling unless `tool_call` is explicitly true.
- Include text-output chat models, including non-tool models marked `toolCalling: false`; VS Code may filter those from Agent sessions. This is the selected behavior.
- Exclude video-output models because the first version only implements text/tool response parts.
- Treat OpenCode `limit.context` as the total context budget and `limit.output` as the output budget. Set `maxOutputTokens = limit.output` and `maxInputTokens = limit.context - limit.output`; omit the model with a diagnostic if either value is missing/nonpositive or output exceeds context.
- Allow only `body.reasoning_effort` (one of `low`, `medium`, `high`, `xhigh`) and `body.preserve_thinking` (boolean), merging provider-level values first and model-level values second. If a provider-level body has an unsupported key, omit that provider's models; if a model-level body has one, omit that model. Report the unsupported key without its value. Generated protocol fields always take precedence. Never allow config overrides of `model`, `messages`, `tools`, `tool_choice`, `tool_calls`, `stream`, `stream_options`, `max_tokens`, `max_completion_tokens`, `n`, or `response_format`. `settings.cache` is not sent as an HTTP body field.
- Estimate token count by summing `ceil(UTF-8 byte length / 3)` for `LanguageModelTextPart.value`, decoded `text/*` and valid `application/json` data, and JSON-serialized tool-call/result content, plus 1024 tokens for each image or other non-text/unknown part. Count each part once; omit role/protocol overhead. Do not clip estimates to `maxInputTokens`; identify the value as approximate, not provider-reported usage.

### Request handling

- Resolve the model's provider endpoint from `options.baseURL`: trim trailing slashes; use the URL unchanged when its path ends in `/chat/completions`; append `/chat/completions` only when the path is empty, `/`, or ends in `/v1`; reject all other terminal paths instead of guessing.
- Validate the endpoint before every request: allow only HTTPS, except HTTP to loopback for local services. For HTTP, accept only IPv4 literals in `127.0.0.0/8`, IPv6 literal `::1`, or the exact hostname `localhost`; canonicalize `localhost` to `127.0.0.1` before connecting and never resolve arbitrary hostnames to decide whether they are loopback. Reject other hostnames, including names that happen to resolve to loopback, to prevent DNS rebinding. Reject URL userinfo, query, and fragment components. Disable redirects and surface 3xx responses as errors so credentials cannot be forwarded to an unvalidated host.
- Send standard OpenAI-compatible JSON with the model ID, messages, tools, streaming enabled, and supported model body overrides.
- Map VS Code roles to Chat Completions `system`, `user`, and `assistant`. Convert `LanguageModelTextPart.value` and UTF-8 `LanguageModelDataPart` with `text/*` MIME to text content; decode `application/json` data as UTF-8, require valid JSON, and serialize it as JSON text. For user-message image parts, require explicit image-input capability and `image/*` MIME, then encode bytes as a `data:<mime>;base64,...` `image_url`. Convert assistant `LanguageModelToolCallPart` to `tool_calls` using `callId`, `name`, and JSON-serialized `input`; convert user-message `LanguageModelToolResultPart` to a `tool` message with its `callId` and concatenated text/JSON content. Reject unsupported or unknown parts, non-image binary input, and non-text tool-result parts explicitly rather than dropping them.
- Parse server-sent events incrementally. Stream text as it arrives; assemble tool-call deltas by `index`, preserving first-seen order and concatenating argument fragments. Require a non-null `finish_reason` followed by `[DONE]` or clean EOF; `[DONE]` without `finish_reason`, a missing terminal marker, or deltas after completion are malformed. At completion require each call to have an ID, name, and valid JSON arguments; emit each complete call exactly once. Any malformed/incomplete call fails the response without emitting partial tool calls.
- Use an `AbortController` tied to the VS Code cancellation token. Surface network, HTTP, malformed-response, unsupported-content, and missing-credential failures explicitly.
- Implement the required token-count provider method with the documented local estimate; do not report estimated counts as exact provider usage.

### Security and privacy

- Inspect `options.apiKey` only to recognize an exact `{env:NAME}` placeholder; never treat any other value as a credential or variable name.
- Never log request headers, request/response bodies, environment values, or provider error text that could echo credentials.
- Diagnostics may include provider ID, model ID, endpoint host, HTTP status, and missing environment-variable name.
- Restrict requests to URLs in the parsed provider catalog; do not evaluate JavaScript, shell commands, npm package names, or arbitrary config expressions.

## Validation and acceptance

- Unit tests cover JSONC parsing, model metadata/capability conversion, environment-variable lookup, URL construction, request serialization, SSE text/tool-call assembly, cancellation, and error redaction.
- Extension-host integration tests use a local mock OpenAI-compatible HTTP server and dummy environment variables; tests make no requests to real provider endpoints and use no real keys.
- Verify `vscode.lm.selectChatModels` can enumerate the contributed vendor/models in VS Code 1.151.1.
- Verify missing/empty environment variables result in a clear request error and never use the OpenCode config's literal key.
- Verify config edits refresh the model catalog and invalid edits retain the last known-good catalog while notifying the user.
- Verify an undeclared provider ID is reported rather than silently registered, token budgets are correctly split, model-change events fire after valid edits, and redirects/unsafe URLs are rejected.
- Verify provider-key resolution precedence (override, exact placeholder, explicit loopback no-auth), that non-placeholder `options.apiKey` values are ignored, and that malformed override files retain the last-known-good map.
- Build, test, package a VSIX, install in VS Code Stable's `Default` profile, reload, and confirm the expected models appear in the Model Picker.

## Approval

- User approved this design on 2026-12-22. Implementation remains gated on approval of the implementation plan.
