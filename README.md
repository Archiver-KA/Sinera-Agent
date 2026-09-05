# Sinera Agent

Sinera-native agent runtime for the Sinera application.

The repository owns the Agent session/event protocol, model adapter, tool registry, plugin contract, approval state machine, and authenticated HTTP/SSE API. It is implemented around Sinera-owned interfaces and does not import external agent-runtime source or packages.

## Security invariants

- Sinera `/v1/me` is the identity authority. Caller-supplied user IDs are never trusted.
- Agent orchestration is not business authority. Domain state and authorization remain in the existing Sinera `/v1` APIs.
- Read and write tools are explicit. Write tools require an approval bound to user, session, call, tool, and arguments before execution.
- Conversation events are append-only and ordered per session.
- Message acceptance is idempotent and persisted before model interaction starts.
- Interrupted turns fail closed after restart; they are not silently replayed.
- Provider/model credentials are server-only.
- `npm run check:brand` rejects forbidden upstream-brand tokens in repository paths and text content.

## Current foundation

Implemented:

- authenticated Agent sessions;
- durable SQLite session/event authority;
- append-only persisted event log;
- idempotent prompt/message submission;
- SSE replay and live events;
- restart recovery for interrupted turns;
- response cancellation;
- provider-neutral model adapter;
- Sinera plugin registry;
- read-only account/profile native plugin;
- explicit write-tool approval state machine;
- brand gate;
- Node test suite.

Current deployment constraint: run one Agent process for one runtime database authority. Write-tool effects still require their own idempotency contract at the target Sinera `/v1` command boundary before write plugins are enabled.

## Runtime

Node version is pinned in `.nvmrc` and matches the current Sinera App runtime baseline.

```bash
cp .env.example .env
npm test
npm run check:brand
npm start
```

The default persistent database path is `./data/sinera-agent.sqlite`; configure `SINERA_AGENT_DB_PATH` to a mounted persistent volume in deployment.

Health:

```http
GET /health
```

Agent API:

```text
GET  /v1/agent/plugins
GET  /v1/agent/sessions
POST /v1/agent/sessions
GET  /v1/agent/sessions/:sessionId
POST /v1/agent/sessions/:sessionId/messages
GET  /v1/agent/sessions/:sessionId/events
POST /v1/agent/sessions/:sessionId/stop
POST /v1/agent/approvals/:approvalId
```

Message submission requires an `Idempotency-Key` header. Automatic transport retries must reuse the same key and content.

All Agent routes require the same Sinera Bearer token used by the current app. The runtime verifies it through `GET {SINERA_APP_API_BASE_URL}/v1/me`.

## Documentation

- `docs/ARCHITECTURE.md` — authority boundaries, durable event/idempotency protocol, plugin model, approval ordering, production blockers.
- `docs/SINERA_APP_INTEGRATION.md` — exact integration plan for `Archiver-KA/sinera-app`, including idempotent browser submission and event mapping for `ConversationWorkspace.jsx`.

## Development

Read `AGENTS.md` before changing the repository. Work on a feature branch and open a pull request against `main`.
