import assert from "node:assert/strict";
import test from "node:test";
import { ApprovalStore } from "../src/approval-store.js";
import { AgentRuntime } from "../src/agent-runtime.js";
import { NetworkPolicy } from "../src/network-policy.js";
import { RuntimeStore } from "../src/runtime-store.js";
import { createSineraAppPlugin } from "../src/sinera-app-plugin.js";
import { PluginRegistry, ToolRegistry } from "../src/tool-registry.js";

const principal = Object.freeze({
  applicationUserId: "user-1",
  accountState: "active",
  cellId: "cell-1",
  authorization: "Bearer signed-token",
});

function registries(fetchImpl = async () => new Response(null, { status: 503 })) {
  const approvals = new ApprovalStore();
  const tools = new ToolRegistry({ approvals });
  const network = new NetworkPolicy({ fetchImpl });
  network.bind("sinera-app", [{ origin: "https://sinera.example", pathPrefixes: ["/v1/"] }]);
  const plugins = new PluginRegistry({ tools, network });
  return { approvals, tools, plugins };
}

test("Sinera read tools publish bounded presentation without identity internals", async () => {
  const { tools, plugins } = registries(async (url) => {
    if (String(url).endsWith("/v1/me")) {
      return Response.json({
        applicationUserId: "user-1",
        accountState: "active",
        cellId: "cell-1",
        requestId: "request-1",
      });
    }
    return Response.json({
      profile: {
        displayName: "Ada",
        username: "ada",
        bio: "Builder",
        phoneUnverified: "+10000000000",
        avatarMediaObjectId: "media-1",
        onboardingCompleted: true,
      },
      verifiedEmail: "ada@example.com",
    });
  });
  plugins.install(createSineraAppPlugin({ apiBaseUrl: "https://sinera.example" }));

  assert.deepEqual(
    tools.presentationForCall({ id: "call-1", name: "sinera_get_account", arguments: {} }),
    { card: "generic", title: "Read Sinera account", kind: "read" },
  );

  const account = await tools.execute({
    sessionId: "session-1",
    principal,
    call: { id: "call-1", name: "sinera_get_account", arguments: {} },
  });
  assert.deepEqual(account.presentation, {
    card: "domain",
    title: "Sinera account",
    domain: "account",
    fields: [{ label: "Account state", value: "active" }],
  });
  assert.equal(JSON.stringify(account.presentation).includes("user-1"), false);
  assert.equal(JSON.stringify(account.presentation).includes("cell-1"), false);
  assert.equal(JSON.stringify(account.presentation).includes("request-1"), false);

  const profile = await tools.execute({
    sessionId: "session-1",
    principal,
    call: { id: "call-2", name: "sinera_get_profile", arguments: {} },
  });
  assert.deepEqual(profile.presentation.fields, [
    { label: "Display name", value: "Ada" },
    { label: "Username", value: "ada" },
    { label: "Bio", value: "Builder" },
  ]);
  const encoded = JSON.stringify(profile.presentation);
  assert.equal(encoded.includes("ada@example.com"), false);
  assert.equal(encoded.includes("+10000000000"), false);
  assert.equal(encoded.includes("media-1"), false);
});

test("presenters are not model schema and fail closed without changing tool execution", async () => {
  const { tools } = registries();
  let executions = 0;
  tools.register({
    name: "sinera_test_presenter",
    description: "Test presentation isolation.",
    effect: "read",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    presentCall() {
      return { card: "unsupported", title: "Do not render" };
    },
    presentResult() {
      throw new Error("presentation failed");
    },
    async execute() {
      executions += 1;
      return { authoritative: true };
    },
  });

  const listed = tools.list()[0];
  assert.equal("presentCall" in listed, false);
  assert.equal("presentResult" in listed, false);
  assert.equal("presentCall" in tools.forModel()[0].function, false);
  assert.equal(tools.presentationForCall({ name: "sinera_test_presenter", arguments: {} }), null);

  const outcome = await tools.execute({
    sessionId: "session-1",
    principal,
    call: { id: "call-1", name: "sinera_test_presenter", arguments: {} },
  });
  assert.equal(executions, 1);
  assert.deepEqual(outcome.value, { authoritative: true });
  assert.equal(outcome.presentation, null);
});

test("tool presentation is durable event metadata and replays without replacing tool result", async () => {
  const approvals = new ApprovalStore();
  const tools = new ToolRegistry({ approvals });
  tools.register({
    name: "sinera_test_read",
    description: "Read a test value.",
    effect: "read",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    presentCall() {
      return { card: "generic", title: "Read test value", kind: "read" };
    },
    presentResult(value) {
      return {
        card: "domain",
        title: "Test value",
        domain: "test",
        fields: [{ label: "Value", value: value.value }],
      };
    },
    async execute() {
      return { value: "authoritative-result" };
    },
  });

  let modelCall = 0;
  const model = {
    async complete() {
      modelCall += 1;
      if (modelCall === 1) {
        return {
          content: "",
          toolCalls: [{ id: "call-1", name: "sinera_test_read", arguments: {} }],
        };
      }
      return { content: "Done", toolCalls: [] };
    },
  };
  const store = new RuntimeStore();
  const runtime = new AgentRuntime({ model, tools, plugins: {}, approvals, store, maxSteps: 3 });
  const session = runtime.createSession(principal);
  runtime.sendMessage(principal, session.id, "Read it", "request-present-1");

  await new Promise((resolve) => setTimeout(resolve, 30));
  const events = store.replay(session.id);
  const started = events.find((event) => event.type === "tool.started");
  const completed = events.find((event) => event.type === "tool.completed");
  assert.deepEqual(started.presentation, {
    card: "generic",
    title: "Read test value",
    kind: "read",
  });
  assert.deepEqual(completed.result, { value: "authoritative-result" });
  assert.deepEqual(completed.presentation, {
    card: "domain",
    title: "Test value",
    domain: "test",
    fields: [{ label: "Value", value: "authoritative-result" }],
  });
  assert.deepEqual(store.replay(session.id).find((event) => event.id === completed.id), completed);
  store.close();
});