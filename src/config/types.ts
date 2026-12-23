export interface OpenCodeModel {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly family?: unknown;
  readonly version?: unknown;
  readonly limit?: unknown;
  readonly tool_call?: unknown;
  readonly modalities?: unknown;
  readonly body?: unknown;
  readonly settings?: unknown;
}

export interface OpenCodeProvider {
  readonly id: string;
  readonly baseUrl: string;
  readonly apiKeyEnvName?: string;
  readonly body?: unknown;
  readonly models: Readonly<Record<string, OpenCodeModel>>;
}

export interface ParsedOpenCodeConfig {
  readonly providers: Readonly<Record<string, OpenCodeProvider>>;
}

export interface ProviderEnvOverrides {
  readonly apiKeyEnv: Readonly<Record<string, string | null>>;
}

export type CredentialSelection =
  | { readonly kind: "environment"; readonly providerId: string; readonly variableName: string }
  | { readonly kind: "none"; readonly providerId: string }
  | { readonly kind: "missing"; readonly providerId: string };

export type CredentialResult =
  | {
      readonly kind: "value";
      readonly providerId: string;
      readonly variableName: string;
      readonly value: string;
    }
  | { readonly kind: "none"; readonly providerId: string }
  | {
      readonly kind: "error";
      readonly code: "missingMapping" | "missingEnvironmentVariable";
      readonly message: string;
    };

export type ConfigurationErrorCode = "invalidJsonc" | "invalidStructure" | "invalidOverride";

export class ConfigurationError extends Error {
  constructor(
    readonly code: ConfigurationErrorCode,
    message: string,
    readonly line?: number,
    readonly column?: number,
    readonly field?: string,
  ) {
    super(message);
    this.name = "ConfigurationError";
  }
}
