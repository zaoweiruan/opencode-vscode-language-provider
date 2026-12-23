# Live Upstream Model Catalog Implementation Plan

- Date: 2026-12-23
- Spec: `docs/superpowers/specs/2026-12-23-live-upstream-models-design.md`
- Goal: Model Picker enumerates each provider's live `GET <baseURL>/models` list, enriched by configured metadata, with safe fallback and caching.

## Task 1: Models URL derivation

Files: `src/chat/endpoint.ts`, `test/unit/endpoint.test.ts`

- Add `resolveModelsUrl(baseUrl: string): URL`:
  - Parse with `new URL`; invalid URL throws `ChatRequestError("invalidEndpoint", ...)`.
  - Trim trailing slashes from pathname.
  - If pathname ends with `/chat/completions`, replace that suffix with `/models`.
  - Else if pathname is empty, ends with `/v1`, or is `/v1`, append `/models` (empty becomes `/models`).
  - Else throw `ChatRequestError("invalidEndpoint", "Provider base URL has an unsupported terminal path")`.
  - Caller runs `validateEndpoint`.
- Tests: add cases for root, `/`, `/v1`, `/v1/`, `/proxy/v1`, `/v1/chat/completions`, `/chat/completions`, and reject `/v2`, `/v1/models`, `/chat/completions/extra`, invalid URL.

## Task 2: Live model list cache and fetch

Files: new `src/liveModels.ts`, new `test/unit/liveModels.test.ts`

- Export `parseUpstreamModelIds(text: string): readonly string[] | undefined`:
  - Parse JSON; require object with `data` array.
  - Keep entries that are objects with a non-empty string `id`; ignore malformed entries.
  - Deduplicate preserving first occurrence.
  - Return `undefined` for invalid JSON/shape.
- Export `LiveModelListCache`:
  - Constructor options: `fetch`, `timeoutMs` (default 8000), `successTtlMs` (60000), `failureTtlMs` (15000), `now` (default Date.now).
  - Result shape: `{ ok: true; ids: readonly string[] }` or `{ ok: false; failure: { reason, status?, host? } }`.
  - Reasons: `redirect`, `httpError`, `networkError`, `malformedResponse`, `timeout`, `cancelled`.
  - `get(url, authorization, token)`:
    - Immediate cancellation returns `cancelled` without fetching or caching.
    - Serves cached result by URL within TTL.
    - Coalesces concurrent callers into one in-flight fetch.
    - Per-caller cancellation resolves only that caller as `cancelled`; aborts shared fetch only when no waiters remain, and never caches cancelled/abandoned fetches.
    - Request: `GET`, `Accept: application/json`, optional `Authorization` header, `redirect: "manual"`.
    - 3xx -> `redirect`; non-2xx -> `httpError` (discard body); valid JSON -> success; invalid -> `malformedResponse`.
    - Timeout aborts at `timeoutMs` -> `timeout`. Network/abort errors -> `networkError`.
    - Cache successes for `successTtlMs`, failures for `failureTtlMs`, keyed by request URL.
  - `invalidate()` clears cache and aborts/discards any in-flight request without caching it.
- Tests: parsing/dedup/malformed; header/URL behavior; redirect/non-2xx/malformed/network/timeout; cache success/failure TTLs with injected `now`; invalidation; in-flight coalescing; cancellation resolving caller, aborting when last waiter cancels, and not caching cancellation; no secret in returned failure objects.

## Task 3: Merge live IDs with configured descriptors

Files: `src/catalog.ts`, `test/unit/catalog.test.ts`

- Export default constants `LIVE_DEFAULT_MAX_INPUT_TOKENS = 119808`, `LIVE_DEFAULT_MAX_OUTPUT_TOKENS = 8192`.
- Export `mergeLiveModels(configured, upstreamIds, vendorId, baseUrl)`:
  - Filter configured descriptors to `vendorId` and group by `modelId`.
  - Iterate `upstreamIds`, skipping duplicates already seen (defensive).
  - If upstream ID matches configured `modelId`, emit all configured descriptors for that modelId unchanged (picker `id`, metadata preserved).
  - Otherwise emit default descriptor: `id`, `modelId`, `name`, `family` = upstream ID; `vendorId`; `baseUrl`; `version = "default"`; limits from defaults; `capabilities: { toolCalling: true }`; `bodyOverrides: {}`.
  - Configured models whose `modelId` is absent from upstream IDs are omitted.
  - Guard against duplicate picker IDs (skip a default whose ID is already used by an emitted/reserved configured descriptor).
- Tests: order, dedupe, configured enrichment, omission of stale configured models, multiple aliases mapping to one upstream ID, default values and capabilities.

## Task 4: Provider live listing, diagnostics, invalidation

Files: `src/chat/provider.ts`, `src/diagnostics.ts`, `src/extension.ts`, `src/config/store.ts`

- `Diagnostics`: add `writeOnce(key, signature, line)` that writes a line to output only when `signature` differs from the last recorded for `key`.
- `ProviderDependencies`: add optional `getBaseUrl?: () => string | undefined`, `diagnostics?` (`writeOnce`, `clear`), and construct an internal `LiveModelListCache` using `fetch`/`fetch`.
- `OpenAICompatibleProvider.provideLanguageModelChatInformation` becomes async:
  - If `getBaseUrl` is absent, return configured vendor models unchanged (keeps existing synchronous behavior for embedders/tests).
  - Resolve `resolveModelsUrl(baseUrl)` + `validateEndpoint`; failure -> safe diagnostic + configured models.
  - Resolve credential using existing `selectCredential`/`readCredential`; credential error or HTTPS no-auth -> diagnostic + configured models.
  - Fetch live IDs via cache with `Authorization: Bearer <value>` only for `value` credentials; loopback explicit no-auth sends none.
  - On `cancelled`: return configured models without diagnostic.
  - On other failure: `diagnostics.writeOnce("live:<vendor>", signature, safeLine)` with provider ID, failure category, HTTP status, host when available; no body/headers/secrets/raw messages; return configured models.
  - On success: `diagnostics.clear("live:<vendor>")`; return `mergeLiveModels(configured, ids, vendorId, baseUrl)`.
- Add `invalidateLiveModels()` on provider: invalidates cache and clears its diagnostic key.
- `ConfigStore`: expose `onDidChangeOverrides` event fired when valid override mapping is applied; dispose emitter.
- `extension.ts`: keep provider instances; call `invalidateLiveModels()` for all providers on catalog change and override change; wire `getBaseUrl` from store (`sourceConfig.providers[vendorId]?.baseUrl`) and `diagnostics`.
- Tests in `provider.test.ts`: local server `/models`; verify GET + headers + auth, merged order, upstream default descriptor, fallback on 404/redirect/invalid JSON/missing credential/invalid endpoint/network error, diagnostics content excludes secrets/bodies and dedupes, cache hit and `invalidateLiveModels()` refetch, cancellation doesn't fetch/cache.

## Task 5: Extension-host integration test and docs

Files: `test/extension/extension.test.ts`, `test/extension/runTests.js`, `README.md`

- Update extension test to run a local loopback mock server:
  - Server exposes `/v1/models` (mutable model ID list / failure mode) and `/v1/chat/completions` (SSE).
  - Source config uses `http://127.0.0.1:<port>/v1` and `apiKey: "{env:OPENCODE_EXTENSION_TEST_KEY}"`; set that env var in `runTests.js` `extensionTestsEnv`.
  - Verify Model Picker (`vscode.lm.selectChatModels`) shows configured model enriched + unconfigured upstream model with defaults, hides stale configured model.
  - Edit config after changing upstream list, verify refresh refetches (cache invalidation).
  - Switch server to failure and edit config, verify fallback to configured model list.
  - Invalid JSONC edit retains last-known-good catalog.
- Update README:
  - Replace "extension never queries model lists" statement with live listing behavior.
  - Add section on live model list endpoint derivation, credentials, merge/defaults, omissions, fallback, 8s timeout, 60s/15s cache, invalidation, safe diagnostics, security constraints.
  - Update troubleshooting for model visibility/live failure.

## Task 6: Verification

- `npm run compile`
- `npm run test:unit`
- `npm run test:extension`
- `npm run package`
