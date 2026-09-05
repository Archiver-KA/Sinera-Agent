import { RuntimeError } from "./principal.js";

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
    this.#tools.set(tool.name, Object.freeze({
      description: "",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      ...tool,
    }));
  }

  list() {
    return [...this.#tools.values()].map(({ execute: _execute, ...tool }) => tool);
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

    const value = await tool.execute(call.arguments, {
      principal,
      sessionId,
      callId: call.id,
      signal,
    });
    return { kind: "completed", value };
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
