export interface DiagnosticsOutput {
  appendLine(value: string): void;
}

export interface DiagnosticsOptions {
  readonly output: DiagnosticsOutput;
  /** Shows a warning notification; production wires this to `showWarningMessage` with a Show Output action. */
  readonly showWarning?: (message: string) => void;
}

/**
 * Writes safe diagnostics to the dedicated output channel and deduplicates
 * identical warning notifications until the underlying key changes or clears.
 */
export class Diagnostics {
  private readonly lastSignatures = new Map<string, string>();

  constructor(private readonly options: DiagnosticsOptions) {}

  info(message: string): void {
    this.options.output.appendLine(message);
  }

  /**
   * Records diagnostics for `key`. Returns true when a notification was raised.
   */
  report(key: string, signature: string, warning: string, details: readonly string[] = []): boolean {
    for (const line of details) {
      this.options.output.appendLine(line);
    }
    if (this.lastSignatures.get(key) === signature) {
      return false;
    }
    this.lastSignatures.set(key, signature);
    this.options.showWarning?.(warning);
    return true;
  }

  /**
   * Writes a safe output line once per `signature` for `key`, without showing
   * a warning notification. Cleared when the underlying result changes.
   */
  writeOnce(key: string, signature: string, line: string): boolean {
    if (this.lastSignatures.get(key) === signature) {
      return false;
    }
    this.lastSignatures.set(key, signature);
    this.options.output.appendLine(line);
    return true;
  }

  clear(key: string): void {
    this.lastSignatures.delete(key);
  }
}
