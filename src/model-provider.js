import { RuntimeError } from "./principal.js";

function parseToolCalls(rawCalls) {
  if (!Array.isArray(rawCalls)) return [];
  return rawCalls.map((item, index) => {
    const name = item?.function?.name;
    if (typeof name !== "string" || !name) throw new RuntimeError("MODEL_PROTOCOL_ERROR", 502);

    let args = {};
    const rawArgs = item?.function?.arguments;
    if (typeof rawArgs === "string" && rawArgs.trim()) {
      try {
        args = JSON.parse(rawArgs);
      } catch {
        throw new RuntimeError("MODEL_PROTOCOL_ERROR", 502);
      }
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      throw new RuntimeError("MODEL_PROTOCOL_ERROR", 502);
    }

    return {
      id: typeof item?.id === "string" && item.id ? item.id : `call_${index + 1}`,
      name,
      arguments: args,
    };
  });
}

export class HttpModelProvider {
  constructor({ endpoint, apiKey, model, timeoutMs = 30_000, fetchImpl = fetch } = {}) {
    this.endpoint = String(endpoint || "").trim();
    this.apiKey = String(apiKey || "").trim();
    this.model = String(model || "").trim();
    this.timeoutMs = Number(timeoutMs) || 30_000;
    this.fetchImpl = fetchImpl;
  }

  async complete({ messages, tools, signal }) {
    if (!this.endpoint || !this.model) {
      throw new RuntimeError("MODEL_UNCONFIGURED", 503);
    }

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const headers = { "Content-Type": "application/json", Accept: "application/json" };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;

    let response;
    try {
      response = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: this.model,
          messages,
          tools: tools.length ? tools : undefined,
          tool_choice: tools.length ? "auto" : undefined,
          stream: false,
        }),
        signal: combinedSignal,
      });
    } catch (cause) {
      if (signal?.aborted) throw cause;
      throw new RuntimeError("MODEL_UNAVAILABLE", 503);
    }

    if (!response.ok) throw new RuntimeError("MODEL_UNAVAILABLE", 503);

    let body;
    try {
      body = await response.json();
    } catch {
      throw new RuntimeError("MODEL_PROTOCOL_ERROR", 502);
    }

    const message = body?.choices?.[0]?.message;
    if (!message || (typeof message.content !== "string" && !Array.isArray(message.tool_calls))) {
      throw new RuntimeError("MODEL_PROTOCOL_ERROR", 502);
    }

    return {
      content: typeof message.content === "string" ? message.content : "",
      toolCalls: parseToolCalls(message.tool_calls),
      providerMessage: message,
    };
  }
}
