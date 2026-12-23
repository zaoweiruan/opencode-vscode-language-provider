import type * as vscode from "vscode";
import { VENDOR_IDS, type VendorId } from "./constants";
import type { OpenCodeModel, OpenCodeProvider, ParsedOpenCodeConfig } from "./config/types";

export interface ModelDescriptor extends vscode.LanguageModelChatInformation {
  readonly vendorId: VendorId;
  readonly modelId: string;
  readonly baseUrl: string;
  readonly bodyOverrides: Readonly<Record<string, string | boolean>>;
}

export interface CatalogDiagnostic {
  readonly code: string;
  readonly providerId: string;
  readonly modelId?: string;
  readonly field?: string;
  readonly message: string;
}

export interface CatalogResult {
  readonly modelsByVendor: Readonly<Record<VendorId, readonly ModelDescriptor[]>>;
  readonly diagnostics: readonly CatalogDiagnostic[];
}

type BodyValidation =
  | { readonly valid: true; readonly values: Readonly<Record<string, string | boolean>> }
  | { readonly valid: false; readonly field: string };

interface Modalities {
  readonly input?: readonly string[];
  readonly output?: readonly string[];
}

const VENDOR_ID_SET: ReadonlySet<string> = new Set(VENDOR_IDS);
const REASONING_EFFORTS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh"]);

export const LIVE_DEFAULT_MAX_INPUT_TOKENS = 119808;
export const LIVE_DEFAULT_MAX_OUTPUT_TOKENS = 8192;

function createDefaultLiveModel(
  vendorId: VendorId,
  baseUrl: string,
  modelId: string,
): ModelDescriptor {
  return {
    id: modelId,
    vendorId,
    modelId,
    name: modelId,
    family: modelId,
    version: "default",
    baseUrl,
    maxInputTokens: LIVE_DEFAULT_MAX_INPUT_TOKENS,
    maxOutputTokens: LIVE_DEFAULT_MAX_OUTPUT_TOKENS,
    capabilities: { toolCalling: true },
    bodyOverrides: {},
  };
}

/**
 * Merges a successful upstream `/models` list with configured descriptors.
 * Configured models matching an upstream ID keep their picker ID and metadata;
 * unconfigured upstream IDs get conservative defaults; stale configured IDs
 * absent from the upstream list are omitted.
 */
export function mergeLiveModels(
  configured: readonly ModelDescriptor[],
  upstreamIds: readonly string[],
  vendorId: VendorId,
  baseUrl: string,
): ModelDescriptor[] {
  const configuredByUpstreamId = new Map<string, ModelDescriptor[]>();
  for (const model of configured) {
    if (model.vendorId !== vendorId) {
      continue;
    }
    const matches = configuredByUpstreamId.get(model.modelId);
    if (matches === undefined) {
      configuredByUpstreamId.set(model.modelId, [model]);
    } else {
      matches.push(model);
    }
  }

  const upstreamSet = new Set(upstreamIds);
  const reservedPickerIds = new Set<string>();
  for (const [modelId, matches] of configuredByUpstreamId) {
    if (!upstreamSet.has(modelId)) {
      continue;
    }
    for (const model of matches) {
      reservedPickerIds.add(model.id);
    }
  }

  const merged: ModelDescriptor[] = [];
  const seenUpstream = new Set<string>();
  const emittedPickerIds = new Set<string>();
  for (const upstreamId of upstreamIds) {
    if (seenUpstream.has(upstreamId)) {
      continue;
    }
    seenUpstream.add(upstreamId);

    const matches = configuredByUpstreamId.get(upstreamId);
    if (matches !== undefined) {
      for (const model of matches) {
        if (emittedPickerIds.has(model.id)) {
          continue;
        }
        emittedPickerIds.add(model.id);
        merged.push(model);
      }
      continue;
    }

    if (reservedPickerIds.has(upstreamId) || emittedPickerIds.has(upstreamId)) {
      continue;
    }
    emittedPickerIds.add(upstreamId);
    merged.push(createDefaultLiveModel(vendorId, baseUrl, upstreamId));
  }
  return merged;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function parseModalities(model: OpenCodeModel): Modalities | undefined {
  if (model.modalities === undefined) {
    return {};
  }
  if (!isRecord(model.modalities)) {
    return undefined;
  }

  const parsed: { input?: readonly string[]; output?: readonly string[] } = {};
  for (const key of ["input", "output"] as const) {
    const value = model.modalities[key];
    if (value === undefined) {
      continue;
    }
    if (!Array.isArray(value) || value.some((modality) => typeof modality !== "string")) {
      return undefined;
    }
    parsed[key] = value;
  }
  return parsed;
}

function safeBodyField(key: string): string {
  return /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(key) ? `body.${key}` : "body.[invalid-key]";
}

function validateBody(body: unknown): BodyValidation {
  if (body === undefined) {
    return { valid: true, values: {} };
  }
  if (!isRecord(body)) {
    return { valid: false, field: "body" };
  }

  const values: Record<string, string | boolean> = {};
  for (const [key, value] of Object.entries(body)) {
    if (key === "reasoning_effort" && typeof value === "string" && REASONING_EFFORTS.has(value)) {
      values.reasoning_effort = value;
      continue;
    }
    if (key === "preserve_thinking" && typeof value === "boolean") {
      values.preserve_thinking = value;
      continue;
    }
    return { valid: false, field: safeBodyField(key) };
  }
  return { valid: true, values };
}

function validLimits(model: OpenCodeModel): { maxInputTokens: number; maxOutputTokens: number } | undefined {
  if (!isRecord(model.limit)) {
    return undefined;
  }
  const context = model.limit.context;
  const output = model.limit.output;
  if (
    typeof context !== "number" ||
    !Number.isFinite(context) ||
    context <= 0 ||
    typeof output !== "number" ||
    !Number.isFinite(output) ||
    output <= 0 ||
    output > context
  ) {
    return undefined;
  }
  return { maxInputTokens: context - output, maxOutputTokens: output };
}

function diagnostic(
  code: string,
  providerId: string,
  message: string,
  modelId?: string,
  field?: string,
): CatalogDiagnostic {
  return {
    code,
    providerId,
    ...(modelId === undefined ? {} : { modelId }),
    ...(field === undefined ? {} : { field }),
    message,
  };
}

function buildProviderModels(
  providerId: string,
  provider: OpenCodeProvider,
  vendorId: VendorId,
  diagnostics: CatalogDiagnostic[],
): ModelDescriptor[] {
  const providerBody = validateBody(provider.body);
  if (!providerBody.valid) {
    diagnostics.push(
      diagnostic("unsupportedBodyOverride", providerId, "Provider body contains an unsupported override", undefined, providerBody.field),
    );
    return [];
  }

  const models: ModelDescriptor[] = [];
  for (const [modelKey, model] of Object.entries(provider.models)) {
    const modelBody = validateBody(model.body);
    if (!modelBody.valid) {
      diagnostics.push(
        diagnostic(
          "unsupportedBodyOverride",
          providerId,
          "Model body contains an unsupported override",
          modelKey,
          modelBody.field,
        ),
      );
      continue;
    }

    const modalities = parseModalities(model);
    if (modalities === undefined) {
      diagnostics.push(diagnostic("invalidModalities", providerId, "Model modalities must contain string arrays", modelKey));
      continue;
    }
    if (
      modalities.output !== undefined &&
      (!modalities.output.includes("text") || modalities.output.some((modality) => modality !== "text"))
    ) {
      diagnostics.push(diagnostic("unsupportedOutputModality", providerId, "Model has unsupported output modalities", modelKey));
      continue;
    }

    const limits = validLimits(model);
    if (limits === undefined) {
      diagnostics.push(diagnostic("invalidLimits", providerId, "Model token limits are missing or invalid", modelKey));
      continue;
    }

    const modelId = nonEmptyString(model.id) ?? modelKey;
    const bodyOverrides = { ...providerBody.values, ...modelBody.values };
    models.push({
      id: modelKey,
      vendorId,
      modelId,
      name: nonEmptyString(model.name) ?? modelKey,
      family: nonEmptyString(model.family) ?? modelKey,
      version: nonEmptyString(model.version) ?? "default",
      baseUrl: provider.baseUrl,
      maxInputTokens: limits.maxInputTokens,
      maxOutputTokens: limits.maxOutputTokens,
      capabilities: {
        ...(model.tool_call === true ? { toolCalling: true } : {}),
        ...(modalities.input?.includes("image") === true ? { imageInput: true } : {}),
      },
      bodyOverrides,
    });
  }
  return models;
}

export function buildCatalog(config: ParsedOpenCodeConfig): CatalogResult {
  const modelsByVendor: Record<VendorId, readonly ModelDescriptor[]> = Object.create(null) as Record<
    VendorId,
    readonly ModelDescriptor[]
  >;
  for (const vendorId of VENDOR_IDS) {
    modelsByVendor[vendorId] = [];
  }

  const diagnostics: CatalogDiagnostic[] = [];
  for (const [providerId, provider] of Object.entries(config.providers)) {
    const vendorId = VENDOR_IDS.find((candidate) => candidate === providerId);
    if (vendorId === undefined || !VENDOR_ID_SET.has(providerId)) {
      diagnostics.push(diagnostic("undeclaredProvider", providerId, "Provider is not declared by this extension"));
      continue;
    }
    modelsByVendor[vendorId] = buildProviderModels(providerId, provider, vendorId, diagnostics);
  }

  return { modelsByVendor, diagnostics };
}
