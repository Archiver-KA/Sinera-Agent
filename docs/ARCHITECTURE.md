# Sinera Agent Architecture

## 1. Boundary

Sinera Agent is a standalone orchestration service. It owns agent sessions, append-only conversation events, model turns, tool dispatch, plugin registration, approval state, and the Agent HTTP/SSE protocol.

It does **not** own Sinera account, wallet, asset, order, messaging, funding, or commercial lifecycle state. Those remain authoritative in the existing Sinera App `/v1` domain APIs.

```text
Sinera App UI
    |
    | Bearer token + Agent protocol
    v
Sinera Agent
    |
    | authenticated Sinera tools
    v
Sinera App /v1
    |
    v
Domain authorities
```

## 2. Identity invariant

Sinera Agent never trusts caller-supplied user IDs or parses token claims into authority.

Every protected request forwards the caller's `Authorization: Bearer ...` header to:

```http
GET {SINERA_APP_API_BASE_URL}/v1/me
```

Only an `active` account with a valid `applicationUserId` becomes an Agent principal. The verified `applicationUserId` is the owner key for sessions and approvals.

## 3. Effect ordering

Tool execution order is a security property:

```text
model requests tool
  -> registered tool lookup
  -> input shape check
  -> verified principal
  -> tool effect classification
  -> approval for write tools
  -> approval binding/consume
  -> tool execute
  -> append result event
```

A write approval is bound to:

- session ID;
- application user ID;
- tool name;
- tool-call ID;
- SHA-256 digest of arguments.

An approved record is consumed once. Reusing it for another call, arguments object, user, tool, or session fails closed.

## 4. Session event log

The in-process event log is the current source of truth for one Agent process. Events are append-only and carry a monotonically increasing `sequence` per session.

Initial event types:

```text
session.created
message.user
response.started
response.delta
response.completed
response.failed
response.cancelled
tool.started
tool.completed
tool.denied
approval.required
approval.approved
approval.denied
```

SSE uses the event ID `{sessionId}:{sequence}`. Clients may reconnect with `Last-Event-ID` or `?after=<sequence>` and receive all later events before subscribing to live events.

Current persistence is intentionally memory-only. A durable event repository is required before multi-instance or restart-safe production deployment. It must preserve the same append-only ordering and must not create a second conversation lifecycle.

## 5. Plugin contract

Plugins register through `PluginRegistry.install()` and receive only the Sinera tool registry.

A plugin manifest declares:

```js
{
  id: "sinera-app",
  version: "0.1.0",
  capabilities: ["account.read", "profile.read"]
}
```

A tool declares an explicit effect:

```js
{
  name: "sinera_get_profile",
  description: "Read the signed-in user's Sinera profile.",
  effect: "read",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  execute: async (args, context) => result
}
```

`effect: "write"` is never equivalent to permission. It only activates the mandatory approval state machine. Domain authorization still belongs to the target Sinera `/v1` endpoint.

The initial native plugin exposes only read operations:

- `sinera_get_account` -> `GET /v1/me`
- `sinera_get_profile` -> `GET /v1/me/profile`

No write tool ships enabled in the foundation slice.

## 6. Model boundary

The model adapter is configured only by:

```text
SINERA_MODEL_ENDPOINT
SINERA_MODEL_API_KEY
SINERA_MODEL_ID
```

The runtime sends a chat-completions compatible request with Sinera-owned system instructions and tool schemas. Provider identity is not part of the public Agent protocol, package namespace, event names, plugin IDs, or UI contract.

The initial adapter requests one complete model message and then projects response text into `response.delta` events. Replacing it with true upstream token streaming must not change the external event contract.

## 7. Public API

```http
GET  /health

GET  /v1/agent/plugins
GET  /v1/agent/sessions
POST /v1/agent/sessions
GET  /v1/agent/sessions/:sessionId
POST /v1/agent/sessions/:sessionId/messages
GET  /v1/agent/sessions/:sessionId/events
POST /v1/agent/sessions/:sessionId/stop
POST /v1/agent/approvals/:approvalId
```

All `/v1/agent/*` routes require the Sinera Bearer token and verify it through `/v1/me`.

## 8. Brand gate

`npm run check:brand` scans repository paths and text contents for forbidden upstream-brand tokens. The tokens are assembled inside the scanner so the forbidden spellings are not themselves stored in the repository.

This gate is part of `npm run verify` and CI. Product/runtime naming is Sinera-only.

## 9. Production blockers after this foundation

Before production cutover:

1. replace memory event/session storage with a durable single-writer repository;
2. add bounded idempotency for accepted message commands and write-tool effects;
3. add production telemetry without prompt/token/secret leakage;
4. add a real plugin allowlist/configuration store;
5. add per-plugin network policy and timeouts;
6. add true model streaming behind the unchanged event protocol;
7. add load, reconnect, replay, cancellation, and multi-instance tests;
8. enable write tools only after their target `/v1` domain contracts and approval UI are verified.
