import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const packageJson = JSON.parse(readFileSync(resolve(projectRoot, "package.json"), "utf8")) as {
  engines?: { vscode?: string };
  contributes?: {
    languageModelChatProviders?: Array<{ vendor?: string; displayName?: string }>;
    configuration?: {
      properties?: Record<string, { default?: unknown }>;
    };
  };
};

const expectedVendorIds = [
  "freemodel-dev",
  "orcarouter_another",
  "100milionseek",
  "amd-cn-radeon",
  "SenseNova",
  "nvidia_mirror",
  "tokenrouter",
  "openai-compatible",
  "agnes",
  "ant-ling",
];

describe("extension manifest", () => {
  it("declares exactly the supported static vendors with stable labels", () => {
    const vendors = packageJson.contributes?.languageModelChatProviders ?? [];

    expect(vendors.map((entry) => entry.vendor)).toEqual(expectedVendorIds);
    expect(vendors.map((entry) => entry.displayName)).toEqual(expectedVendorIds);
  });

  it("matches the code vendor tuple to the manifest", () => {
    const constantsPath = resolve(projectRoot, "src/constants.ts");
    const exists = existsSync(constantsPath);
    expect(exists).toBe(true);
    if (!exists) {
      return;
    }

    const source = readFileSync(constantsPath, "utf8");
    const match = source.match(/VENDOR_IDS\s*=\s*\[([\s\S]*?)\]\s*as const/);
    expect(match).not.toBeNull();
    const sourceVendorIds = match?.[1].match(/"([^"]+)"/g)?.map((value) => value.slice(1, -1)) ?? [];
    expect(sourceVendorIds).toEqual(expectedVendorIds);
  });

  it("sets the editor floor and an empty config-path default", () => {
    expect(packageJson.engines?.vscode).toBe("^1.151.1");
    expect(packageJson.contributes?.configuration?.properties?.["opencodeLanguageProvider.configPath"]?.default).toBe("");
  });

  it("ships only blank environment-variable-name placeholders", () => {
    const templatePath = resolve(projectRoot, "resources/provider-env.template.jsonc");
    const exists = existsSync(templatePath);
    expect(exists).toBe(true);
    if (!exists) {
      return;
    }

    const template = JSON.parse(readFileSync(templatePath, "utf8")) as {
      apiKeyEnv?: Record<string, unknown>;
    };
    expect(Object.keys(template)).toEqual(["apiKeyEnv"]);
    expect(Object.keys(template.apiKeyEnv ?? {})).toEqual(expectedVendorIds);
    expect(Object.values(template.apiKeyEnv ?? {}).every((value) => value === "")).toBe(true);
  });
});
