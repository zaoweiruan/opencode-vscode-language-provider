import * as vscode from "vscode";
import { mergeLiveModels, type ModelDescriptor } from "../catalog";
import type { VendorId } from "../constants";
import { readCredential, selectCredential } from "../config/providerEnv";
import type { ProviderEnvOverrides } from "../config/types";
import { LiveModelListCache, type LiveModelResult } from "../liveModels";
import { estimateTokenCount } from "../tokenCount";
import {
  resolveChatCompletionsUrl,
  resolveModelsUrl,
  validateEndpoint,
} from "./endpoint";
import { buildRequestBody, serializeMessages } from "./serialize";
import { parseChatCompletionSse } from "./sse";
import { ChatRequestError } from "./types";

export interface LiveModelDiagnostics {
  writeOnce(key: string, signature: string, line: string): void;
  clear(key: string): void;
}

export interface ProviderDependencies {
  /** Models currently exposed for this provider vendor. */
  readonly getModels: () => readonly ModelDescriptor[];
  /** Configured base URL for this provider vendor, when available. */
  readonly getBaseUrl?: () => string | undefined;
  /** Environment-variable name extracted from the exact `{env:NAME}` placeholder, if any. */
  readonly getPlaceholderName: () => string | undefined;
  /** Last-known-good override map from `provider-env.jsonc`. */
  readonly getOverrides: () => ProviderEnvOverrides;
  /** Safe output-channel diagnostics for live model listing; optional. */
  readonly diagnostics?: LiveModelDiagnostics;
  /** Environment used for credential lookups; defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Fetch implementation; defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** Event fired by the extension when the model catalog changes. */
  readonly onDidChange?: vscode.Event<void>;
}

async function discardResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore errors while discarding an error response body.
  }
}

export class OpenAICompatibleProvider implements vscode.LanguageModelChatProvider<ModelDescriptor> {
  readonly onDidChangeLanguageModelChatInformation?: vscode.Event<void>;
  private readonly liveModels: LiveModelListCache;

  constructor(
    private readonly vendorId: VendorId,
    private readonly dependencies: ProviderDependencies,
  ) {
    if (dependencies.onDidChange !== undefined) {
      this.onDidChangeLanguageModelChatInformation = dependencies.onDidChange;
    }
    this.liveModels = new LiveModelListCache({
      fetch: dependencies.fetch ?? fetch,
    });
  }

  invalidateLiveModels(): void {
    this.liveModels.invalidate();
    this.dependencies.diagnostics?.clear(this.liveDiagnosticKey());
  }

  private liveDiagnosticKey(): string {
    return `live:${this.vendorId}`;
  }

  private reportLiveFailure(
    category: string,
    details: { readonly status?: number; readonly host?: string } = {},
  ): void {
    const diagnostics = this.dependencies.diagnostics;
    if (diagnostics === undefined) {
      return;
    }
    const parts = [category];
    if (details.status !== undefined) {
      parts.push(`HTTP ${details.status}`);
    }
    if (details.host !== undefined) {
      parts.push(`at ${details.host}`);
    }
    diagnostics.writeOnce(
      this.liveDiagnosticKey(),
      `${category}|${details.status ?? ""}|${details.host ?? ""}`,
      `[${new Date().toISOString()}] provider "${this.vendorId}": live model list unavailable (${parts.join(" ")}); using configured models.`,
    );
  }

  async provideLanguageModelChatInformation(
    _options: vscode.PrepareLanguageModelChatModelOptions,
    token: vscode.CancellationToken,
  ): Promise<ModelDescriptor[]> {
    const configured = this.dependencies
      .getModels()
      .filter((model) => model.vendorId === this.vendorId);
    const baseUrl = this.dependencies.getBaseUrl?.();
    if (baseUrl === undefined || token.isCancellationRequested) {
      return configured;
    }

    let url: URL;
    try {
      url = validateEndpoint(resolveModelsUrl(baseUrl));
    } catch {
      this.reportLiveFailure("invalidEndpoint");
      return configured;
    }

    const selection = selectCredential(
      this.vendorId,
      this.dependencies.getPlaceholderName(),
      this.dependencies.getOverrides(),
    );
    const credential = readCredential(selection, this.dependencies.env ?? process.env);
    if (credential.kind === "error") {
      this.reportLiveFailure("missingCredential");
      return configured;
    }
    if (credential.kind === "none" && url.protocol !== "http:") {
      this.reportLiveFailure("missingCredential");
      return configured;
    }
    const authorization =
      credential.kind === "value" ? `Bearer ${credential.value}` : undefined;

    let result: LiveModelResult;
    try {
      result = await this.liveModels.get(url, authorization, token);
    } catch {
      this.reportLiveFailure("networkError", { host: url.host });
      return configured;
    }
    if (!result.ok) {
      if (result.failure.reason !== "cancelled") {
        this.reportLiveFailure(result.failure.reason, result.failure);
      }
      return configured;
    }

    this.dependencies.diagnostics?.clear(this.liveDiagnosticKey());
    return mergeLiveModels(configured, result.ids, this.vendorId, baseUrl);
  }

  provideTokenCount(
    _model: ModelDescriptor,
    text: string | vscode.LanguageModelChatRequestMessage,
    _token: vscode.CancellationToken,
  ): Thenable<number> {
    return Promise.resolve(estimateTokenCount(text));
  }

  async provideLanguageModelChatResponse(
    model: ModelDescriptor,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken,
  ): Promise<void> {
    if (token.isCancellationRequested) {
      throw new ChatRequestError("cancelled", "The request was cancelled");
    }

    const current = this.dependencies
      .getModels()
      .find((candidate) => candidate.vendorId === this.vendorId && candidate.id === model.id);
    if (current === undefined) {
      throw new ChatRequestError("invalidRequest", "The selected model is no longer available");
    }

    const url = validateEndpoint(resolveChatCompletionsUrl(current.baseUrl));

    const selection = selectCredential(
      this.vendorId,
      this.dependencies.getPlaceholderName(),
      this.dependencies.getOverrides(),
    );
    const credential = readCredential(selection, this.dependencies.env ?? process.env);
    if (credential.kind === "error") {
      throw new ChatRequestError("missingCredential", credential.message);
    }
    if (credential.kind === "none" && url.protocol !== "http:") {
      throw new ChatRequestError(
        "missingCredential",
        `No API key is configured for provider "${this.vendorId}"; no-auth is allowed only for loopback endpoints.`,
      );
    }

    const openAiMessages = serializeMessages(messages, current.capabilities.imageInput === true);
    const requestBody = buildRequestBody(current, openAiMessages, options);
    let payload: string;
    try {
      payload = JSON.stringify(requestBody);
    } catch {
      throw new ChatRequestError("invalidRequest", "Request body could not be serialized");
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    };
    if (credential.kind === "value") {
      headers.Authorization = `Bearer ${credential.value}`;
    }

    const controller = new AbortController();
    const subscription = token.onCancellationRequested(() => controller.abort());
    const fetchImpl = this.dependencies.fetch ?? fetch;

    try {
      let response: Response;
      try {
        response = await fetchImpl(url.href, {
          method: "POST",
          headers,
          body: payload,
          redirect: "manual",
          signal: controller.signal,
        });
      } catch {
        if (controller.signal.aborted || token.isCancellationRequested) {
          throw new ChatRequestError("cancelled", "The request was cancelled");
        }
        throw new ChatRequestError("networkError", `Network request to ${url.host} failed`);
      }

      if (response.status >= 300 && response.status < 400) {
        await discardResponseBody(response);
        throw new ChatRequestError(
          "redirect",
          `Provider endpoint returned redirect HTTP ${response.status}`,
          response.status,
        );
      }
      if (response.status < 200 || response.status >= 300) {
        await discardResponseBody(response);
        throw new ChatRequestError(
          "httpError",
          `Provider request failed with HTTP ${response.status}`,
          response.status,
        );
      }
      if (response.body === null) {
        throw new ChatRequestError("malformedResponse", "Provider response did not include a stream");
      }

      for await (const event of parseChatCompletionSse(response.body, controller.signal)) {
        if (event.kind === "text") {
          progress.report(new vscode.LanguageModelTextPart(event.value));
        } else {
          progress.report(new vscode.LanguageModelToolCallPart(event.callId, event.name, event.input));
        }
      }
    } catch (error) {
      if (error instanceof ChatRequestError) {
        throw error;
      }
      if (controller.signal.aborted || token.isCancellationRequested) {
        throw new ChatRequestError("cancelled", "The request was cancelled");
      }
      throw new ChatRequestError("networkError", `Request to ${url.host} failed`);
    } finally {
      subscription.dispose();
    }
  }
}
