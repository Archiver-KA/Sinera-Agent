# Sinera Agent session History contract

This contract exists for the current Sinera App Lists History workflow.

## Authority

History is a projection of the Agent session and append-only Agent event log. It is not a second conversation database.

Session ownership is the verified Sinera `applicationUserId` resolved through `GET {SINERA_APP_API_BASE_URL}/v1/me`. Caller-supplied user identifiers are not accepted by this API.

## List

```http
GET /v1/agent/sessions
Authorization: Bearer <Sinera access token>
```

Response:

```json
{
  "sessions": [
    {
      "id": "...",
      "createdAt": "...",
      "updatedAt": "...",
      "state": "idle",
      "title": "Find verified suppliers in Vietnam",
      "lastMessage": "Three verified suppliers match.",
      "lastAt": "..."
    }
  ]
}
```

`title` is projected from the first `message.user` event and bounded to a short History label. `lastMessage` prefers the latest completed Agent response and otherwise uses the latest user message. `lastAt` follows the durable session update timestamp.

The list is ordered by most recently updated session first.

## Get one session

```http
GET /v1/agent/sessions/:sessionId
Authorization: Bearer <Sinera access token>
```

The response has the same summary shape as a list item. A session owned by another principal is indistinguishable from a missing session and returns `404 NOT_FOUND`.

Conversation content itself remains authoritative in the event stream:

```http
GET /v1/agent/sessions/:sessionId/events?after=<sequence>
```

The browser must rebuild the thread from those events rather than from `lastMessage`.

## Delete

```http
DELETE /v1/agent/sessions/:sessionId
Authorization: Bearer <Sinera access token>
```

Success:

```json
{
  "deleted": true,
  "sessionId": "..."
}
```

Deletion rules:

- ownership is verified before deletion;
- a running or `waiting_approval` session returns `409 CONFLICT`;
- a missing/not-owned session returns `404 NOT_FOUND`;
- SQLite foreign-key cascade removes that Agent session's event log and message-command claims atomically with the session deletion;
- deletion does not affect any Sinera business-domain resource.

## UI rule

The Sinera App may disable the History delete control when the list item reports a non-idle state, but this is only a presentation guard. The Agent server remains the authority that rejects deletion of an active command.
