import { VENDOR_IDS } from "../constants";
import { parseJsonc } from "./jsonc";
import {
  ConfigurationError,
  type CredentialResult,
  type CredentialSelection,
  type ProviderEnvOverrides,
} from "./types";

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const KNOWN_VENDOR_IDS: ReadonlySet<string> = new Set(VENDOR_IDS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidOverride(field: string, message: string): never {
  throw new ConfigurationError("invalidOverride", message, undefined, undefined, field);
}

export function parseProviderEnvConfig(text: string): ProviderEnvOverrides {
  const root = parseJsonc(text, "provider-env.jsonc");
  if (!isRecord(root) || Object.keys(root).length !== 1 || !Object.hasOwn(root, "apiKeyEnv")) {
    return invalidOverride("root", "Override file must contain only the apiKeyEnv object");
  }

  const rawMappings = root.apiKeyEnv;
  if (!isRecord(rawMappings)) {
    return invalidOverride("apiKeyEnv", "apiKeyEnv must be an object");
  }

  const apiKeyEnv: Record<string, string | null> = Object.create(null) as Record<string, string | null>;
  for (const [providerId, value] of Object.entries(rawMappings)) {
    const field = `apiKeyEnv.${providerId}`;
    if (!KNOWN_VENDOR_IDS.has(providerId)) {
      return invalidOverride(field, "Unknown provider ID");
    }
    if (value === null || value === "") {
      apiKeyEnv[providerId] = value;
      continue;
    }
    if (typeof value !== "string" || !ENV_NAME_PATTERN.test(value)) {
      return invalidOverride(field, "Value must be an environment-variable name, an empty string, or null");
    }
    apiKeyEnv[providerId] = value;
  }

  return { apiKeyEnv };
}

export function selectCredential(
  providerId: string,
  placeholderName: string | undefined,
  overrides: ProviderEnvOverrides,
): CredentialSelection {
  if (Object.hasOwn(overrides.apiKeyEnv, providerId)) {
    const override = overrides.apiKeyEnv[providerId];
    if (override === null) {
      return { kind: "none", providerId };
    }
    if (override !== "") {
      return { kind: "environment", providerId, variableName: override };
    }
  }

  if (placeholderName !== undefined && ENV_NAME_PATTERN.test(placeholderName)) {
    return { kind: "environment", providerId, variableName: placeholderName };
  }
  return { kind: "missing", providerId };
}

export function readCredential(selection: CredentialSelection, env: NodeJS.ProcessEnv): CredentialResult {
  if (selection.kind === "none") {
    return { kind: "none", providerId: selection.providerId };
  }
  if (selection.kind === "missing") {
    return {
      kind: "error",
      code: "missingMapping",
      message: `No environment variable is configured for provider "${selection.providerId}". Set apiKeyEnv or use an exact {env:NAME} placeholder.`,
    };
  }

  const value = env[selection.variableName];
  if (value === undefined || value === "") {
    return {
      kind: "error",
      code: "missingEnvironmentVariable",
      message: `Environment variable "${selection.variableName}" is unset or empty for provider "${selection.providerId}".`,
    };
  }

  return {
    kind: "value",
    providerId: selection.providerId,
    variableName: selection.variableName,
    value,
  };
}
