import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

interface ProviderConfig {
  id: string;
  baseUrl: string;
  apiKeyEnvName?: string;
  body?: unknown;
  models: Record<string, Record<string, unknown>>;
}

interface CatalogConfig {
  providers: Record<string, ProviderConfig>;
}

interface ModelDescriptor {
  id: string;
  modelId: string;
  vendorId: string;
  name: string;
  family: string;
  version: string;
  baseUrl: string;
  maxInputTokens: number;
  maxOutputTokens: number;
  capabilities: { imageInput?: boolean; toolCalling?: boolean | number };
  bodyOverrides: Record<string, string | boolean>;
}

interface CatalogDiagnostic {
  code: string;
  providerId: string;
  modelId?: string;
  field?: string;
  message: string;
}

interface CatalogModule {
  LIVE_DEFAULT_MAX_INPUT_TOKENS: number;
  LIVE_DEFAULT_MAX_OUTPUT_TOKENS: number;
  buildCatalog(config: CatalogConfig): {
    modelsByVendor: Record<string, ModelDescriptor[]>;
    diagnostics: CatalogDiagnostic[];
  };
  mergeLiveModels(
    configured: readonly ModelDescriptor[],
    upstreamIds: readonly string[],
    vendorId: string,
    baseUrl: string,
  ): ModelDescriptor[];
}

async function loadCatalogModule(): Promise<CatalogModule | undefined> {
  const modulePath = resolve(process.cwd(), "src/catalog.ts");
  const exists = existsSync(modulePath);
  expect(exists, "src/catalog.ts should exist").toBe(true);
  if (!exists) {
    return undefined;
  }

  return import(pathToFileURL(modulePath).href) as Promise<CatalogModule>;
}

function provider(models: Record<string, Record<string, unknown>>, extras: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: "freemodel-dev",
    baseUrl: "https://api.example.test/v1",
    models,
    ...extras,
  };
}

describe("model catalog construction", () => {
  it("uses model-map keys, safe fallbacks, budget splits, and declared capabilities", async () => {
    const module = await loadCatalogModule();
    if (!module) {
      return;
    }

    const result = module.buildCatalog({
      providers: {
        "freemodel-dev": provider({
          "configured-alias": {
            id: "upstream/model-id",
            name: "Readable model",
            family: "family-name",
            version: "2026-01",
            limit: { context: 1000, output: 200 },
            tool_call: true,
            modalities: { input: ["text", "image"], output: ["text"] },
          },
          "fallback-alias": {
            limit: { context: 100, output: 25 },
            modalities: { output: ["text"] },
          },
        }),
      },
    });
    const models = result.modelsByVendor["freemodel-dev"];

    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({
      id: "configured-alias",
      modelId: "upstream/model-id",
      vendorId: "freemodel-dev",
      name: "Readable model",
      family: "family-name",
      version: "2026-01",
      baseUrl: "https://api.example.test/v1",
      maxInputTokens: 800,
      maxOutputTokens: 200,
      capabilities: { toolCalling: true, imageInput: true },
    });
    expect(models[1]).toMatchObject({
      id: "fallback-alias",
      modelId: "fallback-alias",
      name: "fallback-alias",
      family: "fallback-alias",
      version: "default",
      maxInputTokens: 75,
      maxOutputTokens: 25,
    });
    expect(models[1].capabilities.imageInput).toBeUndefined();
    expect(models[1].capabilities.toolCalling).toBeUndefined();
    expect(result.modelsByVendor["ant-ling"]).toEqual([]);
  });

  it("keeps text-output models and skips unsupported output modalities or invalid limits", async () => {
    const module = await loadCatalogModule();
    if (!module) {
      return;
    }

    const result = module.buildCatalog({
      providers: {
        "freemodel-dev": provider({
          text: { limit: { context: 100, output: 20 }, modalities: { output: ["text"] } },
          video: { limit: { context: 100, output: 20 }, modalities: { output: ["text", "video"] } },
          image: { limit: { context: 100, output: 20 }, modalities: { output: ["image"] } },
          missingContext: { limit: { output: 20 } },
          zeroOutput: { limit: { context: 100, output: 0 } },
          outputExceedsContext: { limit: { context: 20, output: 21 } },
        }),
      },
    });

    expect(result.modelsByVendor["freemodel-dev"].map((model) => model.id)).toEqual(["text"]);
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "unsupportedOutputModality", modelId: "video" }),
        expect.objectContaining({ code: "unsupportedOutputModality", modelId: "image" }),
        expect.objectContaining({ code: "invalidLimits", modelId: "missingContext" }),
        expect.objectContaining({ code: "invalidLimits", modelId: "zeroOutput" }),
        expect.objectContaining({ code: "invalidLimits", modelId: "outputExceedsContext" }),
      ]),
    );
  });

  it("merges supported body overrides and omits only the provider or model with unsupported keys", async () => {
    const module = await loadCatalogModule();
    if (!module) {
      return;
    }

    const result = module.buildCatalog({
      providers: {
        "freemodel-dev": provider(
          {
            allowed: {
              limit: { context: 100, output: 20 },
              body: { reasoning_effort: "low" },
            },
            unsupported: {
              limit: { context: 100, output: 20 },
              body: { apiKey: "MODEL_BODY_SENTINEL" },
            },
          },
          { body: { reasoning_effort: "high", preserve_thinking: true } },
        ),
        agnes: provider(
          {
            omitted: { limit: { context: 100, output: 20 } },
          },
          { id: "agnes", body: { unsupported_key: "PROVIDER_BODY_SENTINEL" } },
        ),
      },
    });

    expect(result.modelsByVendor["freemodel-dev"]).toHaveLength(1);
    expect(result.modelsByVendor["freemodel-dev"][0].bodyOverrides).toEqual({
      reasoning_effort: "low",
      preserve_thinking: true,
    });
    expect(result.modelsByVendor.agnes).toEqual([]);
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "unsupportedBodyOverride", providerId: "freemodel-dev", modelId: "unsupported" }),
        expect.objectContaining({ code: "unsupportedBodyOverride", providerId: "agnes" }),
      ]),
    );
    expect(JSON.stringify(result.diagnostics)).not.toContain("SENTINEL");
  });

  it("merges live upstream IDs with configured descriptors and conservative defaults", async () => {
    const module = await loadCatalogModule();
    if (!module) {
      return;
    }

    const configured: ModelDescriptor[] = [
      {
        id: "alias-a",
        vendorId: "freemodel-dev",
        modelId: "upstream/a",
        name: "Configured A",
        family: "family-a",
        version: "v1",
        baseUrl: "https://configured.example.test/v1",
        maxInputTokens: 900,
        maxOutputTokens: 100,
        capabilities: { imageInput: true, toolCalling: true },
        bodyOverrides: { reasoning_effort: "high" },
      },
      {
        id: "alias-a2",
        vendorId: "freemodel-dev",
        modelId: "upstream/a",
        name: "Configured A2",
        family: "family-a2",
        version: "v2",
        baseUrl: "https://configured.example.test/v1",
        maxInputTokens: 800,
        maxOutputTokens: 200,
        capabilities: { toolCalling: false },
        bodyOverrides: {},
      },
      {
        id: "stale",
        vendorId: "freemodel-dev",
        modelId: "upstream/stale",
        name: "Stale",
        family: "stale",
        version: "default",
        baseUrl: "https://configured.example.test/v1",
        maxInputTokens: 100,
        maxOutputTokens: 10,
        capabilities: {},
        bodyOverrides: {},
      },
      {
        id: "other-vendor",
        vendorId: "tokenrouter",
        modelId: "upstream/a",
        name: "Other",
        family: "other",
        version: "default",
        baseUrl: "https://configured.example.test/v1",
        maxInputTokens: 100,
        maxOutputTokens: 10,
        capabilities: {},
        bodyOverrides: {},
      },
    ];

    const merged = module.mergeLiveModels(
      configured,
      ["upstream/new", "upstream/a", "upstream/new", "upstream/b"],
      "freemodel-dev",
      "https://live.example.test/v1",
    );

    expect(module.LIVE_DEFAULT_MAX_INPUT_TOKENS).toBe(119808);
    expect(module.LIVE_DEFAULT_MAX_OUTPUT_TOKENS).toBe(8192);
    expect(merged.map((model) => model.id)).toEqual([
      "upstream/new",
      "alias-a",
      "alias-a2",
      "upstream/b",
    ]);
    expect(merged[0]).toEqual({
      id: "upstream/new",
      vendorId: "freemodel-dev",
      modelId: "upstream/new",
      name: "upstream/new",
      family: "upstream/new",
      version: "default",
      baseUrl: "https://live.example.test/v1",
      maxInputTokens: 119808,
      maxOutputTokens: 8192,
      capabilities: { toolCalling: true },
      bodyOverrides: {},
    });
    expect(merged[0].capabilities.imageInput).toBeUndefined();
    expect(merged[1]).toBe(configured[0]);
    expect(merged[2]).toBe(configured[1]);
  });

  it("keeps picker IDs unique when a configured alias equals an unconfigured upstream ID", async () => {
    const module = await loadCatalogModule();
    if (!module) {
      return;
    }

    const configured: ModelDescriptor[] = [
      {
        id: "upstream/b",
        vendorId: "freemodel-dev",
        modelId: "upstream/a",
        name: "Alias B",
        family: "alias-b",
        version: "default",
        baseUrl: "https://configured.example.test/v1",
        maxInputTokens: 100,
        maxOutputTokens: 10,
        capabilities: { toolCalling: true },
        bodyOverrides: {},
      },
    ];

    const merged = module.mergeLiveModels(
      configured,
      ["upstream/b", "upstream/a"],
      "freemodel-dev",
      "https://live.example.test/v1",
    );

    expect(merged).toHaveLength(1);
    expect(merged[0]).toBe(configured[0]);
  });

  it("reports runtime providers that are not statically declared", async () => {
    const module = await loadCatalogModule();
    if (!module) {
      return;
    }

    const result = module.buildCatalog({
      providers: {
        "runtime-only": {
          id: "runtime-only",
          baseUrl: "https://api.example.test/v1",
          models: { hidden: { limit: { context: 100, output: 20 } } },
        },
      },
    });

    expect(result.modelsByVendor).not.toHaveProperty("runtime-only");
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "undeclaredProvider", providerId: "runtime-only" })]),
    );
  });
});
