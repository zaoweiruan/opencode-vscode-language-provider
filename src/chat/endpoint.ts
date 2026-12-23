import { ChatRequestError } from "./types";

const IPV4_LOOPBACK = /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

function invalidEndpoint(message: string): never {
  throw new ChatRequestError("invalidEndpoint", message);
}

export function resolveChatCompletionsUrl(baseUrl: string): URL {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return invalidEndpoint("Provider base URL is not a valid URL");
  }

  let path = url.pathname.replace(/\/+$/, "");
  if (path === "") {
    path = "/chat/completions";
  } else if (path.endsWith("/chat/completions")) {
    // Already a complete Chat Completions endpoint.
  } else if (path === "/v1" || path.endsWith("/v1")) {
    path = `${path}/chat/completions`;
  } else {
    return invalidEndpoint("Provider base URL has an unsupported terminal path");
  }

  url.pathname = path;
  return url;
}

export function resolveModelsUrl(baseUrl: string): URL {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return invalidEndpoint("Provider base URL is not a valid URL");
  }

  const path = url.pathname.replace(/\/+$/, "");
  if (path.endsWith("/chat/completions")) {
    url.pathname = `${path.slice(0, -"/chat/completions".length)}/models`;
  } else if (path === "") {
    url.pathname = "/models";
  } else if (path.endsWith("/v1")) {
    url.pathname = `${path}/models`;
  } else {
    return invalidEndpoint("Provider base URL has an unsupported terminal path");
  }
  return url;
}

export function validateEndpoint(input: URL): URL {
  const url = new URL(input.href);
  const protocol = url.protocol.toLowerCase();
  if (protocol !== "https:" && protocol !== "http:") {
    return invalidEndpoint("Only HTTPS endpoints are allowed");
  }

  if (url.username !== "" || url.password !== "") {
    return invalidEndpoint("Endpoint URL must not contain userinfo");
  }
  if (url.search !== "" || url.hash !== "" || url.href.includes("?") || url.href.includes("#")) {
    return invalidEndpoint("Endpoint URL must not contain a query or fragment");
  }
  if (url.hostname === "") {
    return invalidEndpoint("Endpoint URL must include a host");
  }

  if (protocol === "http:") {
    const hostname = url.hostname.toLowerCase();
    if (hostname === "localhost") {
      url.hostname = "127.0.0.1";
    } else if (hostname === "[::1]" || hostname === "::1") {
      // IPv6 loopback literal is already canonicalized by the URL parser.
    } else if (!IPV4_LOOPBACK.test(hostname)) {
      return invalidEndpoint("Plain HTTP is allowed only for loopback endpoints");
    }
  }

  return url;
}
