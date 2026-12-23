import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { buildCatalog, type CatalogResult, type ModelDescriptor } from "../catalog";
import type { Diagnostics } from "../diagnostics";
import { VENDOR_IDS, type VendorId } from "../constants";
import { parseOpenCodeConfig } from "./openCode";
import { parseProviderEnvConfig } from "./providerEnv";
import {
  ConfigurationError,
  type ParsedOpenCodeConfig,
  type ProviderEnvOverrides,
} from "./types";

const SOURCE_KEY = "source";
const OVERRIDE_KEY = "override";
const DEFAULT_DEBOUNCE_MS = 150;
const TEMPLATE_RESOURCE = path.join("resources", "provider-env.template.jsonc");

export function defaultSourceConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.USERPROFILE ?? env.HOME ?? os.homedir();
  return path.join(home, ".config", "opencode", "opencode.jsonc");
}

export function defaultOverrideConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.USERPROFILE ?? env.HOME ?? os.homedir();
  return path.join(home, ".config", "opencode", "vscode-provider", "provider-env.jsonc");
}

export interface ConfigStoreOptions {
  readonly extensionPath: string;
  /** Returns the configured source path; an empty value selects `defaultConfigPath`. */
  readonly getConfigPath: () => string;
  readonly diagnostics: Diagnostics;
  readonly defaultConfigPath?: string;
  readonly overridePath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly debounceMs?: number;
  readonly subscribeConfigPathChanges?: (listener: () => void) => vscode.Disposable;
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : "unknown";
}

function samePath(left: string, right: string): boolean {
  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
}

function nearestExistingDirectory(directory: string): string {
  let current = path.resolve(directory);
  for (;;) {
    try {
      if (fs.statSync(current).isDirectory()) {
        return current;
      }
    } catch {
      // Keep walking up until an existing ancestor is found.
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return current;
    }
    current = parent;
  }
}

function buildTemplate(): string {
  return `${JSON.stringify({ apiKeyEnv: Object.fromEntries(VENDOR_IDS.map((id) => [id, ""])) }, null, 2)}\n`;
}

interface ConfigErrorDetails {
  readonly signature: string;
  readonly warning: string;
  readonly lines: readonly string[];
}

function describeConfigError(error: unknown, filePath: string, label: string): ConfigErrorDetails {
  const timestamp = new Date().toISOString();
  if (error instanceof ConfigurationError) {
    const location = [
      error.line === undefined ? undefined : `line ${error.line}`,
      error.column === undefined ? undefined : `column ${error.column}`,
    ]
      .filter((part): part is string => part !== undefined)
      .join(", ");
    const field = error.field === undefined ? "" : ` field "${error.field}"`;
    const where = location === "" ? "" : ` (${location})`;
    return {
      signature: `${label}|${error.code}|${error.line ?? ""}|${error.column ?? ""}|${error.field ?? ""}|${error.message}`,
      warning: `OpenCode Language Provider: invalid ${label} at ${filePath}${where}${field}. See Output for details.`,
      lines: [`[${timestamp}] ${filePath}: ${error.message}${field}`],
    };
  }
  return {
    signature: `${label}|unexpected`,
    warning: `OpenCode Language Provider: could not process ${label} at ${filePath}. See Output for details.`,
    lines: [`[${timestamp}] ${filePath}: unexpected configuration error`],
  };
}

export class ConfigStore implements vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<CatalogResult>();
  readonly onDidChangeCatalog: vscode.Event<CatalogResult> = this.changeEmitter.event;
  private readonly overrideChangeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeOverrides: vscode.Event<void> = this.overrideChangeEmitter.event;

  private sourceConfig: ParsedOpenCodeConfig = { providers: Object.create(null) as ParsedOpenCodeConfig["providers"] };
  private overrides: ProviderEnvOverrides = { apiKeyEnv: Object.create(null) as ProviderEnvOverrides["apiKeyEnv"] };
  private catalog: CatalogResult = buildCatalog(this.sourceConfig);
  private sourcePath: string;
  private readonly overridePath: string;

  private sourceWatcher: vscode.Disposable | undefined;
  private overrideWatcher: vscode.Disposable | undefined;
  private configPathSubscription: vscode.Disposable | undefined;
  private sourceTimer: NodeJS.Timeout | undefined;
  private overrideTimer: NodeJS.Timeout | undefined;
  private sourceGeneration = 0;
  private overrideGeneration = 0;
  private started = false;
  private disposed = false;

  constructor(private readonly options: ConfigStoreOptions) {
    const env = options.env ?? process.env;
    const configured = options.getConfigPath().trim();
    this.sourcePath = path.resolve(
      configured === "" ? options.defaultConfigPath ?? defaultSourceConfigPath(env) : configured,
    );
    this.overridePath = path.resolve(options.overridePath ?? defaultOverrideConfigPath(env));
  }

  async start(): Promise<void> {
    if (this.started || this.disposed) {
      return;
    }
    this.started = true;
    this.configPathSubscription = this.options.subscribeConfigPathChanges?.(() => this.handleConfigPathChange());
    await this.ensureOverrideFile();
    this.bindSourceWatcher();
    this.bindOverrideWatcher();
    await Promise.all([this.reloadSource(), this.reloadOverrides()]);
  }

  getModels(vendorId: VendorId): readonly ModelDescriptor[] {
    return this.catalog.modelsByVendor[vendorId] ?? [];
  }

  getBaseUrl(vendorId: VendorId): string | undefined {
    return this.sourceConfig.providers[vendorId]?.baseUrl;
  }

  getCatalog(): CatalogResult {
    return this.catalog;
  }

  getPlaceholderName(vendorId: VendorId): string | undefined {
    return this.sourceConfig.providers[vendorId]?.apiKeyEnvName;
  }

  getOverrides(): ProviderEnvOverrides {
    return this.overrides;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.sourceGeneration += 1;
    this.overrideGeneration += 1;
    if (this.sourceTimer !== undefined) {
      clearTimeout(this.sourceTimer);
      this.sourceTimer = undefined;
    }
    if (this.overrideTimer !== undefined) {
      clearTimeout(this.overrideTimer);
      this.overrideTimer = undefined;
    }
    this.sourceWatcher?.dispose();
    this.overrideWatcher?.dispose();
    this.configPathSubscription?.dispose();
    this.changeEmitter.dispose();
    this.overrideChangeEmitter.dispose();
  }

  private async ensureOverrideFile(): Promise<void> {
    try {
      await fs.promises.access(this.overridePath);
      return;
    } catch {
      // The file is absent; create it without overwriting any concurrent writer.
    }
    try {
      await fs.promises.mkdir(path.dirname(this.overridePath), { recursive: true });
      let template: string;
      try {
        template = await fs.promises.readFile(
          path.join(this.options.extensionPath, TEMPLATE_RESOURCE),
          "utf8",
        );
      } catch {
        template = buildTemplate();
      }
      await fs.promises.writeFile(this.overridePath, template, { encoding: "utf8", flag: "wx" });
    } catch (error) {
      if (errorCode(error) === "EEXIST") {
        return;
      }
      this.options.diagnostics.info(
        `[${new Date().toISOString()}] Could not create ${this.overridePath} (${errorCode(error)}).`,
      );
    }
  }

  private resolveConfiguredSourcePath(): string {
    const env = this.options.env ?? process.env;
    const configured = this.options.getConfigPath().trim();
    return path.resolve(
      configured === "" ? this.options.defaultConfigPath ?? defaultSourceConfigPath(env) : configured,
    );
  }

  private handleConfigPathChange(): void {
    if (this.disposed) {
      return;
    }
    const next = this.resolveConfiguredSourcePath();
    if (samePath(next, this.sourcePath)) {
      return;
    }
    this.sourcePath = next;
    this.options.diagnostics.clear(SOURCE_KEY);
    this.bindSourceWatcher();
    void this.reloadSource();
  }

  private bindSourceWatcher(): void {
    this.sourceWatcher?.dispose();
    this.sourceWatcher = this.createFileWatcher(this.sourcePath, () => this.scheduleSourceReload());
  }

  private bindOverrideWatcher(): void {
    this.overrideWatcher?.dispose();
    this.overrideWatcher = this.createFileWatcher(this.overridePath, () => this.scheduleOverrideReload());
  }

  private createFileWatcher(targetPath: string, onChanged: () => void): vscode.Disposable {
    const directory = nearestExistingDirectory(path.dirname(targetPath));
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(directory), "*"),
    );
    const target = path.resolve(targetPath).toLowerCase();
    const listener = (uri: vscode.Uri): void => {
      if (path.resolve(uri.fsPath).toLowerCase() === target) {
        onChanged();
      }
    };
    return vscode.Disposable.from(
      watcher,
      watcher.onDidCreate(listener),
      watcher.onDidChange(listener),
      watcher.onDidDelete(listener),
    );
  }

  private scheduleSourceReload(): void {
    if (this.disposed) {
      return;
    }
    if (this.sourceTimer !== undefined) {
      clearTimeout(this.sourceTimer);
    }
    this.sourceTimer = setTimeout(() => {
      this.sourceTimer = undefined;
      void this.reloadSource();
    }, this.options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  }

  private scheduleOverrideReload(): void {
    if (this.disposed) {
      return;
    }
    if (this.overrideTimer !== undefined) {
      clearTimeout(this.overrideTimer);
    }
    this.overrideTimer = setTimeout(() => {
      this.overrideTimer = undefined;
      void this.reloadOverrides();
    }, this.options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  }

  private async reloadSource(): Promise<void> {
    const generation = ++this.sourceGeneration;
    const filePath = this.sourcePath;
    let text: string;
    try {
      text = await fs.promises.readFile(filePath, "utf8");
    } catch (error) {
      if (generation !== this.sourceGeneration || this.disposed) {
        return;
      }
      const code = errorCode(error);
      const warning =
        code === "ENOENT"
          ? `OpenCode Language Provider: OpenCode configuration file was not found at ${filePath}. See Output for details.`
          : `OpenCode Language Provider: OpenCode configuration file at ${filePath} could not be read (${code}). See Output for details.`;
      this.options.diagnostics.report(
        SOURCE_KEY,
        `readError|${filePath}|${code}`,
        warning,
        [`[${new Date().toISOString()}] ${filePath}: read failed (${code})`],
      );
      return;
    }
    if (generation !== this.sourceGeneration || this.disposed) {
      return;
    }

    let parsed: ParsedOpenCodeConfig;
    try {
      parsed = parseOpenCodeConfig(text);
    } catch (error) {
      const details = describeConfigError(error, filePath, "OpenCode configuration");
      this.options.diagnostics.report(SOURCE_KEY, details.signature, details.warning, details.lines);
      return;
    }
    if (generation !== this.sourceGeneration || this.disposed) {
      return;
    }

    this.sourceConfig = parsed;
    const catalog = buildCatalog(parsed);
    if (catalog.diagnostics.length > 0) {
      const timestamp = new Date().toISOString();
      const summary = catalog.diagnostics
        .map((item) => `${item.code}:${item.providerId}:${item.modelId ?? ""}:${item.field ?? ""}:${item.message}`)
        .join("|");
      const lines = catalog.diagnostics.map((item) => {
        const parts = [`provider "${item.providerId}"`];
        if (item.modelId !== undefined) {
          parts.push(`model "${item.modelId}"`);
        }
        if (item.field !== undefined) {
          parts.push(`field ${item.field}`);
        }
        parts.push(`code ${item.code}`);
        return `[${timestamp}] ${filePath}: ${item.message} (${parts.join(", ")})`;
      });
      this.options.diagnostics.report(
        SOURCE_KEY,
        `catalog|${filePath}|${summary}`,
        `OpenCode Language Provider: OpenCode configuration at ${filePath} has configuration warnings. See Output for details.`,
        lines,
      );
    } else {
      this.options.diagnostics.clear(SOURCE_KEY);
    }

    this.catalog = catalog;
    this.changeEmitter.fire(catalog);
  }

  private async reloadOverrides(): Promise<void> {
    const generation = ++this.overrideGeneration;
    const filePath = this.overridePath;
    let text: string;
    try {
      text = await fs.promises.readFile(filePath, "utf8");
    } catch (error) {
      if (generation !== this.overrideGeneration || this.disposed) {
        return;
      }
      if (errorCode(error) === "ENOENT") {
        await this.ensureOverrideFile();
        try {
          text = await fs.promises.readFile(filePath, "utf8");
        } catch (secondError) {
          if (generation !== this.overrideGeneration || this.disposed) {
            return;
          }
          const code = errorCode(secondError);
          this.options.diagnostics.report(
            OVERRIDE_KEY,
            `readError|${filePath}|${code}`,
            `OpenCode Language Provider: provider-env.jsonc at ${filePath} could not be read (${code}). See Output for details.`,
            [`[${new Date().toISOString()}] ${filePath}: read failed (${code})`],
          );
          return;
        }
      } else {
        const code = errorCode(error);
        this.options.diagnostics.report(
          OVERRIDE_KEY,
          `readError|${filePath}|${code}`,
          `OpenCode Language Provider: provider-env.jsonc at ${filePath} could not be read (${code}). See Output for details.`,
          [`[${new Date().toISOString()}] ${filePath}: read failed (${code})`],
        );
        return;
      }
    }
    if (generation !== this.overrideGeneration || this.disposed) {
      return;
    }

    let parsed: ProviderEnvOverrides;
    try {
      parsed = parseProviderEnvConfig(text);
    } catch (error) {
      const details = describeConfigError(error, filePath, "provider-env.jsonc");
      this.options.diagnostics.report(OVERRIDE_KEY, details.signature, details.warning, details.lines);
      return;
    }
    if (generation !== this.overrideGeneration || this.disposed) {
      return;
    }

    this.overrides = parsed;
    this.options.diagnostics.clear(OVERRIDE_KEY);
    this.options.diagnostics.info(
      `[${new Date().toISOString()}] Loaded provider environment overrides from ${filePath}`,
    );
    this.overrideChangeEmitter.fire();
  }
}
