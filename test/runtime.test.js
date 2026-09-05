import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ApprovalStore } from "../src/approval-store.js";
import { AgentRuntime } from "../src/agent-runtime.js";
import { NetworkPolicy } from "../src/network-policy.js";
import { RuntimeError, SineraPrincipalResolver } from "../src/principal.js";
import { RuntimeStore } from "../src/runtime-store.js";
import { PluginRegistry, ToolRegistry } from "../src/tool-registry.js";

const principal = Object.freeze({
  applicationUserId: "user-1",
  accountState: "active",
  cellId: "cell-1",
  authorization: "Bearer signed-token",
});

function createRuntime({ store = new RuntimeStore(), model } = {}) {
  const approvals = new ApprovalStore();
  const tools = new ToolRegistry({ approvals });
  const network = new NetworkPolicy({ fetchImpl: async () => new Response(null, { status: 503 }) });
  const plugins = new PluginRegistry({ tools, network });
  const selectedModel =
    model ??
    ({
      async complete() {
        return { content: "Sinera response", toolCalls: [] };
      },
    });
  return {
    store,
    runtime: new AgentRuntime({
      model: selectedModel,
      tools,
      plugins,
      approvals,
      store,
      maxSteps: 2,
    }),
  };
}

test("principal resolver delegates identity authority to Sinera /v1/me", async () => {
  let observedAuthorization = null;
  const resolver = new SineraPrincipalResolver({
    baseUrl: "https://sinera.example",
    fetchImpl: async (url, options) => {
      assert.equal(url, "https://sinera.example/v1/me");
      observedAuthorization = options.headers.Authorization;
      return new Response(
        JSON.stringify({
          applicationUserId: "user-1",
          accountState: "active",
          cellId: "cell-1",
          requestId: "request-1",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });

  const resolved = await resolver.resolve("Bearer signed-token");
  assert.equal(observedAuthorization, "Bearer signed-token");
  assert.equal(resolved.applicationUserId, "user-1");
  assert.equal(resolved.accountState, "active");
});

test("write tools cannot execute before a bound approval is consumed", async () => {
  const approvals = new ApprovalStore();
  const tools = new ToolRegistry({ approvals });
  let effects = 0;
  tools.register({
    name: "sinera_test_write",
    description: "Test write",
    effect: "write",
    inputSchema: { type: "object" },
    async execute() {
      effects += 1;
      return { ok: true };
    },
  });

  const call = { id: "call-1", name: "sinera_test_write", arguments: { value: 7 } };
  const first = await tools.execute({ sessionId: "session-1", principal, call });
  assert.equal(first.kind, "approval_required");
  assert.equal(effects, 0);

  approvals.decide({
    approvalId: first.approval.id,
    userId: principal.applicationUserId,
    decision: "approve",
  });
  const completed = await tools.execute({
    sessionId: "session-1",
    principal,
    call,
    approvalId: first.approval.id,
  });
  assert.equal(completed.kind, "completed");
  assert.equal(effects, 1);

  await assert.rejects(
    tools.execute({
      sessionId: "session-1",
      principal,
      call,
      approvalId: first.approval.id,
    }),
  );
  assert.equal(effects, 1);
});

test("agent runtime emits durable append-only user and response events", async () => {
  const { runtime, store } = createRuntime();
  const session = runtime.createSession(principal);
  const accepted = runtime.sendMessage(principal, session.id, "Hello Sinera", "request-0001");
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.replayed, false);

  await new Promise((resolve) => setTimeout(resolve, 20));
  const log = store.replay(session.id);
  assert.deepEqual(
    log.map((event) => event.type),
    ["session.created", "message.user", "response.started", "response.delta", "response.completed"],
  );
  assert.equal(log.at(-1).content, "Sinera response");
  assert.equal(runtime.getSession(principal, session.id).state, "idle");
  store.close();
});

test("agent runtime commits streamed deltas before model completion", async () => {
  let release;
  const hold = new Promise((resolve) => {
    release = resolve;
  });
  const { runtime, store } = createRuntime({
    model: {
      async *stream() {
        yield { type: "text_delta", delta: "first" };
        await hold;
        yield { type: "text_delta", delta: " second" };
        yield { type: "completed", content: "first second", toolCalls: [] };
      },
    },
  });
  const session = runtime.createSession(principal);
  runtime.sendMessage(principal, session.id, "stream it", "request-stream-1");

  await new Promise((resolve) => setImmediate(resolve));
  const partial = store.replay(session.id);
  assert.equal(partial.some((event) => event.type === "response.delta" && event.delta === "first"), true);
  assert.equal(partial.some((event) => event.type === "response.completed"), false);

  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const completed = store.replay(session.id);
  assert.deepEqual(
    completed.filter((event) => event.type === "response.delta").map((event) => event.delta),
    ["first", " second"],
  );
  assert.equal(completed.at(-1).type, "response.completed");
  assert.equal(completed.at(-1).content, "first second");
  store.close();
});

test("same idempotency key replays one accepted message without a second model call", async () => {
  let modelCalls = 0;
  const { runtime, store } = createRuntime({
    model: {
      async complete() {
        modelCalls += 1;
        return { content: "one response", toolCalls: [] };
      },
    },
  });
  const session = runtime.createSession(principal);

  const first = runtime.sendMessage(principal, session.id, "same request", "request-0002");
  const second = runtime.sendMessage(principal, session.id, "same request", "request-0002");

  assert.equal(second.replayed, true);
  assert.equal(second.responseId, first.responseId);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(modelCalls, 1);
  assert.equal(store.replay(session.id).filter((event) => event.type === "message.user").length, 1);
  assert.equal(store.replay(session.id).filter((event) => event.type === "response.started").length, 1);
  store.close();
});

test("same idempotency key cannot be rebound to different content", async () => {
  const { runtime, store } = createRuntime({
    model: {
      async complete({ signal }) {
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        throw new RuntimeError("CANCELLED", 499);
      },
    },
  });
  const session = runtime.createSession(principal);
  runtime.sendMessage(principal, session.id, "first content", "request-0003");

  assert.throws(
    () => runtime.sendMessage(principal, session.id, "different content", "request-0003"),
    (error) => error instanceof RuntimeError && error.code === "IDEMPOTENCY_CONFLICT" && error.status === 409,
  );

  const terminal = new Promise((resolve) => {
    const unsubscribe = store.subscribe(session.id, (event) => {
      if (event.type !== "response.cancelled") return;
      unsubscribe();
      resolve(event);
    });
  });
  runtime.stop(principal, session.id);
  await terminal;
  store.close();
});

test("durable store survives reopen and fails interrupted turns closed", () => {
  const directory = mkdtempSync(join(tmpdir(), "sinera-agent-"));
  const filename = join(directory, "runtime.sqlite");
  try {
    const first = new RuntimeStore({ filename });
    first.createSession({
      id: "session-persisted",
      userId: "user-1",
      cellId: "cell-1",
      createdAt: "2026-09-05T00:00:00.000Z",
    });
    const accepted = first.acceptMessage({
      sessionId: "session-persisted",
      userId: "user-1",
      idempotencyKey: "request-0004",
      requestHash: "hash-1",
      messageId: "message-1",
      responseId: "response-1",
      content: "persist this",
      at: "2026-09-05T00:00:01.000Z",
    });
    assert.equal(accepted.kind, "accepted");
    first.close();

    const second = new RuntimeStore({ filename });
    assert.equal(second.getSession("session-persisted").userId, "user-1");
    assert.equal(second.recoverInterruptedCommands(), 1);
    assert.deepEqual(
      second.replay("session-persisted").map((event) => event.type),
      ["session.created", "message.user", "response.started", "response.failed"],
    );
    assert.equal(second.replay("session-persisted").at(-1).code, "RUNTIME_RESTARTED");

    const replay = second.acceptMessage({
      sessionId: "session-persisted",
      userId: "user-1",
      idempotencyKey: "request-0004",
      requestHash: "hash-1",
      messageId: "ignored-message",
      responseId: "ignored-response",
      content: "persist this",
    });
    assert.equal(replay.kind, "replay");
    assert.equal(replay.responseId, "response-1");
    assert.equal(replay.status, "failed");
    assert.equal(second.replay("session-persisted").length, 4);
    second.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
