import assert from "node:assert/strict";
import test from "node:test";
import { ApprovalStore } from "../src/approval-store.js";
import { AgentRuntime } from "../src/agent-runtime.js";
import { EventStore } from "../src/event-store.js";
import { SineraPrincipalResolver } from "../src/principal.js";
import { PluginRegistry, ToolRegistry } from "../src/tool-registry.js";

const principal = Object.freeze({
  applicationUserId: "user-1",
  accountState: "active",
  cellId: "cell-1",
  authorization: "Bearer signed-token",
});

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

test("agent runtime emits append-only user and response events", async () => {
  const approvals = new ApprovalStore();
  const events = new EventStore();
  const tools = new ToolRegistry({ approvals });
  const plugins = new PluginRegistry({ tools });
  const model = {
    async complete() {
      return { content: "Sinera response", toolCalls: [] };
    },
  };
  const runtime = new AgentRuntime({ model, tools, plugins, approvals, events, maxSteps: 2 });
  const session = runtime.createSession(principal);
  const accepted = runtime.sendMessage(principal, session.id, "Hello Sinera");
  assert.equal(accepted.accepted, true);

  await new Promise((resolve) => setTimeout(resolve, 10));
  const log = events.replay(session.id);
  assert.deepEqual(
    log.map((event) => event.type),
    ["session.created", "message.user", "response.started", "response.delta", "response.completed"],
  );
  assert.equal(log.at(-1).content, "Sinera response");
  assert.equal(runtime.getSession(principal, session.id).state, "idle");
});
