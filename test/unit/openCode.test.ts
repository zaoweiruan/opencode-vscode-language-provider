import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

interface ProviderView {
  id: string;
  baseUrl: string;
  apiKeyEnvName?: string;
  body?: unknown;
  models: Record<string, Record<string, unknown>>;
}

interface OpenCodeModule {
  parseOpenCodeConfig(text: string): { providers: Record<string, ProviderView> };
}

async function loadOpenCodeModule(): Promise<OpenCodeModule | undefined> {
  const modulePath = resolve(process.cwd(), "src/config/openCode.ts");
  const exists = existsSync(modulePath);
  expect(exists, "src/config/openCode.ts should exist").toBe(true);
  if (!exists) {
    return undefined;
  }

  return import(pathToFileURL(modulePath).href) as Promise<OpenCodeModule>;
}

const configText = `{
  // OpenCode JSONC permits comments and trailing commas.
  "provider": {
    "freemodel-dev": {
      "options": {
        "baseURL": "https://api.example.test/v1",
        "apiKey": "{env:TEST_PROVIDER_TOKEN}",
        "npm": "ignored-adapter"
      },
      "body": {
        "preserve_thinking": true
      },
      "models": {
        "model-alias": {
          "id": "upstream/model-id",
          "name": "Readable Model",
          "family": "family-name",
          "version": "model-version",
          "limit": {
            "context": 1000,
            "output": 100
          },
          "tool_call": true,
          "modalities": {
            "input": ["text", "image"],
            "output": ["text"]
          },
          "body": {
            "reasoning_effort": "high"
          },
          "settings": {
            "cache": {
              "warming": true
            }
          }
        }
      }
    },
    "literal-provider": {
      "options": {
        "baseURL": "https://literal.example.test/v1",
        "apiKey": "DO_NOT_RETAIN_THIS_LITERAL_SENTINEL"
      },
      "models": {}
    }
  }
}`;

describe("OpenCode JSONC parsing", () => {
  it("normalizes provider and model metadata without retaining raw API keys", async () => {
    const module = await loadOpenCodeModule();
    if (!module) {
      return;
    }

    const parsed = module.parseOpenCodeConfig(configText);
    const provider = parsed.providers["freemodel-dev"];
    expect(provider).toMatchObject({
      id: "freemodel-dev",
      baseUrl: "https://api.example.test/v1",
      apiKeyEnvName: "TEST_PROVIDER_TOKEN",
      body: { preserve_thinking: true },
      models: {
        "model-alias": {
          id: "upstream/model-id",
          name: "Readable Model",
          family: "family-name",
          version: "model-version",
          limit: { context: 1000, output: 100 },
          tool_call: true,
          modalities: { input: ["text", "image"], output: ["text"] },
          body: { reasoning_effort: "high" },
          settings: { cache: { warming: true } },
        },
      },
    });
    expect(JSON.stringify(parsed)).not.toContain("DO_NOT_RETAIN_THIS_LITERAL_SENTINEL");
    expect(JSON.stringify(parsed)).not.toContain("{env:TEST_PROVIDER_TOKEN}");
  });

  it.each([
    ["exact placeholder", "{env:VALID_TOKEN}", "VALID_TOKEN"],
    ["variable with digit suffix", "{env:VALID_TOKEN_2}", "VALID_TOKEN_2"],
    ["leading digit", "{env:2INVALID}", undefined],
    ["hyphen", "{env:INVALID-NAME}", undefined],
    ["surrounded placeholder", "prefix-{env:INVALID_NAME}", undefined],
    ["literal sentinel", "LITERAL_KEY_SENTINEL", undefined],
  ])("recognizes only an exact valid placeholder (%s)", async (_label, apiKey, expectedName) => {
    const module = await loadOpenCodeModule();
    if (!module) {
      return;
    }

    const text = JSON.stringify({
      provider: {
        "freemodel-dev": {
          options: { baseURL: "https://api.example.test/v1", apiKey },
          models: {},
        },
      },
    });
    expect(module.parseOpenCodeConfig(text).providers["freemodel-dev"].apiKeyEnvName).toBe(expectedName);
  });

  it("rejects malformed JSONC without exposing source contents", async () => {
    const module = await loadOpenCodeModule();
    if (!module) {
      return;
    }

    const malformed = `{
  "provider": {
    "freemodel-dev": {
      "options": {
        "apiKey": "SECRET_SENTINEL"
      }
    }
  }`;
    let thrown: unknown;
    try {
      module.parseOpenCodeConfig(malformed);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect(String(thrown)).not.toContain("SECRET_SENTINEL");
    expect(thrown).toMatchObject({ line: 8, column: 4 });
  });
});
