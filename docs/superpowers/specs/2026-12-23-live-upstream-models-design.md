# Live Upstream Model Catalog for Model Picker

- Date: 2026-12-23
- Status: Approved for implementation
- Target: `C:\Users\dsm\.config\opencode\vscode-provider`
- Supersedes: the "extension never queries model lists" restriction in the 2026-12-22 design

## Intent

When VS Code asks a provider for its language models (`provideLanguageModelChatInformation`), fetch that provider's current upstream model list from its OpenAI-compatible `GET <baseURL>/models` endpoint and show every upstream model in the Model Picker. Configured `opencode.jsonc` metadata still enriches models whose upstream ID matches, while configured IDs that no longer exist upstream disappear automatically.

## Goals

- Query only the provider whose model list is being requested; do not poll all providers.
- Use the existing runtime credential resolution (`provider-env.jsonc` override, exact `{env:NAME}` placeholder, explicit loopback no-auth) and existing endpoint validation.
- Show every upstream model ID, deduplicated, in upstream order.
- For an upstream ID matching configured model `modelId` (configured `id`, else map key), emit the configured descriptor(s) with their existing limits, capabilities, and body overrides, keeping the configured picker `id` so saved selections stay valid.
- For any other upstream ID, create a descriptor with conservative defaults:
  - picker `id` / upstream `modelId` / `name` / `family` = upstream ID;
  - `version = "default"`;
  - `maxInputTokens = 119808`, `maxOutputTokens = 8192` (128k context minus 8k output);
  - `toolCalling = true`, `imageInput` absent, no body overrides.
- If the live request fails (network, timeout, non-2xx, redirect, invalid JSON/shape, missing credential), return the configured catalog unchanged and write a safe diagnostic to the output channel.

## Non-goals

- No UI setting or manual refresh command in this change.
- No provider-specific model metadata scraping (only the OpenAI-compatible `data[].id` list is used).
- No automatic mapping of renamed model IDs (`-1017-free` to `-1214-free`); live listing replaces that need.
- No changes to chat request serialization, streaming, or credential storage.

## Behavior details

- Models URL derivation from `options.baseURL`:
  - trim trailing slashes;
  - if path ends with `/chat/completions`, replace that suffix with `/models`;
  - otherwise append `/models` (so `/v1` -> `/v1/models`, empty path -> `/models`);
  - reject other unsupported terminal paths with the existing style of endpoint error, then validate with the existing `validateEndpoint` (HTTPS, or loopback HTTP; no userinfo/query/fragment; no redirects).
- Request: `GET` with `Accept: application/json`, plus `Authorization: Bearer <value>` only when a credential value exists; explicit loopback no-auth remains allowed. No redirect following; any 3xx is a failure.
- Response: require JSON `{ "data": [ { "id": "<non-empty string>" }, ... ] }`; ignore malformed entries, deduplicate IDs preserving first occurrence. Invalid JSON or missing `data` array falls back to configured models.
- Caching: in-memory per-vendor result cache with a short TTL (60 seconds for success, 15 seconds for failure) and in-flight request coalescing so repeated VS Code refreshes do not hammer providers. Source/override configuration changes invalidate the relevant cache. Errors are never cached longer than failures are.
- Cancellation and timeouts: abort the fetch on the VS Code cancellation token or after 8 seconds; on timeout/cancel (unless VS Code itself cancelled), fall back to configured models. A caller cancellation should not poison the shared cache.
- Diagnostics only include provider ID, model ID/endpoint host when needed, HTTP status or failure category; never request/response bodies, headers, environment values, or raw server messages. Repeated identical live-list failures are written once until the result changes.
- Because a successful live list is authoritative, configured models whose upstream ID is absent from it are omitted. This intentionally removes stale configured IDs (the previous 404 cause); an alias upstream does not return from `/models` (for example FreeModel `auto`) will also not be shown while its live list succeeds empty of it.

## Files touched

- `src/chat/endpoint.ts`: add `resolveModelsUrl`.
- New live-list module under `src/` (URL/fetch/parse/cache/merge helpers).
- `src/chat/provider.ts`: async listing with live fetch, merge, fallback.
- `src/catalog.ts`: merge helper for upstream IDs and configured descriptors.
- `src/extension.ts` / `src/config/store.ts`: provide provider base URL and invalidation hook.
- `README.md`: document live listing, defaults, fallback, and cache.
- Unit tests and VS Code extension-host test (local mock HTTP server only; no real provider keys/endpoints).

## Validation

- Unit tests cover URL derivation/rejection, credential header behavior, redirects/non-2xx/invalid JSON/missing data fallback, ID deduplication, merge enrichment/omission/order, default descriptor values, cache TTL/in-flight behavior, timeout/cancellation, and no secret leakage.
- Extension-host test serves `/models` and `/chat/completions` from a local loopback server and verifies Model Picker enumeration, refresh on config edits, and fallback retention on invalid edits/live failure.
- Run `npm run compile`, `npm run test:unit`, `npm run test:extension`, rebuild the VSIX with `npm run package`, and install/verify in VS Code.

## Calls made for approval

- Unconfigured upstream models default to 128k context / 8k output and `toolCalling: true` (so they remain usable in Agent sessions); image input off.
- A successful live list is authoritative, so configured models missing from it are hidden; failure falls back to the configured list.
- 60s success / 15s failure cache with invalidation on config edits.
