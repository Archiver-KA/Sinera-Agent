import { randomUUID } from "node:crypto";
import http from "node:http";
import { ApprovalStore } from "./approval-store.js";
import { AgentRuntime } from "./agent-runtime.js";
import { HttpModelProvider } from "./model-provider.js";
import { NetworkPolicy } from "./network-policy.js";
import { RuntimeError, SineraPrincipalResolver } from "./principal.js";
import { RuntimeStore } from "./runtime-store.js";
import { createSineraAppPlugin } from "./sinera-app-plugin.js";
import { PluginRegistry, ToolRegistry } from "./tool-registry.js";

const host = process.env.SINERA_AGENT_HOST || "127.0.0.1";
const port = Number(process.env.SINERA_AGENT_PORT || 8788);
const apiBaseUrl = String(process.env.SINERA_APP_API_BASE_URL || "").replace(/\/+$/, "");
const maxAttachmentBytes = Math.max(
  1,
  Number(process.env.SINERA_AGENT_ATTACHMENT_MAX_BYTES || 20 * 1024 * 1024) || 20 * 1024 * 1024,
);
const allowedOrigins = new Set(
  String(process.env.SINERA_ALLOWED_ORIGINS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean),
);

const store = new RuntimeStore({
  filename: process.env.SINERA_AGENT_DB_PATH || "./data/sinera-agent.sqlite",
});
const recoveredTurns = store.recoverInterruptedCommands();
if (recoveredTurns > 0) {
  console.warn(JSON.stringify({ kind: "sinera.agent.recovered_interrupted_turns", count: recoveredTurns }));
}

const approvals = new ApprovalStore();
const network = new NetworkPolicy({
  timeoutMs: process.env.SINERA_PLUGIN_NETWORK_TIMEOUT_MS || 10_000,
});
if (apiBaseUrl) {
  network.bind("sinera-app", [{ origin: apiBaseUrl, pathPrefixes: ["/v1/"] }]);
}
const tools = new ToolRegistry({ approvals });
const plugins = new PluginRegistry({ tools, network });
plugins.install(createSineraAppPlugin({ apiBaseUrl }));

const model = new HttpModelProvider({
  endpoint: process.env.SINERA_MODEL_ENDPOINT,
  apiKey: process.env.SINERA_MODEL_API_KEY,
  model: process.env.SINERA_MODEL_ID,
  timeoutMs: process.env.SINERA_MODEL_TIMEOUT_MS,
});
const principals = new SineraPrincipalResolver({ baseUrl: apiBaseUrl });
const runtime = new AgentRuntime({
  model,
  tools,
  plugins,
  approvals,
  store,
  maxSteps: process.env.SINERA_MAX_AGENT_STEPS,
});

const RASTER_MEDIA_TYPES = Object.freeze({
  "image/png": "png",
  "image/jpeg": "jpeg",
  "image/webp": "webp",
  "image/gif": "gif",
});

function corsHeaders(req) {
  const origin = String(req.headers.origin || "");
  if (!origin) return {};
  if (!allowedOrigins.has(origin)) throw new RuntimeError("FORBIDDEN", 403);
  return {
    "Access-Control-Allow-Origin": origin,
    Vary: "Origin",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Idempotency-Key, Last-Event-ID",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  };
}

function writeJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

function writeError(res, error, headers = {}) {
  const known = error instanceof RuntimeError;
  writeJson(
    res,
    known ? error.status : 500,
    { error: { code: known ? error.code : "INTERNAL_ERROR" } },
    headers,
  );
}

async function readJson(req, maxBytes = 64 * 1024) {
  const bytes = await readBytes(req, maxBytes);
  if (bytes.length === 0) return {};
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new RuntimeError("INVALID_REQUEST", 400);
  }
}

async function readBytes(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new RuntimeError("PAYLOAD_TOO_LARGE", 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function normalizedMediaType(value) {
  const type = String(value || "application/octet-stream")
    .split(";", 1)[0]
    .trim()
    .toLowerCase();
  return type || "application/octet-stream";
}

function sanitizedAttachmentName(value) {
  const name = String(value || "Attachment")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\\/]/g, "_")
    .trim();
  return (name || "Attachment").slice(0, 240);
}

function detectedRasterMediaType(bytes) {
  if (
    bytes.length >= 8
    && bytes[0] === 0x89
    && bytes[1] === 0x50
    && bytes[2] === 0x4e
    && bytes[3] === 0x47
    && bytes[4] === 0x0d
    && bytes[5] === 0x0a
    && bytes[6] === 0x1a
    && bytes[7] === 0x0a
  ) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6) {
    const prefix = bytes.subarray(0, 6).toString("ascii");
    if (prefix === "GIF87a" || prefix === "GIF89a") return "image/gif";
  }
  if (
    bytes.length >= 12
    && bytes.subarray(0, 4).toString("ascii") === "RIFF"
    && bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) return "image/webp";
  return null;
}

function attachmentStorageMetadata(bytes, declaredMediaType) {
  const detected = detectedRasterMediaType(bytes);
  if (RASTER_MEDIA_TYPES[declaredMediaType] && detected !== declaredMediaType) {
    throw new RuntimeError("ATTACHMENT_TYPE_MISMATCH", 400);
  }
  if (detected) return { kind: "image", mediaType: detected };
  return { kind: "file", mediaType: declaredMediaType };
}

function parseAfterSequence(req, sessionId, url) {
  const explicit = Number(url.searchParams.get("after") || 0);
  if (Number.isSafeInteger(explicit) && explicit >= 0) return explicit;
  const lastId = String(req.headers["last-event-id"] || "");
  const prefix = `${sessionId}:`;
  if (!lastId.startsWith(prefix)) return 0;
  const sequence = Number(lastId.slice(prefix.length));
  return Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : 0;
}

function writeSse(res, event) {
  res.write(`id: ${event.id}\n`);
  res.write(`event: ${event.type}\n`);
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

async function authenticate(req) {
  return principals.resolve(req.headers.authorization);
}

function historySession(principal, summary) {
  const current = runtime.getSession(principal, summary.id);
  return {
    ...current,
    title: summary.title,
    lastMessage: summary.lastMessage,
    lastAt: summary.lastAt,
  };
}

const server = http.createServer(async (req, res) => {
  let cors = {};
  try {
    cors = corsHeaders(req);
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (req.method === "GET" && url.pathname === "/health") {
      writeJson(res, 200, { status: "ok", service: "sinera-agent", apiVersion: "v1" }, cors);
      return;
    }

    if (!url.pathname.startsWith("/v1/agent/")) throw new RuntimeError("NOT_FOUND", 404);
    const principal = await authenticate(req);

    if (req.method === "GET" && url.pathname === "/v1/agent/plugins") {
      writeJson(res, 200, { plugins: plugins.list() }, cors);
      return;
    }

    if (url.pathname === "/v1/agent/attachments" && req.method === "POST") {
      const data = await readBytes(req, maxAttachmentBytes);
      if (data.length === 0) throw new RuntimeError("INVALID_ATTACHMENT", 400);
      const declaredMediaType = normalizedMediaType(req.headers["content-type"]);
      const metadata = attachmentStorageMetadata(data, declaredMediaType);
      const attachment = store.saveAttachment({
        id: randomUUID(),
        userId: principal.applicationUserId,
        kind: metadata.kind,
        name: sanitizedAttachmentName(url.searchParams.get("name")),
        mediaType: metadata.mediaType,
        data,
      });
      writeJson(res, 201, { attachment }, cors);
      return;
    }

    const attachmentMatch = url.pathname.match(/^\/v1\/agent\/attachments\/([0-9a-f-]+)$/i);
    if (attachmentMatch && req.method === "GET") {
      const attachment = store.readAttachment({
        id: attachmentMatch[1],
        userId: principal.applicationUserId,
      });
      if (!attachment) throw new RuntimeError("NOT_FOUND", 404);
      res.writeHead(200, {
        "Content-Type": attachment.mediaType,
        "Content-Length": attachment.bytes,
        "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(attachment.name)}`,
        "X-Content-Type-Options": "nosniff",
        ...cors,
      });
      res.end(attachment.data);
      return;
    }

    if (url.pathname === "/v1/agent/sessions") {
      if (req.method === "POST") {
        writeJson(res, 201, runtime.createSession(principal), cors);
        return;
      }
      if (req.method === "GET") {
        const sessions = store
          .listSessionSummaries(principal.applicationUserId)
          .map((summary) => historySession(principal, summary));
        writeJson(res, 200, { sessions }, cors);
        return;
      }
    }

    const sessionMatch = url.pathname.match(/^\/v1\/agent\/sessions\/([0-9a-f-]+)(?:\/(messages|events|stop))?$/i);
    if (sessionMatch) {
      const [, sessionId, action] = sessionMatch;

      if (!action && req.method === "GET") {
        runtime.assertOwnedSession(principal, sessionId);
        const summary = store.getSessionSummary(sessionId);
        if (!summary) throw new RuntimeError("NOT_FOUND", 404);
        writeJson(res, 200, historySession(principal, summary), cors);
        return;
      }

      if (!action && req.method === "DELETE") {
        const current = runtime.getSession(principal, sessionId);
        if (current.state !== "idle") throw new RuntimeError("CONFLICT", 409);
        const outcome = store.deleteSession({
          sessionId,
          userId: principal.applicationUserId,
        });
        if (outcome.kind === "not_found") throw new RuntimeError("NOT_FOUND", 404);
        if (outcome.kind === "busy") throw new RuntimeError("CONFLICT", 409);
        writeJson(res, 200, { deleted: true, sessionId }, cors);
        return;
      }

      if (action === "messages" && req.method === "POST") {
        const body = await readJson(req);
        const idempotencyKey = String(req.headers["idempotency-key"] || "");
        writeJson(
          res,
          202,
          runtime.sendMessage(principal, sessionId, body.content, idempotencyKey, body.attachments),
          cors,
        );
        return;
      }

      if (action === "stop" && req.method === "POST") {
        writeJson(res, 200, runtime.stop(principal, sessionId), cors);
        return;
      }

      if (action === "events" && req.method === "GET") {
        runtime.assertOwnedSession(principal, sessionId);
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          ...cors,
        });
        res.write(": connected\n\n");
        const after = parseAfterSequence(req, sessionId, url);
        for (const event of store.replay(sessionId, after)) writeSse(res, event);
        const unsubscribe = store.subscribe(sessionId, (event) => writeSse(res, event));
        const heartbeat = setInterval(() => res.write(": keepalive\n\n"), 15_000);
        req.on("close", () => {
          clearInterval(heartbeat);
          unsubscribe();
        });
        return;
      }
    }

    const approvalMatch = url.pathname.match(/^\/v1\/agent\/approvals\/([0-9a-f-]+)$/i);
    if (approvalMatch && req.method === "POST") {
      const body = await readJson(req, 2048);
      const result = await runtime.decideApproval(principal, approvalMatch[1], body.decision);
      writeJson(res, 200, result, cors);
      return;
    }

    throw new RuntimeError("NOT_FOUND", 404);
  } catch (error) {
    if (!res.headersSent) writeError(res, error, cors);
    else res.end();
  }
});

function shutdown(signal) {
  console.log(JSON.stringify({ kind: "sinera.agent.stopping", signal }));
  server.close(() => {
    store.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));

server.listen(port, host, () => {
  console.log(JSON.stringify({ kind: "sinera.agent.started", host, port }));
});
