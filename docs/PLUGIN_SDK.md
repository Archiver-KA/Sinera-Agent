# Sinera Plugin SDK contract

This document defines the plugin contract implemented by the current Sinera Agent runtime.

## 1. Trust model

Plugins installed in the Agent process are trusted code. The runtime does not load arbitrary user-supplied JavaScript, remote packages, or dynamic code.

The scoped network client limits the authority intentionally handed to a trusted plugin. It does not turn same-process JavaScript into a security sandbox.

Do not enable untrusted or marketplace plugin code in-process. That requires a separate execution boundary and an IPC permission protocol.

## 2. Plugin shape

A plugin exports an object with `manifest` and `setup`:

```js
export function createExamplePlugin() {
  return {
    manifest: {
      id: "sinera-example",
      version: "0.1.0",
      capabilities: ["example.read"],
      permissions: {
        network: ["example-api"],
      },
    },

    setup({ tools, network }) {
      tools.register({
        name: "sinera_example_read",
        description: "Read example data.",
        effect: "read",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        async execute(_args, context) {
          const response = await network.fetch("https://example.invalid/v1/data", {
            headers: {
              Authorization: context.principal.authorization,
              Accept: "application/json",
            },
            signal: context.signal,
          });
          return response.json();
        },
      });
    },
  };
}
```

A plugin cannot register two tools with the same name. Tool names must match the Sinera tool naming contract enforced by `ToolRegistry`.

## 3. Manifest

Current manifest fields:

```js
{
  id: string,
  version: string,
  capabilities: string[],
  permissions: {
    network: string[]
  }
}
```

`permissions.network` contains symbolic scope names. It never contains a model-provided URL.

A scope is usable only if the runtime binds it before plugin installation. Requesting an unknown scope makes plugin installation fail.

## 4. Runtime network binding

Runtime code owns the mapping from a symbolic scope to exact targets:

```js
network.bind("example-api", [
  {
    origin: "https://api.example.invalid",
    pathPrefixes: ["/v1/"],
  },
]);
```

The resulting plugin network client enforces:

```text
requested URL
  -> HTTP(S) only
  -> no URL credentials
  -> exact configured origin
  -> configured path prefix
  -> redirect disabled
  -> bounded timeout
  -> network request
```

A request outside that boundary fails with `PLUGIN_NETWORK_FORBIDDEN` before the configured fetch implementation is invoked.

A 3xx response fails with `PLUGIN_NETWORK_REDIRECT_FORBIDDEN`; the client never follows a redirect to another origin.

## 5. Tool effects

Every tool declares:

```text
effect = read | write
```

`read` means the Agent approval state machine does not require an explicit approval record before dispatch. It does not grant backend authorization.

`write` means the tool cannot execute until an approval bound to the exact user/session/tool/call/arguments has been approved and consumed.

The target Sinera `/v1` API must still authenticate and authorize the request. Agent approval never substitutes for domain authorization.

## 6. Tool execution context

A tool receives:

```js
{
  principal,
  sessionId,
  callId,
  signal,
}
```

`principal` comes from Sinera `/v1/me`. Plugins must not replace it with caller-supplied IDs.

`signal` must be forwarded into network/provider calls so cancellation can stop work that has not completed.

## 7. Native Sinera App plugin

The current runtime installs one native plugin:

```text
id: sinera-app
network scope: sinera-app
runtime origin: SINERA_APP_API_BASE_URL
allowed path: /v1/
```

Current tools:

```text
sinera_get_account -> GET /v1/me
sinera_get_profile -> GET /v1/me/profile
```

Both are read-only. No write tool is enabled in this slice.

## 8. Adding a plugin safely

Required order:

1. define the plugin ID, capabilities, and exact tool contracts;
2. define required network scopes;
3. bind those scopes to exact runtime-owned origins/path prefixes;
4. register read tools first;
5. verify principal and network-boundary tests;
6. for any write tool, verify the target `/v1` endpoint has authorization and idempotency before enabling it;
7. add explicit approval UI support in Sinera App before enabling the write tool;
8. run `npm run verify` and keep the brand gate passing.

Do not add a generic unrestricted HTTP tool. Do not let model output define a network scope or expand an allowlist.
