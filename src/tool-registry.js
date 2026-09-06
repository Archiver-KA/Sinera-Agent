import { RuntimeError } from "./principal.js";

const PRESENTATION_CARDS = new Set(["generic", "domain", "web", "terminal", "diff"]);
const TOOL_KINDS = new Set(["read", "edit", "delete", "move", "search", "execute", "fetch", "other"]);
const MAX_PRESENTATION_BYTES = 128 * 1024;

function assertToolName(name) {
  if (!/^[a-z][a-z0-9_]{2,63}$/.test(name)) {
    throw new Error(`Invalid Sinera tool name: ${name}`);
  }
}

function networkPermissions(manifest) {
  const network = manifest?.permissions?.network ?? [];
  if (!Array.isArray(network)) throw new Error(`Plugin ${manifest.id} network permissions must be an array`);
  return Object.freeze([...new Set(network.map((value) => String(value || "").trim()).filter(Boolean))]);
}

function record(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function text(value, maxLength) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return null;
  return trimmed;
}

function optionalText(value, maxLength) {
  if (value === undefined || value === null || value === "") return undefined;
  return text(value, maxLength) ?? undefined;
}

function scalarText(value, maxLength = 1000) {
  if (typeof value === "string") return value.length <= maxLength ? value : null;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  return null;
}

function normalizePresentation(value) {
  const source = record(value);
  if (!source || !PRESENTATION_CARDS.has(source.card)) return null;
  const title = text(source.title, 160);
  if (!title) return null;

  let normalized;
  if (source.card === "generic") {
    const kind = TOOL_KINDS.has(source.kind) ? source.kind : "other";
    normalized = {
      card: "generic",
      title,
      kind,
      ...(optionalText(source.detail, 4000) ? { detail: optionalText(source.detail, 4000) } : {}),
    };
  } else if (source.card === "domain") {
    const domain = text(source.domain, 64);
    if (!domain || !Array.isArray(source.fields) || source.fields.length > 24) return null;
    const fields = [];
    for (const entry of source.fields) {
      const item = record(entry);
      const label = text(item?.label, 80);
      const valueText = scalarText(item?.value);
      if (!label || valueText === null) return null;
      fields.push({ label, value: valueText });
    }
    normalized = { card: "domain", title, domain, fields };
  } else if (source.card === "web") {
    if (source.kind !== "search" && source.kind !== "fetch") return null;
    if (!Array.isArray(source.sources) || source.sources.length > 50) return null;
    const sources = [];
    for (const entry of source.sources) {
      const item = record(entry);
      const url = text(item?.url, 2048);
      if (!url) return null;
      sources.push({
        url,
        ...(optionalText(item?.title, 300) ? { title: optionalText(item.title, 300) } : {}),
        ...(optionalText(item?.snippet, 2000) ? { snippet: optionalText(item.snippet, 2000) } : {}),
        ...(optionalText(item?.publishedAt, 80) ? { publishedAt: optionalText(item.publishedAt, 80) } : {}),
      });
    }
    normalized = {
      card: "web",
      title,
      kind: source.kind,
      sources,
      ...(optionalText(source.query, 1000) ? { query: optionalText(source.query, 1000) } : {}),
      ...(optionalText(source.url, 2048) ? { url: optionalText(source.url, 2048) } : {}),
    };
  } else if (source.card === "terminal") {
    if (source.exitCode !== undefined && !Number.isSafeInteger(source.exitCode)) return null;
    normalized = {
      card: "terminal",
      title,
      ...(optionalText(source.description, 1000) ? { description: optionalText(source.description, 1000) } : {}),
      ...(optionalText(source.cwd, 1024) ? { cwd: optionalText(source.cwd, 1024) } : {}),
      ...(typeof source.output === "string" ? { output: source.output } : {}),
      ...(source.exitCode !== undefined ? { exitCode: source.exitCode } : {}),
      ...(optionalText(source.signal, 80) ? { signal: optionalText(source.signal, 80) } : {}),
    };
  } else {
    if (!Array.isArray(source.diffs) || source.diffs.length === 0 || source.diffs.length > 20) return null;
    const diffs = [];
    for (const entry of source.diffs) {
      const item = record(entry);
      const path = text(item?.path, 1024);
      if (!path || (item.oldText !== null && typeof item.oldText !== "string") || typeof item.newText !== "string") {
        return null;
      }
      diffs.push({ path, oldText: item.oldText, newText: item.newText });
    }
    normalized = { card: "diff", title, diffs };
  }

  let encoded;
  try {
    encoded = JSON.stringify(normalized);
  } catch {
    return null;
  }
  if (Buffer.byteLength(encoded, "utf8") > MAX_PRESENTATION_BYTES) return null;
  return Object.freeze(JSON.parse(encoded));
}

export class ToolRegistry {
  #tools = new Map();

  constructor({ approvals }) {
    this.approvals = approvals;
  }

  register(tool) {
    assertToolName(tool?.name);
    if (this.#tools.has(tool.name)) throw new Error(`Duplicate tool: ${tool.name}`);
    if (typeof tool.execute !== "function") throw new Error(`Tool ${tool.name} has no execute()`);
    if (tool.effect !== "read" && tool.effect !== "write") {
      throw new Error(`Tool ${tool.name} must declare effect=read|write`);
    }
    if (tool.presentCall !== undefined && typeof tool.presentCall !== "function") {
      throw new Error(`Tool ${tool.name} presentCall must be a function`);
    }
    if (tool.presentResult !== undefined && typeof tool.presentResult !== "function") {
      throw new Error(`Tool ${tool.name} presentResult must be a function`);
    }
    this.#tools.set(tool.name, Object.freeze({
      description: "",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      ...tool,
    }));
  }

  list() {
    return [...this.#tools.values()].map(({
      execute: _execute,
      presentCall: _presentCall,
      presentResult: _presentResult,
      ...tool
    }) => tool);
  }

  forModel() {
    return this.list().map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
      },
    }));
  }

  presentationForCall(call) {
    const tool = this.#tools.get(call?.name);
    if (!tool || typeof tool.presentCall !== "function") return null;
    try {
      return normalizePresentation(tool.presentCall(call.arguments));
    } catch {
      return null;
    }
  }

  async execute({ sessionId, principal, call, approvalId = null, signal }) {
    const tool = this.#tools.get(call.name);
    if (!tool) throw new RuntimeError("TOOL_NOT_FOUND", 400);
    if (!call || typeof call.arguments !== "object" || call.arguments === null || Array.isArray(call.arguments)) {
      throw new RuntimeError("INVALID_REQUEST", 400);
    }

    if (tool.effect === "write") {
      if (!approvalId) {
        const approval = this.approvals.create({
          sessionId,
          userId: principal.applicationUserId,
          toolName: tool.name,
          callId: call.id,
          arguments: call.arguments,
        });
        return { kind: "approval_required", approval };
      }
      this.approvals.consume({
        approvalId,
        sessionId,
        userId: principal.applicationUserId,
        toolName: tool.name,
        callId: call.id,
        arguments: call.arguments,
      });
    }

    const context = Object.freeze({
      principal,
      sessionId,
      callId: call.id,
      signal,
    });
    const value = await tool.execute(call.arguments, context);
    let presentation = null;
    if (typeof tool.presentResult === "function") {
      try {
        presentation = normalizePresentation(await tool.presentResult(value, call.arguments, context));
      } catch {
        presentation = null;
      }
    }
    return { kind: "completed", value, presentation };
  }
}

export class PluginRegistry {
  #plugins = new Map();

  constructor({ tools, network }) {
    this.tools = tools;
    this.network = network;
  }

  install(plugin) {
    const manifest = plugin?.manifest;
    if (!manifest || !/^[a-z][a-z0-9-]{2,63}$/.test(manifest.id)) {
      throw new Error("Invalid Sinera plugin manifest");
    }
    if (this.#plugins.has(manifest.id)) throw new Error(`Duplicate plugin: ${manifest.id}`);
    if (typeof plugin.setup !== "function") throw new Error(`Plugin ${manifest.id} has no setup()`);

    const allowedNetwork = networkPermissions(manifest);
    const network = this.network?.client(allowedNetwork);
    if (!network) throw new Error("Plugin registry requires a network policy");

    plugin.setup(Object.freeze({ tools: this.tools, network }));
    this.#plugins.set(
      manifest.id,
      Object.freeze({
        ...manifest,
        permissions: Object.freeze({
          ...(manifest.permissions ?? {}),
          network: allowedNetwork,
        }),
      }),
    );
  }

  list() {
    return [...this.#plugins.values()];
  }
}
