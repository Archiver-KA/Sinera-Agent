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

## 4. Durable session and event authority

`RuntimeStore` is the single source of truth for Agent sessions, conversation events, and accepted message commands. It uses SQLite from Node 24 and is opened by one Agent runtime process.

The database contains three authoritative tables:

```text
sessions
  -> Agent session owner + timestamps

events
  -> append-only ordered event stream

message_commands
  -> idempotency claim + response lifecycle
```

Events carry a monotonically increasing `sequence` per session. Sequence allocation and insert occur inside `BEGIN IMMEDIATE` transactions so two accepted writes cannot claim the same sequence.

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

SSE uses the event ID `{sessionId}:{sequence}`. Clients may reconnect with `Last-Event-ID` or `?after=<sequence>` and receive all later persisted events before subscribing to live events.

The database path is configured by:

```text
SINERA_AGENT_DB_PATH
```

The default is `./data/sinera-agent.sqlite`. Database files are not tracked by Git.

### Restart invariant

A process restart must never silently re-run an in-flight model/tool turn. On startup, every persisted message command still in `running` or `waiting_approval` is atomically transitioned to `failed` and receives:

```text
response.failed
code = RUNTIME_RESTARTED
```

This intentionally prefers an explicit failed turn over duplicate external effects. The UI may let the user retry intentionally with a new idempotency key.

Pending approval records themselves remain process-local in this slice. A restart therefore fails the associated turn closed; it never recreates or auto-approves the pending action.

## 5. Message command idempotency

`POST /v1/agent/sessions/:sessionId/messages` requires:

```http
Idempotency-Key: <8..128 chars>
```

Allowed key characters are ASCII letters, digits, `.`, `_`, `:`, and `-`.

The key is scoped to one session. The runtime stores a SHA-256 digest of the normalized message content.

Acceptance is one SQLite transaction:

```text
verify session owner
  -> find same idempotency key
  -> reject key/payload mismatch
  -> reject another active command
  -> insert command claim
  -> update session timestamp
  -> append message.user
  -> append response.started
  -> COMMIT
  -> start model interaction
```

Effects occur only after the durable claim is committed.

Retry behavior:

- same key + same content: return the original `responseId`; no second `message.user`, `response.started`, or model call;
- same key + different content: `409 IDEMPOTENCY_CONFLICT`;
- different key while another command is `running` or `waiting_approval`: `409 CONFLICT`.

Terminal response events and the message-command terminal state are committed atomically. This prevents restart recovery from appending a false failure after a response was already completed.

## 6. Plugin contract and network capability

Plugins register through `PluginRegistry.install()` and receive a bounded Sinera context:

```js
{
  tools,
  network
}
```

A plugin manifest declares public capabilities and required network scopes:

```js
{
  id: "sinera-app",
  version: "0.2.0",
  capabilities: ["account.read", "profile.read"],
  permissions: {
    network: ["sinera-app"]
  }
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

### Network scope binding

Network authority is configured by the runtime, not chosen by model output or tool arguments.

For the native App plugin the runtime binds:

```text
scope: sinera-app
origin: SINERA_APP_API_BASE_URL
path prefix: /v1/
```

The plugin receives a network client restricted to the scopes in its manifest. The client enforces:

- exact HTTP(S) origin match;
- configured path prefixes;
- no URL credentials;
- `redirect: manual` and rejection of 3xx responses;
- bounded request time through `SINERA_PLUGIN_NETWORK_TIMEOUT_MS`.

The native plugin does not call global `fetch`; its account/profile tools use the scoped client.

The initial native plugin exposes only read operations:

- `sinera_get_account` -> `GET /v1/me`
- `sinera_get_profile` -> `GET /v1/me/profile`

No write tool ships enabled in the foundation slices.

### Trust boundary

`NetworkPolicy` is a capability contract for trusted installed plugins. It is **not** an in-process sandbox: arbitrary JavaScript running in the same process could import other Node APIs or use global networking directly. Therefore dynamic/untrusted plugin code is not loaded by this runtime. Untrusted plugin execution requires an isolated process/worker boundary with independently enforced IPC and network permissions.

## 7. Model streaming boundary

The model adapter is configured only by:

```text
SINERA_MODEL_ENDPOINT
SINERA_MODEL_API_KEY
SINERA_MODEL_ID
SINERA_MODEL_TIMEOUT_MS
```

The runtime sends a streaming chat-completions-compatible request with Sinera-owned system instructions and tool schemas:

```text
stream = true
Accept = text/event-stream
```

Provider identity is not part of the public Agent protocol, package namespace, event names, plugin IDs, or UI contract.

The adapter parses SSE incrementally. Text fragments are yielded immediately as `text_delta`; streamed tool-call name/argument fragments are accumulated by call index and validated only when the model turn completes.

`AgentRuntime` persists each text fragment immediately as:

```text
response.delta
```

It does not wait for the complete provider message. `response.completed.content` is the exact concatenation of the visible deltas across the whole Agent turn, including turns that pass through tools or approval.

The model adapter retains `complete()` only as an internal compatibility wrapper over the streaming implementation. The Agent runtime itself prefers `stream()`.

Transport/protocol failures are projected to stable Sinera error codes; provider response bodies are not surfaced to the browser.

## 8. Public API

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

## 9. Brand gate

`npm run check:brand` scans repository paths and text contents for forbidden upstream-brand tokens. The tokens are assembled inside the scanner so the forbidden spellings are not themselves stored in the repository.

This gate is part of `npm run verify` and CI. Product/runtime naming is Sinera-only.

## 10. Production blockers after W3

Before production cutover:

1. add idempotency contracts for every write-tool effect at the target Sinera `/v1` command boundary;
2. add production telemetry without prompt/token/secret leakage;
3. add a durable plugin allowlist/configuration store;
4. isolate any future untrusted/dynamic plugin code outside the Agent process and enforce capabilities at the IPC boundary;
5. add provider capability/configuration validation before accepting traffic;
6. add load, reconnect, replay, cancellation, corruption/recovery, streaming-fragment, and SQLite lock-contention tests;
7. define multi-instance deployment before running more than one Agent process against one logical runtime authority;
8. enable write tools only after their target `/v1` domain contracts and approval UI are verified.

Until item 7 is closed, deployment is intentionally one Agent process per runtime database authority.
