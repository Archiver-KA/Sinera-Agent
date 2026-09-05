import { createHash, randomUUID } from "node:crypto";
import { RuntimeError } from "./principal.js";

function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export class ApprovalStore {
  #records = new Map();

  create({ sessionId, userId, toolName, callId, arguments: args }) {
    const existing = [...this.#records.values()].find(
      (record) =>
        record.sessionId === sessionId &&
        record.userId === userId &&
        record.callId === callId &&
        record.state === "pending",
    );
    if (existing) return existing;

    const record = {
      id: randomUUID(),
      sessionId,
      userId,
      toolName,
      callId,
      argumentsDigest: digest(args),
      state: "pending",
      createdAt: new Date().toISOString(),
      decidedAt: null,
    };
    this.#records.set(record.id, record);
    return Object.freeze({ ...record });
  }

  decide({ approvalId, userId, decision }) {
    const record = this.#records.get(approvalId);
    if (!record || record.userId !== userId) {
      throw new RuntimeError("NOT_FOUND", 404);
    }
    if (record.state !== "pending") {
      throw new RuntimeError("CONFLICT", 409);
    }
    if (decision !== "approve" && decision !== "deny") {
      throw new RuntimeError("INVALID_REQUEST", 400);
    }
    record.state = decision === "approve" ? "approved" : "denied";
    record.decidedAt = new Date().toISOString();
    return Object.freeze({ ...record });
  }

  consume({ approvalId, sessionId, userId, toolName, callId, arguments: args }) {
    const record = this.#records.get(approvalId);
    if (
      !record ||
      record.sessionId !== sessionId ||
      record.userId !== userId ||
      record.toolName !== toolName ||
      record.callId !== callId ||
      record.argumentsDigest !== digest(args)
    ) {
      throw new RuntimeError("FORBIDDEN", 403);
    }
    if (record.state !== "approved") {
      throw new RuntimeError("APPROVAL_REQUIRED", 409);
    }
    record.state = "consumed";
    return true;
  }

  get(approvalId) {
    const record = this.#records.get(approvalId);
    return record ? Object.freeze({ ...record }) : null;
  }
}
