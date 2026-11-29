type Listener<A extends unknown[]> = (...args: A) => void;

/** A minimal typed event emitter. A listener that throws does not stop the others. */
export class Emitter<E extends { [K in keyof E]: unknown[] }> {
  private listeners: { [K in keyof E]?: Listener<E[K]>[] } = {};

  /** Adds a listener; the returned function removes it. */
  on<K extends keyof E>(event: K, listener: Listener<E[K]>): () => void {
    (this.listeners[event] ??= []).push(listener);
    return () => {
      this.listeners[event] = this.listeners[event]?.filter((l) => l !== listener);
    };
  }

  protected emit<K extends keyof E>(event: K, ...args: E[K]): void {
    for (const listener of this.listeners[event] ?? []) {
      try {
        listener(...args);
      } catch (error) {
        // Reported outside the client so its own state stays consistent.
        setTimeout(() => {
          throw error;
        }, 0);
      }
    }
  }
}
