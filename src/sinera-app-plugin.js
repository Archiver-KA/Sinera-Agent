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

function profilePresentation(value) {
  const profile = value?.profile && typeof value.profile === "object" ? value.profile : null;
  const fields = [];
  if (typeof profile?.displayName === "string" && profile.displayName.trim()) {
    fields.push({ label: "Display name", value: profile.displayName.trim() });
  }
  if (typeof profile?.username === "string" && profile.username.trim()) {
    fields.push({ label: "Username", value: profile.username.trim() });
  }
  if (typeof profile?.bio === "string" && profile.bio.trim()) {
    fields.push({ label: "Bio", value: profile.bio.trim() });
  }
  return {
    card: "domain",
    title: "Sinera profile",
    domain: "profile",
    fields,
  };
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
        presentCall() {
          return { card: "generic", title: "Read Sinera account", kind: "read" };
        },
        presentResult(value) {
          return {
            card: "domain",
            title: "Sinera account",
            domain: "account",
            fields: typeof value?.accountState === "string"
              ? [{ label: "Account state", value: value.accountState }]
              : [],
          };
        },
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
        presentCall() {
          return { card: "generic", title: "Read Sinera profile", kind: "read" };
        },
        presentResult: profilePresentation,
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
