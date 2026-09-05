import assert from "node:assert/strict";
import test from "node:test";
import { RuntimeStore } from "../src/runtime-store.js";

test("session history is projected from durable events and completed sessions can be deleted", () => {
  const store = new RuntimeStore();
  store.createSession({
    id: "session-history",
    userId: "user-1",
    cellId: "cell-1",
    createdAt: "2026-09-05T00:00:00.000Z",
  });

  const accepted = store.acceptMessage({
    sessionId: "session-history",
    userId: "user-1",
    idempotencyKey: "history-0001",
    requestHash: "hash-history",
    messageId: "message-history",
    responseId: "response-history",
    content: "Find verified suppliers in Vietnam",
    at: "2026-09-05T00:00:01.000Z",
  });
  assert.equal(accepted.kind, "accepted");

  store.append("session-history", "response.delta", {
    responseId: "response-history",
    delta: "Three verified suppliers match.",
  });
  store.finishResponse({
    sessionId: "session-history",
    responseId: "response-history",
    status: "completed",
    type: "response.completed",
    data: { content: "Three verified suppliers match." },
  });

  const summary = store.getSessionSummary("session-history");
  assert.equal(summary.title, "Find verified suppliers in Vietnam");
  assert.equal(summary.lastMessage, "Three verified suppliers match.");
  assert.equal(store.listSessionSummaries("user-1")[0].id, "session-history");

  assert.deepEqual(
    store.deleteSession({ sessionId: "session-history", userId: "user-2" }),
    { kind: "not_found" },
  );
  assert.deepEqual(
    store.deleteSession({ sessionId: "session-history", userId: "user-1" }),
    { kind: "deleted" },
  );
  assert.equal(store.getSession("session-history"), null);
  assert.deepEqual(store.replay("session-history"), []);
  store.close();
});

test("session deletion fails closed while a command is active", () => {
  const store = new RuntimeStore();
  store.createSession({
    id: "session-active",
    userId: "user-1",
    cellId: "cell-1",
    createdAt: "2026-09-05T00:00:00.000Z",
  });
  store.acceptMessage({
    sessionId: "session-active",
    userId: "user-1",
    idempotencyKey: "history-0002",
    requestHash: "hash-active",
    messageId: "message-active",
    responseId: "response-active",
    content: "Keep this active",
    at: "2026-09-05T00:00:01.000Z",
  });

  assert.deepEqual(
    store.deleteSession({ sessionId: "session-active", userId: "user-1" }),
    { kind: "busy" },
  );
  assert.equal(store.getSession("session-active").id, "session-active");
  store.close();
});
