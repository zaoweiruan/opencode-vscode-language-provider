import * as vscode from "vscode";
import { OpenAICompatibleProvider } from "./chat/provider";
import type { ModelDescriptor } from "./catalog";
import { ConfigStore } from "./config/store";
import { VENDOR_IDS, type VendorId } from "./constants";
import { Diagnostics } from "./diagnostics";

const SHOW_OUTPUT = "Show Output";
const OUTPUT_CHANNEL_NAME = "OpenCode Language Provider";

function modelSignature(models: readonly ModelDescriptor[]): string {
  return JSON.stringify(
    models.map((model) => ({
      id: model.id,
      modelId: model.modelId,
      name: model.name,
      family: model.family,
      version: model.version,
      baseUrl: model.baseUrl,
      maxInputTokens: model.maxInputTokens,
      maxOutputTokens: model.maxOutputTokens,
      capabilities: model.capabilities,
      bodyOverrides: model.bodyOverrides,
    })),
  );
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const output = vscode.window.createOutputChannel(OUTPUT_CHANNEL_NAME);
  context.subscriptions.push(output);
  const diagnostics = new Diagnostics({
    output,
    showWarning: (message) => {
      void vscode.window.showWarningMessage(message, SHOW_OUTPUT).then((choice) => {
        if (choice === SHOW_OUTPUT) {
          output.show(true);
        }
      });
    },
  });

  const store = new ConfigStore({
    extensionPath: context.extensionPath,
    getConfigPath: () =>
      vscode.workspace.getConfiguration("opencodeLanguageProvider").get<string>("configPath", ""),
    diagnostics,
    subscribeConfigPathChanges: (listener) =>
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("opencodeLanguageProvider.configPath")) {
          listener();
        }
      }),
  });
  context.subscriptions.push(store);

  try {
    await store.start();
  } catch {
    diagnostics.info("OpenCode Language Provider: failed to start the configuration store.");
  }

  const emitters = new Map<VendorId, vscode.EventEmitter<void>>();
  const providers = new Map<VendorId, OpenAICompatibleProvider>();
  const previous = new Map<VendorId, string>();
  for (const vendorId of VENDOR_IDS) {
    const emitter = new vscode.EventEmitter<void>();
    emitters.set(vendorId, emitter);
    previous.set(vendorId, modelSignature(store.getModels(vendorId)));
    context.subscriptions.push(emitter);
    const provider = new OpenAICompatibleProvider(vendorId, {
      getModels: () => store.getModels(vendorId),
      getBaseUrl: () => store.getBaseUrl(vendorId),
      getPlaceholderName: () => store.getPlaceholderName(vendorId),
      getOverrides: () => store.getOverrides(),
      diagnostics,
      onDidChange: emitter.event,
    });
    providers.set(vendorId, provider);
    context.subscriptions.push(
      vscode.lm.registerLanguageModelChatProvider(vendorId, provider),
    );
  }

  context.subscriptions.push(
    store.onDidChangeOverrides(() => {
      for (const provider of providers.values()) {
        provider.invalidateLiveModels();
      }
    }),
  );

  context.subscriptions.push(
    store.onDidChangeCatalog((catalog) => {
      for (const vendorId of VENDOR_IDS) {
        providers.get(vendorId)?.invalidateLiveModels();
        const signature = modelSignature(catalog.modelsByVendor[vendorId] ?? []);
        if (previous.get(vendorId) !== signature) {
          previous.set(vendorId, signature);
          emitters.get(vendorId)?.fire();
        }
      }
    }),
  );
}

export function deactivate(): void {}
