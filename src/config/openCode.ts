import { ConfigurationError, type OpenCodeModel, type OpenCodeProvider, type ParsedOpenCodeConfig } from "./types";
import { parseJsonc } from "./jsonc";

const ENV_PLACEHOLDER_PATTERN = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/;
const MODEL_FIELDS = ["id", "name", "family", "version", "limit", "tool_call", "modalities", "body", "settings"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidStructure(field: string, message: string): never {
  throw new ConfigurationError("invalidStructure", message, undefined, undefined, field);
}

function parseModel(value: unknown, field: string): OpenCodeModel {
  if (!isRecord(value)) {
    return invalidStructure(field, "Model metadata must be an object");
  }

  const model: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of MODEL_FIELDS) {
    if (Object.hasOwn(value, key)) {
      model[key] = value[key];
    }
  }
  return model as OpenCodeModel;
}

export function parseOpenCodeConfig(text: string): ParsedOpenCodeConfig {
  const root = parseJsonc(text, "OpenCode configuration");
  if (!isRecord(root)) {
    return invalidStructure("root", "OpenCode configuration must be an object");
  }

  const rawProviders = root.provider;
  if (!isRecord(rawProviders)) {
    return invalidStructure("provider", "OpenCode configuration must contain a provider object");
  }

  const providers: Record<string, OpenCodeProvider> = Object.create(null) as Record<string, OpenCodeProvider>;
  for (const [providerId, rawProviderValue] of Object.entries(rawProviders)) {
    const providerField = `provider.${providerId}`;
    if (!isRecord(rawProviderValue)) {
      return invalidStructure(providerField, "Provider configuration must be an object");
    }

    const options = rawProviderValue.options;
    if (!isRecord(options) || typeof options.baseURL !== "string" || options.baseURL.trim() === "") {
      return invalidStructure(`${providerField}.options.baseURL`, "Provider must define a non-empty baseURL");
    }

    const rawModels = rawProviderValue.models;
    if (rawModels !== undefined && !isRecord(rawModels)) {
      return invalidStructure(`${providerField}.models`, "Provider models must be an object");
    }

    const models: Record<string, OpenCodeModel> = Object.create(null) as Record<string, OpenCodeModel>;
    for (const [modelKey, modelValue] of Object.entries(rawModels ?? {})) {
      models[modelKey] = parseModel(modelValue, `${providerField}.models.${modelKey}`);
    }

    const apiKeyValue = options.apiKey;
    const placeholderMatch = typeof apiKeyValue === "string" ? ENV_PLACEHOLDER_PATTERN.exec(apiKeyValue) : null;
    providers[providerId] = {
      id: providerId,
      baseUrl: options.baseURL,
      ...(placeholderMatch === null ? {} : { apiKeyEnvName: placeholderMatch[1] }),
      ...(Object.hasOwn(rawProviderValue, "body") ? { body: rawProviderValue.body } : {}),
      models,
    };
  }

  return { providers };
}
