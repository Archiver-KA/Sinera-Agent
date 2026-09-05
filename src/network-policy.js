import { RuntimeError } from "./principal.js";

function normalizeScopeName(value) {
  const scope = String(value || "").trim();
  if (!/^[a-z][a-z0-9.-]{2,63}$/.test(scope)) throw new Error(`Invalid network scope: ${scope}`);
  return scope;
}

function normalizeTarget(target) {
  let url;
  try {
    url = new URL(String(target?.origin || ""));
  } catch {
    throw new Error("Network target origin is invalid");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("Network target must use HTTP(S)");
  }
  if (url.username || url.password) throw new Error("Network target origin must not contain credentials");

  const pathPrefixes = Array.isArray(target?.pathPrefixes) && target.pathPrefixes.length
    ? target.pathPrefixes.map((value) => {
        const prefix = String(value || "");
        if (!prefix.startsWith("/")) throw new Error("Network path prefix must start with /");
        return prefix;
      })
    : ["/"];

  return Object.freeze({ origin: url.origin, pathPrefixes: Object.freeze(pathPrefixes) });
}

function pathAllowed(pathname, prefixes) {
  return prefixes.some((prefix) => prefix === "/" || pathname === prefix || pathname.startsWith(prefix));
}

export class NetworkPolicy {
  #scopes = new Map();

  constructor({ fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
    this.fetchImpl = fetchImpl;
    this.timeoutMs = Math.max(100, Number(timeoutMs) || 10_000);
  }

  bind(scopeName, targets) {
    const scope = normalizeScopeName(scopeName);
    if (this.#scopes.has(scope)) throw new Error(`Duplicate network scope: ${scope}`);
    if (!Array.isArray(targets) || targets.length === 0) {
      throw new Error(`Network scope ${scope} has no targets`);
    }
    this.#scopes.set(scope, Object.freeze(targets.map(normalizeTarget)));
  }

  client(scopeNames = []) {
    if (!Array.isArray(scopeNames)) throw new Error("Plugin network permissions must be an array");
    const targets = [];
    for (const rawName of new Set(scopeNames)) {
      const scope = normalizeScopeName(rawName);
      const configured = this.#scopes.get(scope);
      if (!configured) throw new Error(`Unknown network scope: ${scope}`);
      targets.push(...configured);
    }

    return Object.freeze({
      fetch: async (input, init = {}) => {
        let url;
        try {
          url = new URL(String(input));
        } catch {
          throw new RuntimeError("PLUGIN_NETWORK_FORBIDDEN", 403);
        }
        if (url.protocol !== "https:" && url.protocol !== "http:") {
          throw new RuntimeError("PLUGIN_NETWORK_FORBIDDEN", 403);
        }
        if (url.username || url.password) throw new RuntimeError("PLUGIN_NETWORK_FORBIDDEN", 403);

        const allowed = targets.some(
          (target) => target.origin === url.origin && pathAllowed(url.pathname, target.pathPrefixes),
        );
        if (!allowed) throw new RuntimeError("PLUGIN_NETWORK_FORBIDDEN", 403);

        const timeout = AbortSignal.timeout(this.timeoutMs);
        const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
        let response;
        try {
          response = await this.fetchImpl(url, { ...init, redirect: "manual", signal });
        } catch (cause) {
          if (init.signal?.aborted) throw cause;
          throw new RuntimeError("DEPENDENCY_UNAVAILABLE", 503);
        }
        if (response.status >= 300 && response.status < 400) {
          throw new RuntimeError("PLUGIN_NETWORK_REDIRECT_FORBIDDEN", 502);
        }
        return response;
      },
    });
  }
}
