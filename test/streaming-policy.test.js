import assert from "node:assert/strict";
import test from "node:test";
import { HttpModelProvider } from "../src/model-provider.js";
import { NetworkPolicy } from "../src/network-policy.js";
import { RuntimeError } from "../src/principal.js";

function sseResponse(events) {
  const payload = [
    ...events.map((event) => `data: ${JSON.stringify(event)}\n\n`),
    "data: [DONE]\n\n",
  ].join("");
  return new Response(payload, {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

test("model provider requests streaming and assembles tool call fragments", async () => {
  let requestBody = null;
  const provider = new HttpModelProvider({
    endpoint: "https://model.example/v1/chat",
    model: "sinera-model",
    fetchImpl: async (_url, options) => {
      requestBody = JSON.parse(options.body);
      assert.equal(options.headers.Accept, "text/event-stream");
      return sseResponse([
        { choices: [{ delta: { content: "Hel" } }] },
        { choices: [{ delta: { content: "lo" } }] },
        {
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: "call-1",
                function: { name: "sinera_get_", arguments: "{\"section\":" },
              }],
            },
          }],
        },
        {
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                function: { name: "profile", arguments: "\"summary\"}" },
              }],
            },
          }],
        },
      ]);
    },
  });

  const events = [];
  for await (const event of provider.stream({ messages: [], tools: [], signal: undefined })) {
    events.push(event);
  }

  assert.equal(requestBody.stream, true);
  assert.deepEqual(events.slice(0, 2), [
    { type: "text_delta", delta: "Hel" },
    { type: "text_delta", delta: "lo" },
  ]);
  assert.deepEqual(events.at(-1), {
    type: "completed",
    content: "Hello",
    toolCalls: [{
      id: "call-1",
      name: "sinera_get_profile",
      arguments: { section: "summary" },
    }],
  });
});

test("plugin network policy allows only configured origin and path", async () => {
  const observed = [];
  const policy = new NetworkPolicy({
    fetchImpl: async (url, options) => {
      observed.push({ url: String(url), redirect: options.redirect });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  policy.bind("sinera-app", [{ origin: "https://sinera.example", pathPrefixes: ["/v1/"] }]);
  const network = policy.client(["sinera-app"]);

  const response = await network.fetch("https://sinera.example/v1/me");
  assert.equal(response.status, 200);
  assert.deepEqual(observed, [{ url: "https://sinera.example/v1/me", redirect: "manual" }]);

  await assert.rejects(
    network.fetch("https://other.example/v1/me"),
    (error) => error instanceof RuntimeError && error.code === "PLUGIN_NETWORK_FORBIDDEN",
  );
  await assert.rejects(
    network.fetch("https://sinera.example/private"),
    (error) => error instanceof RuntimeError && error.code === "PLUGIN_NETWORK_FORBIDDEN",
  );
});

test("plugin network policy refuses redirects instead of following them", async () => {
  const policy = new NetworkPolicy({
    fetchImpl: async () => new Response(null, {
      status: 302,
      headers: { Location: "https://other.example/escape" },
    }),
  });
  policy.bind("sinera-app", [{ origin: "https://sinera.example", pathPrefixes: ["/v1/"] }]);
  const network = policy.client(["sinera-app"]);

  await assert.rejects(
    network.fetch("https://sinera.example/v1/me"),
    (error) => error instanceof RuntimeError && error.code === "PLUGIN_NETWORK_REDIRECT_FORBIDDEN",
  );
});
