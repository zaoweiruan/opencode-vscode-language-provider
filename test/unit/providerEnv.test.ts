import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

interface ProviderEnvModule {
  parseProviderEnvConfig(text: string): { apiKeyEnv: Record<string, string | null> };
  selectCredential(
    providerId: string,
    placeholderName: string | undefined,
    overrides: { apiKeyEnv: Record<string, string | null> },
  ): { kind: "environment"; providerId: string; variableName: string } | { kind: "none" | "missing"; providerId: string };
  readCredential(
    selection:
      | { kind: "environment"; providerId: string; variableName: string }
      | { kind: "none" | "missing"; providerId: string },
    env: NodeJS.ProcessEnv,
  ):
    | { kind: "value"; providerId: string; variableName: string; value: string }
    | { kind: "none"; providerId: string }
    | { kind: "error"; code: string; message: string };
}

async function loadProviderEnvModule(): Promise<ProviderEnvModule | undefined> {
  const modulePath = resolve(process.cwd(), "src/config/providerEnv.ts");
  const exists = existsSync(modulePath);
  expect(exists, "src/config/providerEnv.ts should exist").toBe(true);
  if (!exists) {
    return undefined;
  }

  return import(pathToFileURL(modulePath).href) as Promise<ProviderEnvModule>;
}

describe("provider environment-variable mapping", () => {
  it("accepts JSONC with only known vendors and valid variable names", async () => {
    const module = await loadProviderEnvModule();
    if (!module) {
      return;
    }

    expect(
      module.parseProviderEnvConfig(`{
        // Values are variable names, never keys.
        "apiKeyEnv": {
          "freemodel-dev": "OVERRIDE_TOKEN",
          "openai-compatible": null,
          "agnes": ""
        }
      }`),
    ).toEqual({
      apiKeyEnv: {
        "freemodel-dev": "OVERRIDE_TOKEN",
        "openai-compatible": null,
        agnes: "",
      },
    });
  });

  it.each([
    ["unknown top-level key", `{"apiKeyEnv":{},"extra":true}`],
    ["unknown provider", `{"apiKeyEnv":{"not-a-vendor":"TOKEN_NAME"}}`],
    ["invalid variable name", `{"apiKeyEnv":{"freemodel-dev":"BAD-NAME"}}`],
    ["invalid value type", `{"apiKeyEnv":{"freemodel-dev":42}}`],
    ["missing apiKeyEnv object", `{"other":{}}`],
  ])("rejects %s", async (_label, text) => {
    const module = await loadProviderEnvModule();
    if (!module) {
      return;
    }

    expect(() => module.parseProviderEnvConfig(text)).toThrow();
  });

  it("prefers a non-empty override, falls back from blank, and honors explicit no-auth", async () => {
    const module = await loadProviderEnvModule();
    if (!module) {
      return;
    }

    const overrides = module.parseProviderEnvConfig(
      `{"apiKeyEnv":{"freemodel-dev":"OVERRIDE_TOKEN","orcarouter_another":"","openai-compatible":null}}`,
    );
    expect(module.selectCredential("freemodel-dev", "SOURCE_TOKEN", overrides)).toEqual({
      kind: "environment",
      providerId: "freemodel-dev",
      variableName: "OVERRIDE_TOKEN",
    });
    expect(module.selectCredential("orcarouter_another", "SOURCE_TOKEN", overrides)).toEqual({
      kind: "environment",
      providerId: "orcarouter_another",
      variableName: "SOURCE_TOKEN",
    });
    expect(module.selectCredential("openai-compatible", "SOURCE_TOKEN", overrides)).toEqual({
      kind: "none",
      providerId: "openai-compatible",
    });
    expect(module.selectCredential("agnes", undefined, overrides)).toEqual({
      kind: "missing",
      providerId: "agnes",
    });
  });

  it("reads current environment values but never includes values in missing-variable errors", async () => {
    const module = await loadProviderEnvModule();
    if (!module) {
      return;
    }

    const selection = module.selectCredential(
      "freemodel-dev",
      undefined,
      module.parseProviderEnvConfig(`{"apiKeyEnv":{"freemodel-dev":"TEST_PROVIDER_TOKEN"}}`),
    );
    expect(module.readCredential(selection, { TEST_PROVIDER_TOKEN: "DUMMY_TEST_VALUE" })).toEqual({
      kind: "value",
      providerId: "freemodel-dev",
      variableName: "TEST_PROVIDER_TOKEN",
      value: "DUMMY_TEST_VALUE",
    });

    const error = module.readCredential(selection, {});
    expect(error).toMatchObject({ kind: "error", code: "missingEnvironmentVariable" });
    expect(error.message).toContain("TEST_PROVIDER_TOKEN");
    expect(error.message).not.toContain("DUMMY_TEST_VALUE");
  });
});
