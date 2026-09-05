# Connect Sinera Agent to the current Sinera App

This document targets the current `Archiver-KA/sinera-app` layout.

## 1. Existing App boundaries to preserve

Current product UI:

```text
Frontend/apps-sinera
```

Current shared UI:

```text
Frontend/packages/sinera-ui
```

The current browser API transport is:

```text
Frontend/apps-sinera/src/services/sineraApi.js
```

It uses `VITE_SINERA_API_BASE_URL`, sends the current Bearer token, and deliberately maps server errors to local machine-code messages instead of rendering raw server text.

The current prompt/response UI is:

```text
Frontend/apps-sinera/src/components/ConversationWorkspace.jsx
```

It already owns the Sinera prompt-first stage, `SystemComposer`, History action, response actions, and product styling. Do not replace it with another UI.

## 2. Deployment topology

Use separate origins/configuration for the existing domain API and Agent service:

```text
Browser
  |-- VITE_SINERA_API_BASE_URL -------> Sinera App /v1
  |
  `-- VITE_SINERA_AGENT_BASE_URL -----> Sinera Agent /v1/agent
                                           |
                                           `-----> SINERA_APP_API_BASE_URL /v1
```

Agent configuration:

```text
SINERA_APP_API_BASE_URL=https://<current-sinera-api-origin>
SINERA_ALLOWED_ORIGINS=https://<sinera-web-origin>
SINERA_MODEL_ENDPOINT=https://<model-endpoint>
SINERA_MODEL_API_KEY=<server-only>
SINERA_MODEL_ID=<model-id>
```

Browser configuration:

```text
VITE_SINERA_AGENT_BASE_URL=https://<agent-origin>
```

Never expose `SINERA_MODEL_API_KEY` in the browser.

## 3. Add the browser Agent adapter

Create:

```text
Frontend/apps-sinera/src/services/sineraAgent.js
```

Recommended first implementation:

```js
function agentBaseUrl() {
  return String(import.meta.env.VITE_SINERA_AGENT_BASE_URL || "")
    .trim()
    .replace(/\/+$/, "");
}

async function agentRequest(path, { method = "GET", accessToken, body, signal } = {}) {
  const base = agentBaseUrl();
  if (!base) return { ok: false, code: "DEPENDENCY_UNAVAILABLE" };

  let response;
  try {
    response = await fetch(`${base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch {
    return { ok: false, code: "DEPENDENCY_UNAVAILABLE" };
  }

  let parsed = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }

  if (response.ok) return { ok: true, body: parsed };
  return { ok: false, code: parsed?.error?.code || "INTERNAL_ERROR" };
}

export function createAgentSession(accessToken) {
  return agentRequest("/v1/agent/sessions", { method: "POST", accessToken });
}

export function listAgentSessions(accessToken) {
  return agentRequest("/v1/agent/sessions", { accessToken });
}

export function sendAgentMessage(accessToken, sessionId, content) {
  return agentRequest(`/v1/agent/sessions/${sessionId}/messages`, {
    method: "POST",
    accessToken,
    body: { content },
  });
}

export function stopAgentResponse(accessToken, sessionId) {
  return agentRequest(`/v1/agent/sessions/${sessionId}/stop`, {
    method: "POST",
    accessToken,
  });
}

export function decideAgentApproval(accessToken, approvalId, decision) {
  return agentRequest(`/v1/agent/approvals/${approvalId}`, {
    method: "POST",
    accessToken,
    body: { decision },
  });
}
```

Keep authentication ownership outside this adapter. Pass the access token from the existing app-wide session layer, just as Messenger and other wired workspaces do.

## 4. SSE must use authenticated fetch

Native browser `EventSource` does not provide the required Bearer header. Use `fetch()` and parse the event stream.

Minimal shape:

```js
export async function streamAgentEvents(
  accessToken,
  sessionId,
  { after = 0, signal, onEvent },
) {
  const response = await fetch(
    `${agentBaseUrl()}/v1/agent/sessions/${sessionId}/events?after=${after}`,
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "text/event-stream",
      },
      signal,
    },
  );

  if (!response.ok || !response.body) {
    throw new Error("Agent event stream unavailable");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let boundary;
    while ((boundary = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
      if (!dataLine) continue;
      onEvent(JSON.parse(dataLine.slice(6)));
    }
  }
}
```

Production client work should additionally preserve the latest event `sequence` and reconnect with `after=<sequence>`.

## 5. Map Agent events into `ConversationWorkspace`

Do not expose transport/provider objects to React. Convert events into UI state.

Initial mapping:

| Agent event | UI action |
| --- | --- |
| `message.user` | append/confirm the user message |
| `response.started` | create an empty assistant response and show loading state |
| `response.delta` | append `delta` to the current assistant response |
| `response.completed` | mark response complete and enable response actions |
| `response.failed` | show mapped local error UI from `code` |
| `response.cancelled` | stop loading without inventing response text |
| `tool.started` | show plugin/tool activity state |
| `tool.completed` | complete plugin/tool activity state |
| `approval.required` | open Sinera approval UI |
| `approval.approved` | close approval UI and continue waiting for response |
| `approval.denied` | close approval UI and show denied state |

The current `ConversationWorkspace.jsx` contains static pizza data and static response variants. Remove those mocks only when the Agent adapter is wired; preserve the prompt stage, composer, toolbar, typography, layout, History action, Share/Copy/reaction actions, and existing `@sinera/ui` components.

## 6. Suggested App state ownership

Use one Agent conversation controller above `ConversationWorkspace`:

```text
Lists route/controller
  |
  |-- accessToken            <- existing Sinera session
  |-- activeSessionId        <- Agent session
  |-- sessions[]             <- GET /v1/agent/sessions
  |-- events/messages[]      <- Agent event projection
  |-- streamAbortController  <- browser connection only
  |
  `-- ConversationWorkspace  <- presentation/interactions
```

Do not maintain an independent authoritative conversation copy inside `ConversationWorkspace` after the live integration. Local state may hold draft text, hover state, copy state, reactions, and other view-only values.

## 7. Prompt submit flow

```text
User submits SystemComposer
  -> ensure Sinera access token exists
  -> create Agent session if there is no active session
  -> connect authenticated SSE stream
  -> POST /v1/agent/sessions/:id/messages
  -> server returns 202 + responseId
  -> UI renders only from received events
```

Do not treat the `202` response as proof that model or tool work completed.

## 8. History flow

The existing History UI should load:

```http
GET /v1/agent/sessions
```

Selecting a row switches `activeSessionId`, clears the current projection, and replays:

```http
GET /v1/agent/sessions/:sessionId/events?after=0
```

The current foundation keeps sessions in memory, so this history is not restart-safe yet. Durable session/event storage is a production blocker, not a frontend workaround.

## 9. Approval flow

When the UI receives:

```json
{
  "type": "approval.required",
  "approvalId": "...",
  "callId": "...",
  "tool": "..."
}
```

it must require an explicit user decision and then call:

```http
POST /v1/agent/approvals/:approvalId
Content-Type: application/json

{ "decision": "approve" }
```

or:

```json
{ "decision": "deny" }
```

Do not auto-approve based on tool name, model text, previous approvals, or UI navigation state.

## 10. Current integration checklist

Before changing the App:

- [ ] Agent `npm run verify` passes.
- [ ] Agent deployment can reach existing Sinera `/v1/me`.
- [ ] Browser origin is included in `SINERA_ALLOWED_ORIGINS`.
- [ ] `VITE_SINERA_AGENT_BASE_URL` is configured.
- [ ] Model secret exists only on the Agent server.
- [ ] `/v1/me` returns an active principal for the same Bearer token used by the App.

Then App work:

- [ ] add `sineraAgent.js`;
- [ ] add one Agent conversation controller;
- [ ] replace static response mock in `ConversationWorkspace`;
- [ ] wire History to Agent sessions;
- [ ] wire Stop to `/stop`;
- [ ] add tool activity rendering;
- [ ] add explicit approval UI before any write plugin is enabled;
- [ ] preserve current local error-message policy; never display raw server/provider errors.
