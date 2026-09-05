export class EventStore {
  #events = new Map();
  #subscribers = new Map();

  append(sessionId, type, data = {}) {
    const list = this.#events.get(sessionId) ?? [];
    const sequence = list.length + 1;
    const event = Object.freeze({
      id: `${sessionId}:${sequence}`,
      sessionId,
      sequence,
      type,
      at: new Date().toISOString(),
      ...data,
    });
    list.push(event);
    this.#events.set(sessionId, list);

    for (const notify of this.#subscribers.get(sessionId) ?? []) notify(event);
    return event;
  }

  replay(sessionId, afterSequence = 0) {
    return [...(this.#events.get(sessionId) ?? [])].filter(
      (event) => event.sequence > afterSequence,
    );
  }

  subscribe(sessionId, notify) {
    const set = this.#subscribers.get(sessionId) ?? new Set();
    set.add(notify);
    this.#subscribers.set(sessionId, set);
    return () => {
      set.delete(notify);
      if (set.size === 0) this.#subscribers.delete(sessionId);
    };
  }
}
