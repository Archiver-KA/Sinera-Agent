import { RuntimeError } from "./principal.js";

async function readJson(network, url, authorization, signal) {
  const response = await network.fetch(url, {
    method: "GET",
    headers: { Authorization: authorization, Accept: "application/json" },
    signal,
  });

  if (!response.ok) {
    if (response.status === 401) throw new RuntimeError("UNAUTHENTICATED", 401);
    if (response.status === 403) throw new RuntimeError("FORBIDDEN", 403);
    if (response.status === 404) throw new RuntimeError("NOT_FOUND", 404);
    throw new RuntimeError("DEPENDENCY_UNAVAILABLE", 503);
  }

  try {
    return await response.json();
  } catch {
    throw new RuntimeError("DEPENDENCY_UNAVAILABLE", 503);
  }
}

export function createSineraAppPlugin({ apiBaseUrl }) {
  const baseUrl = String(apiBaseUrl || "").replace(/\/+$/, "");

  return {
    manifest: Object.freeze({
      id: "sinera-app",
      version: "0.2.0",
      capabilities: ["account.read", "profile.read"],
      permissions: { network: baseUrl ? ["sinera-app"] : [] },
    }),

    setup({ tools, network }) {
      tools.register({
        name: "sinera_get_account",
        description: "Read the signed-in Sinera account summary.",
        effect: "read",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        async execute(_args, context) {
          if (!baseUrl) throw new RuntimeError("DEPENDENCY_UNAVAILABLE", 503);
          return readJson(network, `${baseUrl}/v1/me`, context.principal.authorization, context.signal);
        },
      });

      tools.register({
        name: "sinera_get_profile",
        description: "Read the signed-in user's Sinera profile.",
        effect: "read",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        async execute(_args, context) {
          if (!baseUrl) throw new RuntimeError("DEPENDENCY_UNAVAILABLE", 503);
          return readJson(
            network,
            `${baseUrl}/v1/me/profile`,
            context.principal.authorization,
            context.signal,
          );
        },
      });
    },
  };
}
