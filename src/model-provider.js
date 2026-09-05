import { RuntimeError } from "./principal.js";

function finalizeToolCalls(accumulators) {
  return [...accumulators.entries()]
    .sort(([left], [right]) => left - right)
    .map(([index, item]) => {
      if (!item.name) throw new RuntimeError("MODEL_PROTOCOL_ERROR", 502);
      let args = {};
      if (item.arguments.trim()) {
        try {
          args = JSON.parse(item.arguments);
        } catch {
          throw new RuntimeError("MODEL_PROTOCOL_ERROR", 502);
        }
      }
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        throw new RuntimeError("MODEL_PROTOCOL_ERROR", 502);
      }
      return {
        id: item.id || `call_${index + 1}`,
        name: item.name,
        arguments: args,
      };
    });
}

function applyToolDeltas(accumulators, rawCalls) {
  if (rawCalls === undefined) return;
  if (!Array.isArray(rawCalls)) throw new RuntimeError("MODEL_PROTOCOL_ERROR", 502);

  rawCalls.forEach((item, fallbackIndex) => {
    const index = Number.isSafeInteger(item?.index) && item.index >= 0 ? item.index : fallbackIndex;
    const current = accumulators.get(index) ?? { id: "", name: "", arguments: "" };
    if (typeof item?.id === "string" && item.id) current.id = item.id;
    if (typeof item?.function?.name === "string") current.name += item.function.name;
    if (typeof item?.function?.arguments === "string") current.arguments += item.function.arguments;
    accumulators.set(index, current);
  });
}

async function* readSseData(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      while (true) {
        const boundary = buffer.match(/\r?\n\r?\n/);
        if (!boundary || boundary.index === undefined) break;
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = frame
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, ""))
          .join("\n");
        if (data) yield data;
      }
    }

    buffer += decoder.decode();
    const data = buffer
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (data) yield data;
  } finally {
    reader.releaseLock();
  }
}

export class HttpModelProvider {
  constructor({ endpoint, apiKey, model, timeoutMs = 30_000, fetchImpl = fetch } = {}) {
    this.endpoint = String(endpoint || "").trim();
    this.apiKey = String(apiKey || "").trim();
    this.model = String(model || "").trim();
    this.timeoutMs = Number(timeoutMs) || 30_000;
    this.fetchImpl = fetchImpl;
  }

  async *stream({ messages, tools, signal }) {
    if (!this.endpoint || !this.model) {
      throw new RuntimeError("MODEL_UNCONFIGURED", 503);
    }

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const headers = { "Content-Type": "application/json", Accept: "text/event-stream" };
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
          stream: true,
        }),
        signal: combinedSignal,
      });
    } catch (cause) {
      if (signal?.aborted) throw cause;
      throw new RuntimeError("MODEL_UNAVAILABLE", 503);
    }

    if (!response.ok) throw new RuntimeError("MODEL_UNAVAILABLE", 503);
    if (!response.body) throw new RuntimeError("MODEL_PROTOCOL_ERROR", 502);
    const contentType = String(response.headers.get("content-type") || "").toLowerCase();
    if (!contentType.includes("text/event-stream")) {
      throw new RuntimeError("MODEL_PROTOCOL_ERROR", 502);
    }

    let content = "";
    let sawChoice = false;
    const toolCalls = new Map();

    try {
      for await (const data of readSseData(response.body)) {
        if (data === "[DONE]") break;

        let body;
        try {
          body = JSON.parse(data);
        } catch {
          throw new RuntimeError("MODEL_PROTOCOL_ERROR", 502);
        }
        if (body?.error) throw new RuntimeError("MODEL_UNAVAILABLE", 503);

        const choice = body?.choices?.[0];
        if (!choice) continue;
        sawChoice = true;
        const delta = choice.delta ?? {};

        if (delta.content !== undefined && typeof delta.content !== "string") {
          throw new RuntimeError("MODEL_PROTOCOL_ERROR", 502);
        }
        if (delta.content) {
          content += delta.content;
          yield { type: "text_delta", delta: delta.content };
        }
        applyToolDeltas(toolCalls, delta.tool_calls);
      }
    } catch (cause) {
      if (signal?.aborted) throw cause;
      if (cause instanceof RuntimeError) throw cause;
      throw new RuntimeError("MODEL_UNAVAILABLE", 503);
    }

    if (!sawChoice) throw new RuntimeError("MODEL_PROTOCOL_ERROR", 502);
    yield {
      type: "completed",
      content,
      toolCalls: finalizeToolCalls(toolCalls),
    };
  }

  async complete(input) {
    let completed = null;
    for await (const event of this.stream(input)) {
      if (event.type === "completed") completed = event;
    }
    if (!completed) throw new RuntimeError("MODEL_PROTOCOL_ERROR", 502);
    return { content: completed.content, toolCalls: completed.toolCalls };
  }
}
