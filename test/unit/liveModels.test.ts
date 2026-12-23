import { describe, expect, it, vi } from "vitest";
import {
  LiveModelListCache,
  parseUpstreamModelIds,
  type CancellationLike,
  type LiveModelResult,
} from "../../src/liveModels";

function createToken(): { token: CancellationLike; cancel: () => void } {
  let cancelled = false;
  const listeners = new Set<() => void>();
  return {
    token: {
      get isCancellationRequested() {
        return cancelled;
      },
      onCancellationRequested(listener: () => void) {
        listeners.add(listener);
        return { dispose: () => listeners.delete(listener) };
      },
    },
    cancel() {
      cancelled = true;
      for (const listener of [...listeners]) {
        listener();
      }
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const URL_UNDER_TEST = new URL("https://api.example.test/v1/models");

describe("upstream model list parsing", () => {
  it("keeps unique non-empty string IDs in upstream order and ignores malformed entries", () => {
    const ids = parseUpstreamModelIds(
      JSON.stringify({
        data: [
          { id: "first" },
          { id: 42 },
          { id: "" },
          { id: "   " },
          { id: "second" },
          { id: "first" },
          null,
          {},
          { id: "third" },
        ],
      }),
    );
    expect(ids).toEqual(["first", "second", "third"]);
  });

  it("returns undefined for invalid JSON or a missing data array", () => {
    expect(parseUpstreamModelIds("{broken")).toBeUndefined();
    expect(parseUpstreamModelIds("null")).toBeUndefined();
    expect(parseUpstreamModelIds("{}")).toBeUndefined();
    expect(parseUpstreamModelIds(JSON.stringify({ data: {} }))).toBeUndefined();
    expect(parseUpstreamModelIds(JSON.stringify({ data: [] }))).toEqual([]);
  });
});

describe("LiveModelListCache", () => {
  it("sends GET with Accept and optional bearer authorization", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return jsonResponse({ data: [{ id: "model-one" }] });
    }) as unknown as typeof fetch;
    const cache = new LiveModelListCache({ fetch: fetchImpl });

    const result = await cache.get(URL_UNDER_TEST, "Bearer secret-token", createToken().token);

    expect(result).toEqual({ ok: true, ids: ["model-one"] });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(URL_UNDER_TEST.href);
    expect(calls[0].init).toMatchObject({
      method: "GET",
      redirect: "manual",
      headers: { Accept: "application/json", Authorization: "Bearer secret-token" },
    });
  });

  it("omits Authorization when no credential value is provided", async () => {
    let capturedHeaders: Record<string, string> | undefined;
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedHeaders = init?.headers as Record<string, string>;
      return jsonResponse({ data: [] });
    }) as unknown as typeof fetch;
    const cache = new LiveModelListCache({ fetch: fetchImpl });

    await cache.get(URL_UNDER_TEST, undefined, createToken().token);

    expect(capturedHeaders).toEqual({ Accept: "application/json" });
  });

  it("caches success for 60s and failure for 15s using the injected clock", async () => {
    let now = 1_000;
    let response = jsonResponse({ data: [{ id: "cached" }] });
    const fetchImpl = vi.fn(async () => response) as unknown as typeof fetch;
    const cache = new LiveModelListCache({
      fetch: fetchImpl,
      successTtlMs: 60_000,
      failureTtlMs: 15_000,
      now: () => now,
    });

    expect(await cache.get(URL_UNDER_TEST, undefined, createToken().token)).toEqual({
      ok: true,
      ids: ["cached"],
    });
    now += 59_999;
    expect(await cache.get(URL_UNDER_TEST, undefined, createToken().token)).toEqual({
      ok: true,
      ids: ["cached"],
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    now += 1;
    response = jsonResponse({ error: "unavailable" }, 503);
    expect(await cache.get(URL_UNDER_TEST, undefined, createToken().token)).toEqual({
      ok: false,
      failure: { reason: "httpError", status: 503, host: "api.example.test" },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    now += 14_999;
    const cachedFailure = await cache.get(URL_UNDER_TEST, undefined, createToken().token);
    expect(cachedFailure).toMatchObject({ ok: false, failure: { reason: "httpError", status: 503 } });
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    now += 1;
    await cache.get(URL_UNDER_TEST, undefined, createToken().token);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("invalidates cached results and aborts in-flight requests without caching them", async () => {
    let calls = 0;
    let abortedInFlight = false;
    const fetchImpl = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      if (calls === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            abortedInFlight = true;
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      }
      return Promise.resolve(jsonResponse({ data: [{ id: "fresh" }] }));
    }) as unknown as typeof fetch;
    const cache = new LiveModelListCache({ fetch: fetchImpl });

    const pending = cache.get(URL_UNDER_TEST, undefined, createToken().token);
    cache.invalidate();
    await expect(pending).resolves.toMatchObject({
      ok: false,
      failure: { reason: "networkError" },
    });
    expect(abortedInFlight).toBe(true);

    expect(await cache.get(URL_UNDER_TEST, undefined, createToken().token)).toEqual({
      ok: true,
      ids: ["fresh"],
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    cache.invalidate();
    expect(await cache.get(URL_UNDER_TEST, undefined, createToken().token)).toEqual({
      ok: true,
      ids: ["fresh"],
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("coalesces concurrent callers and only cancels one caller without aborting the shared fetch", async () => {
    let resolveFetch: ((response: Response) => void) | undefined;
    let aborted = false;
    const fetchImpl = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
      });
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    }) as unknown as typeof fetch;
    const cache = new LiveModelListCache({ fetch: fetchImpl });

    const first = createToken();
    const second = createToken();
    const firstPending = cache.get(URL_UNDER_TEST, undefined, first.token);
    const secondPending = cache.get(URL_UNDER_TEST, undefined, second.token);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    first.cancel();
    await expect(firstPending).resolves.toMatchObject({
      ok: false,
      failure: { reason: "cancelled" },
    });
    expect(aborted).toBe(false);

    resolveFetch?.(jsonResponse({ data: [{ id: "shared" }] }));
    await expect(secondPending).resolves.toEqual({ ok: true, ids: ["shared"] });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("aborts the fetch when the last waiter cancels and does not cache cancellation", async () => {
    let calls = 0;
    let firstAborted = false;
    const fetchImpl = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      if (calls === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            firstAborted = true;
            reject(new DOMException("aborted", "AbortError"));
          });
        });
      }
      return Promise.resolve(jsonResponse({ data: [{ id: "after-cancel" }] }));
    }) as unknown as typeof fetch;
    const cache = new LiveModelListCache({ fetch: fetchImpl });

    const token = createToken();
    const pending = cache.get(URL_UNDER_TEST, undefined, token.token);
    token.cancel();
    await expect(pending).resolves.toEqual({
      ok: false,
      failure: { reason: "cancelled" },
    });
    expect(firstAborted).toBe(true);

    expect(await cache.get(URL_UNDER_TEST, undefined, createToken().token)).toEqual({
      ok: true,
      ids: ["after-cancel"],
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not fetch for an already-cancelled token", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ data: [] })) as unknown as typeof fetch;
    const cache = new LiveModelListCache({ fetch: fetchImpl });
    const token = createToken();
    token.cancel();

    await expect(cache.get(URL_UNDER_TEST, undefined, token.token)).resolves.toEqual({
      ok: false,
      failure: { reason: "cancelled" },
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    [
      "redirect",
      () => new Response(null, { status: 302, headers: { location: "https://elsewhere.test/models" } }),
      { reason: "redirect", status: 302 },
    ],
    [
      "httpError",
      () => jsonResponse({ error: "raw server message secret-token" }, 401),
      { reason: "httpError", status: 401 },
    ],
    [
      "malformedResponse",
      () => new Response("not json secret-token", { status: 200 }),
      { reason: "malformedResponse" },
    ],
  ] as const)("surfaces %s failures without raw body or secret leakage", async (_label, makeResponse, expected) => {
    const fetchImpl = vi.fn(async () => makeResponse()) as unknown as typeof fetch;
    const cache = new LiveModelListCache({ fetch: fetchImpl });

    const result: LiveModelResult = await cache.get(
      URL_UNDER_TEST,
      "Bearer secret-token",
      createToken().token,
    );

    expect(result).toMatchObject({ ok: false, failure: expected });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("secret-token");
    expect(serialized).not.toContain("raw server message");
    expect(serialized).not.toContain("not json");
  });

  it("surfaces network errors without forwarding error details", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("connect failed with Authorization: Bearer secret-token");
    }) as unknown as typeof fetch;
    const cache = new LiveModelListCache({ fetch: fetchImpl });

    const result = await cache.get(URL_UNDER_TEST, "Bearer secret-token", createToken().token);

    expect(result).toEqual({
      ok: false,
      failure: { reason: "networkError", host: "api.example.test" },
    });
    expect(JSON.stringify(result)).not.toContain("secret-token");
  });

  it("aborts and reports timeout when the request exceeds the timeout", async () => {
    let aborted = false;
    const fetchImpl = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    }) as unknown as typeof fetch;
    const cache = new LiveModelListCache({ fetch: fetchImpl, timeoutMs: 20 });

    const result = await cache.get(URL_UNDER_TEST, undefined, createToken().token);

    expect(result).toEqual({
      ok: false,
      failure: { reason: "timeout", host: "api.example.test" },
    });
    expect(aborted).toBe(true);
  });
});
