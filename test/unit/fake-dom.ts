// The parts of a page that <turbo-cable-stream-source> uses, for tests in Node: elements with
// attributes and the custom element callbacks, a custom element registry, the document, and a
// Turbo that collects what its stream sources dispatch.

const g = globalThis as any;

export class FakeElement extends EventTarget {
  readonly #attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  isConnected = false;

  getAttribute(name: string): string | null {
    return this.#attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.#attributes.has(name);
  }

  setAttribute(name: string, value: string): void {
    const old = this.getAttribute(name);
    this.#attributes.set(name, String(value));
    this.#changed(name, old, String(value));
  }

  removeAttribute(name: string): void {
    const old = this.getAttribute(name);
    if (this.#attributes.delete(name)) this.#changed(name, old, null);
  }

  toggleAttribute(name: string, force: boolean): boolean {
    if (force) this.setAttribute(name, "");
    else this.removeAttribute(name);
    return force;
  }

  // As in browsers: called for observed attributes, whether or not the element is in the page.
  #changed(name: string, old: string | null, value: string | null): void {
    const observed: string[] = (this.constructor as { observedAttributes?: string[] }).observedAttributes ?? [];
    if (observed.includes(name)) (this as any).attributeChangedCallback?.(name, old, value);
  }
}

/** Turbo's stream observer, reduced to what it does with stream sources. */
export class FakeTurbo {
  readonly sources = new Set<EventTarget>();
  readonly received: { source: EventTarget; data: unknown }[] = [];

  readonly #listener = (event: Event) =>
    this.received.push({ source: event.target!, data: (event as MessageEvent).data });

  connectStreamSource(source: EventTarget): void {
    if (this.sources.has(source)) return;
    this.sources.add(source);
    source.addEventListener("message", this.#listener);
  }

  disconnectStreamSource(source: EventTarget): void {
    if (this.sources.delete(source)) source.removeEventListener("message", this.#listener);
  }

  /** What the given element dispatched. */
  from(source: EventTarget): unknown[] {
    return this.received.filter((r) => r.source === source).map((r) => r.data);
  }
}

export type Page = ReturnType<typeof installPage>;

/** Where the page was loaded from (location). */
export const PAGE_URL = "https://app.test/rooms/1";

/** Puts a fresh page in the globals: no element defined yet, and no Turbo until `loadTurbo()`. */
export function installPage() {
  const registry = new Map<string, typeof FakeElement>();
  const documentElement = new FakeElement();
  const document = Object.assign(new EventTarget(), { documentElement });
  g.HTMLElement = FakeElement;
  g.document = document;
  g.location = new URL(PAGE_URL);
  g.customElements = {
    define(name: string, element: typeof FakeElement) {
      if (registry.has(name)) throw new Error(`the name "${name}" has already been used with this registry`);
      registry.set(name, element);
    },
    get: (name: string) => registry.get(name),
  };
  delete g.Turbo;

  const page = {
    document,
    loadTurbo(): FakeTurbo {
      return (g.Turbo = new FakeTurbo());
    },
    /** A <turbo-cable-stream-source>, not yet in the page. */
    source(
      signedName: string,
      { channel = "Turbo::StreamsChannel", data = {} as Record<string, string>, since = undefined as string | number | undefined } = {},
    ) {
      const Element = registry.get("turbo-cable-stream-source");
      if (!Element) throw new Error("<turbo-cable-stream-source> is not defined");
      const el = new Element();
      el.dataset = { ...data };
      el.setAttribute("channel", channel);
      el.setAttribute("signed-stream-name", signedName);
      if (since !== undefined) el.setAttribute("since", String(since));
      return el;
    },
    /** Dispatches turbo:before-cache, as Turbo does before it keeps a copy of the page. */
    beforeCache(): void {
      document.dispatchEvent(new Event("turbo:before-cache"));
    },
    add<E extends FakeElement>(el: E): E {
      el.isConnected = true;
      (el as any).connectedCallback?.();
      return el;
    },
    remove(el: FakeElement): void {
      el.isConnected = false;
      (el as any).disconnectedCallback?.();
    },
    /** Shows or ends a Turbo preview, as Turbo marks it on <html>. */
    preview(on: boolean): void {
      documentElement.toggleAttribute("data-turbo-preview", on);
    },
    /**
     * Dispatches turbo:before-fetch-request as Turbo does, and returns the request's headers.
     * `request.url` is the request's URL (a URL since Turbo 7.1, a string in 7.0); by default one
     * of this page's origin, and `{}` leaves it out.
     */
    turboRequest(
      headers: Record<string, string> = {},
      request: { url?: URL | string } = { url: new URL("/messages", PAGE_URL) },
    ): Record<string, string> {
      const detail = { fetchOptions: { headers }, ...request };
      document.dispatchEvent(new CustomEvent("turbo:before-fetch-request", { detail }));
      return headers;
    },
  };
  return page;
}
