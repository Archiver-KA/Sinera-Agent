import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ApprovalStore } from "../src/approval-store.js";
import { AgentRuntime } from "../src/agent-runtime.js";
import { NetworkPolicy } from "../src/network-policy.js";
import { RuntimeError } from "../src/principal.js";
import { RuntimeStore } from "../src/runtime-store.js";
import { PluginRegistry, ToolRegistry } from "../src/tool-registry.js";

const principal = Object.freeze({
  applicationUserId: "user-attachments-1",
  accountState: "active",
  cellId: "cell-1",
  authorization: "Bearer signed-token",
});

function createRuntime({ store = new RuntimeStore(), model } = {}) {
  const approvals = new ApprovalStore();
  const tools = new ToolRegistry({ approvals });
  const network = new NetworkPolicy({ fetchImpl: async () => new Response(null, { status: 503 }) });
  const plugins = new PluginRegistry({ tools, network });
  return {
    store,
    runtime: new AgentRuntime({
      model: model ?? {
        async complete() {
          return { content: "Attachment accepted", toolCalls: [] };
        },
      },
      tools,
      plugins,
      approvals,
      store,
      maxSteps: 2,
    }),
  };
}

function saveFile(store, overrides = {}) {
  return store.saveAttachment({
    id: overrides.id || "11111111-1111-4111-8111-111111111111",
    userId: overrides.userId || principal.applicationUserId,
    kind: overrides.kind || "file",
    name: overrides.name || "notes.txt",
    mediaType: overrides.mediaType || "text/plain",
    data: overrides.data || Buffer.from("durable attachment bytes", "utf8"),
  });
}

test("attachment bytes and metadata survive a RuntimeStore restart", () => {
  const root = mkdtempSync(join(tmpdir(), "sinera-agent-attachment-"));
  const filename = join(root, "agent.sqlite");
  try {
    const first = new RuntimeStore({ filename });
    const saved = saveFile(first);
    first.close();

    const second = new RuntimeStore({ filename });
    const restored = second.readAttachment({ id: saved.id, userId: principal.applicationUserId });
    assert.ok(restored);
    assert.equal(restored.kind, "file");
    assert.equal(restored.name, "notes.txt");
    assert.equal(restored.mediaType, "text/plain");
    assert.equal(restored.bytes, Buffer.byteLength("durable attachment bytes"));
    assert.equal(restored.data.toString("utf8"), "durable attachment bytes");
    assert.match(restored.sha256, /^[0-9a-f]{64}$/);
    second.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("message.user stores only immutable attachment refs and preserves order", async () => {
  const { runtime, store } = createRuntime();
  const first = saveFile(store, {
    id: "11111111-1111-4111-8111-111111111111",
    name: "first.txt",
    data: Buffer.from("first file body", "utf8"),
  });
  const second = saveFile(store, {
    id: "22222222-2222-4222-8222-222222222222",
    name: "second.pdf",
    mediaType: "application/pdf",
    data: Buffer.from("%PDF-1.7 test", "utf8"),
  });
  const session = runtime.createSession(principal);

  runtime.sendMessage(
    principal,
    session.id,
    "Review these files",
    "request-attach-0001",
    [
      { id: first.id, kind: first.kind },
      { id: second.id, kind: second.kind },
    ],
  );

  await new Promise((resolve) => setTimeout(resolve, 20));
  const event = store.replay(session.id).find((item) => item.type === "message.user");
  assert.ok(event);
  assert.deepEqual(event.attachments.map((item) => item.id), [first.id, second.id]);
  assert.deepEqual(
    Object.keys(event.attachments[0]).sort(),
    ["bytes", "id", "kind", "mediaType", "name", "sha256"].sort(),
  );
  const durableJson = JSON.stringify(event);
  assert.equal(durableJson.includes("first file body"), false);
  assert.equal(durableJson.includes("data:"), false);
  assert.equal(durableJson.includes("blob:"), false);
  assert.equal(durableJson.includes("/tmp/"), false);
  store.close();
});

test("attachment refs participate in the idempotency request hash", async () => {
  const { runtime, store } = createRuntime({
    model: {
      async complete({ signal }) {
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        throw new RuntimeError("CANCELLED", 499);
      },
    },
  });
  const first = saveFile(store, { id: "11111111-1111-4111-8111-111111111111" });
  const second = saveFile(store, { id: "22222222-2222-4222-8222-222222222222" });
  const session = runtime.createSession(principal);

  runtime.sendMessage(
    principal,
    session.id,
    "same text",
    "request-attach-0002",
    [{ id: first.id, kind: first.kind }],
  );

  assert.throws(
    () => runtime.sendMessage(
      principal,
      session.id,
      "same text",
      "request-attach-0002",
      [{ id: second.id, kind: second.kind }],
    ),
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

test("a principal cannot attach another user's durable object", () => {
  const { runtime, store } = createRuntime();
  const foreign = saveFile(store, {
    id: "33333333-3333-4333-8333-333333333333",
    userId: "other-user",
  });
  const session = runtime.createSession(principal);

  assert.throws(
    () => runtime.sendMessage(
      principal,
      session.id,
      "foreign attachment",
      "request-attach-0003",
      [{ id: foreign.id, kind: foreign.kind }],
    ),
    (error) => error instanceof RuntimeError && error.code === "ATTACHMENT_NOT_FOUND" && error.status === 404,
  );
  store.close();
});

test("attachment kind is bound to stored metadata", () => {
  const { runtime, store } = createRuntime();
  const saved = saveFile(store, { id: "44444444-4444-4444-8444-444444444444" });
  const session = runtime.createSession(principal);

  assert.throws(
    () => runtime.sendMessage(
      principal,
      session.id,
      "wrong kind",
      "request-attach-0004",
      [{ id: saved.id, kind: "image" }],
    ),
    (error) => error instanceof RuntimeError && error.code === "INVALID_ATTACHMENT" && error.status === 400,
  );
  store.close();
});
