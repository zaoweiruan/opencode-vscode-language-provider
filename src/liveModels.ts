export type LiveModelFailureReason =
  | "redirect"
  | "httpError"
  | "networkError"
  | "malformedResponse"
  | "timeout"
  | "cancelled";

export interface LiveModelFailure {
  readonly reason: LiveModelFailureReason;
  readonly status?: number;
  readonly host?: string;
}

export type LiveModelResult =
  | { readonly ok: true; readonly ids: readonly string[] }
  | { readonly ok: false; readonly failure: LiveModelFailure };

export interface CancellationLike {
  readonly isCancellationRequested: boolean;
  onCancellationRequested(listener: () => void): { dispose(): void };
}

export interface LiveModelListCacheOptions {
  readonly fetch: typeof fetch;
  readonly timeoutMs?: number;
  readonly successTtlMs?: number;
  readonly failureTtlMs?: number;
  readonly now?: () => number;
}

export const LIVE_MODEL_TIMEOUT_MS = 8_000;
export const LIVE_MODEL_SUCCESS_TTL_MS = 60_000;
export const LIVE_MODEL_FAILURE_TTL_MS = 15_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseUpstreamModelIds(text: string): readonly string[] | undefined {
  let root: unknown;
  try {
    root = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  if (!isRecord(root) || !Array.isArray(root.data)) {
    return undefined;
  }

  const seen = new Set<string>();
  const ids: string[] = [];
  for (const entry of root.data) {
    if (!isRecord(entry) || typeof entry.id !== "string" || entry.id.trim() === "") {
      continue;
    }
    if (seen.has(entry.id)) {
      continue;
    }
    seen.add(entry.id);
    ids.push(entry.id);
  }
  return ids;
}

function cancelledResult(): LiveModelResult {
  return { ok: false, failure: { reason: "cancelled" } };
}

async function discardResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore errors while discarding an error response body.
  }
}

interface CacheEntry {
  readonly urlHref: string;
  readonly result: LiveModelResult;
  readonly expiresAt: number;
}

interface InFlightEntry {
  readonly urlHref: string;
  readonly controller: AbortController;
  readonly waiters: Set<(result: LiveModelResult) => void>;
  skipCache: boolean;
}

/**
 * Short-lived per-provider cache for `GET <baseURL>/models`, with in-flight
 * request coalescing. Failures are never stored with secrets or raw bodies.
 */
export class LiveModelListCache {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly successTtlMs: number;
  private readonly failureTtlMs: number;
  private readonly now: () => number;
  private cache: CacheEntry | undefined;
  private inFlight: InFlightEntry | undefined;

  constructor(options: LiveModelListCacheOptions) {
    this.fetchImpl = options.fetch;
    this.timeoutMs = options.timeoutMs ?? LIVE_MODEL_TIMEOUT_MS;
    this.successTtlMs = options.successTtlMs ?? LIVE_MODEL_SUCCESS_TTL_MS;
    this.failureTtlMs = options.failureTtlMs ?? LIVE_MODEL_FAILURE_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  invalidate(): void {
    this.cache = undefined;
    const entry = this.inFlight;
    if (entry !== undefined) {
      this.inFlight = undefined;
      entry.skipCache = true;
      entry.controller.abort();
    }
  }

  get(
    url: URL,
    authorization: string | undefined,
    token: CancellationLike,
  ): Promise<LiveModelResult> {
    if (token.isCancellationRequested) {
      return Promise.resolve(cancelledResult());
    }

    if (this.cache !== undefined) {
      if (this.cache.expiresAt > this.now()) {
        if (this.cache.urlHref === url.href) {
          return Promise.resolve(this.cache.result);
        }
      } else {
        this.cache = undefined;
      }
    }

    let entry = this.inFlight;
    if (entry !== undefined && entry.urlHref !== url.href) {
      this.invalidate();
      entry = undefined;
    }
    if (entry === undefined) {
      entry = this.start(url, authorization);
    }

    const current = entry;
    return new Promise<LiveModelResult>((resolve) => {
      let settled = false;
      let subscription: { dispose(): void } | undefined;
      const waiter = (result: LiveModelResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        subscription?.dispose();
        resolve(result);
      };
      subscription = token.onCancellationRequested(() => {
        if (settled) {
          return;
        }
        current.waiters.delete(waiter);
        if (current.waiters.size === 0 && current === this.inFlight) {
          this.inFlight = undefined;
          current.skipCache = true;
          current.controller.abort();
        }
        settled = true;
        subscription?.dispose();
        resolve(cancelledResult());
      });
      if (!settled) {
        current.waiters.add(waiter);
      }
    });
  }

  private start(url: URL, authorization: string | undefined): InFlightEntry {
    const controller = new AbortController();
    const entry: InFlightEntry = {
      urlHref: url.href,
      controller,
      waiters: new Set(),
      skipCache: false,
    };
    this.inFlight = entry;

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    const headers: Record<string, string> = { Accept: "application/json" };
    if (authorization !== undefined) {
      headers.Authorization = authorization;
    }

    void (async () => {
      let result: LiveModelResult;
      try {
        const response = await this.fetchImpl(url.href, {
          method: "GET",
          headers,
          redirect: "manual",
          signal: controller.signal,
        });
        if (response.status >= 300 && response.status < 400) {
          await discardResponseBody(response);
          result = {
            ok: false,
            failure: { reason: "redirect", status: response.status, host: url.host },
          };
        } else if (response.status < 200 || response.status >= 300) {
          await discardResponseBody(response);
          result = {
            ok: false,
            failure: { reason: "httpError", status: response.status, host: url.host },
          };
        } else {
          const text = await response.text();
          const ids = parseUpstreamModelIds(text);
          result =
            ids === undefined
              ? { ok: false, failure: { reason: "malformedResponse", host: url.host } }
              : { ok: true, ids };
        }
      } catch {
        result = {
          ok: false,
          failure: {
            reason: timedOut ? "timeout" : "networkError",
            host: url.host,
          },
        };
      } finally {
        clearTimeout(timer);
      }

      if (!entry.skipCache && this.inFlight === entry) {
        const ttl = result.ok ? this.successTtlMs : this.failureTtlMs;
        this.cache = {
          urlHref: entry.urlHref,
          result,
          expiresAt: this.now() + ttl,
        };
      }
      if (this.inFlight === entry) {
        this.inFlight = undefined;
      }

      const waiters = [...entry.waiters];
      entry.waiters.clear();
      for (const waiter of waiters) {
        waiter(result);
      }
    })();

    return entry;
  }
}
