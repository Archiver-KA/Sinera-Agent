export class RuntimeError extends Error {
  constructor(code, status, message = code) {
    super(message);
    this.name = "RuntimeError";
    this.code = code;
    this.status = status;
  }
}

export class SineraPrincipalResolver {
  constructor({ baseUrl, fetchImpl = fetch } = {}) {
    this.baseUrl = String(baseUrl || "").replace(/\/+$/, "");
    this.fetchImpl = fetchImpl;
  }

  async resolve(authorization, signal) {
    if (!this.baseUrl) {
      throw new RuntimeError("DEPENDENCY_UNAVAILABLE", 503);
    }
    if (!/^Bearer\s+\S+$/i.test(String(authorization || ""))) {
      throw new RuntimeError("UNAUTHENTICATED", 401);
    }

    let response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/v1/me`, {
        method: "GET",
        headers: {
          Authorization: authorization,
          Accept: "application/json",
        },
        signal,
      });
    } catch (cause) {
      if (signal?.aborted) throw cause;
      throw new RuntimeError("DEPENDENCY_UNAVAILABLE", 503);
    }

    if (!response.ok) {
      if (response.status === 401) throw new RuntimeError("UNAUTHENTICATED", 401);
      if (response.status === 403) throw new RuntimeError("FORBIDDEN", 403);
      throw new RuntimeError("DEPENDENCY_UNAVAILABLE", 503);
    }

    let body;
    try {
      body = await response.json();
    } catch {
      throw new RuntimeError("DEPENDENCY_UNAVAILABLE", 503);
    }

    if (
      typeof body?.applicationUserId !== "string" ||
      !body.applicationUserId ||
      body.accountState !== "active"
    ) {
      throw new RuntimeError("FORBIDDEN", 403);
    }

    return Object.freeze({
      applicationUserId: body.applicationUserId,
      accountState: body.accountState,
      cellId: typeof body.cellId === "string" ? body.cellId : null,
      requestId: typeof body.requestId === "string" ? body.requestId : null,
      authorization,
    });
  }
}
