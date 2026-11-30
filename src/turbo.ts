import type { Client } from "./client.ts";
import type { Subscription } from "./subscription.ts";

export interface TurboStreamsOptions {
  /**
   * How long a subscription whose elements have all gone stays open, in ms, so that an element
   * for it on the next page (a Turbo Drive visit) keeps it (default 300); 0 or false closes it
   * at once.
   */
  closeDelay?: number | false;
  /** The header that carries client.sessionId on Turbo's requests (default "X-Socket-ID"); false sends none. */
  sessionHeader?: string | false;
}

/** What Turbo (window.Turbo) offers for stream sources. */
interface StreamSources {
  connectStreamSource(source: EventTarget): void;
  disconnectStreamSource(source: EventTarget): void;
}

type BeforeFetchRequest = CustomEvent<{ fetchOptions: { headers: Record<string, string> } }>;

const TAG = "turbo-cable-stream-source";

/**
 * Defines <turbo-cable-stream-source>, the element turbo_stream_from renders, on this client:
 * its subscriptions share the client's connection and recover missed messages after a reconnect.
 * Also sends client.sessionId with Turbo's requests. Call it before @hotwired/turbo-rails is
 * imported, which then keeps this element and opens no connection of its own.
 */
export function startTurboStreams(client: Client, options: TurboStreamsOptions = {}): void {
  const { closeDelay = 300, sessionHeader = "X-Socket-ID" } = options;
  const defined = customElements.get(TAG) as { client?: Client } | undefined;
  if (defined?.client === client) return;
  if (defined?.client) throw new Error("startTurboStreams: Turbo Streams already run on another client");
  if (defined) {
    throw new Error(
      `startTurboStreams: <${TAG}> is already defined, most likely by @hotwired/turbo-rails; ` +
        "call startTurboStreams() in a module imported before @hotwired/turbo-rails",
    );
  }

  /** The elements on each subscription. */
  const sources = new Map<Subscription, Set<HTMLElement>>();
  /** The subscriptions without elements, waiting to be closed. */
  const closing = new Map<Subscription, ReturnType<typeof setTimeout>>();

  const mark = (sub: Subscription) => {
    for (const el of sources.get(sub) ?? []) el.toggleAttribute("connected", sub.state === "subscribed");
  };

  /** Starts handing a subscription's messages and state to its elements. */
  const watch = (sub: Subscription) => {
    const elements = new Set<HTMLElement>();
    sources.set(sub, elements);
    // The live set: an element removed while a message is handed out does not get it.
    sub.on("message", (data) => {
      for (const el of elements) receive(el, data);
    });
    sub.on("subscribe", () => mark(sub));
    sub.on("reject", () => mark(sub));
    return elements;
  };

  const join = (el: HTMLElement, sub: Subscription) => {
    clearTimeout(closing.get(sub));
    closing.delete(sub);
    (sources.get(sub) ?? watch(sub)).add(el);
    mark(sub);
  };

  const close = (sub: Subscription) => {
    closing.delete(sub);
    sources.delete(sub);
    sub.unsubscribe();
  };

  // A preview stands for the page Turbo is fetching: its subscriptions wait for that page.
  const closeLater = (sub: Subscription, delay: number) => {
    closing.set(sub, setTimeout(() => (previewing() ? closeLater(sub, delay) : close(sub)), delay));
  };

  const leave = (el: HTMLElement, sub: Subscription) => {
    const elements = sources.get(sub)!;
    elements.delete(el);
    el.removeAttribute("connected");
    turbo()?.disconnectStreamSource(el);
    if (elements.size) return;
    if (closeDelay) closeLater(sub, closeDelay);
    else close(sub);
  };

  client.on("disconnect", () => {
    for (const sub of sources.keys()) mark(sub);
  });

  class TurboCableStreamSource extends HTMLElement {
    static readonly observedAttributes = ["channel", "signed-stream-name"];
    static readonly client = client;
    #sub: Subscription | undefined;

    connectedCallback(): void {
      // Elements of a preview wait: the page that replaces it subscribes.
      if (!previewing()) this.#subscribe();
    }

    disconnectedCallback(): void {
      if (this.#sub) leave(this, this.#sub);
      this.#sub = undefined;
    }

    attributeChangedCallback(): void {
      if (this.#sub) this.#subscribe();
    }

    /** Joins the subscription the attributes name, leaving the previous one if it was another. */
    #subscribe(): void {
      const sub = client.channel(this.getAttribute("channel") ?? "", {
        signed_stream_name: this.getAttribute("signed-stream-name"),
        ...snakeize(this.dataset),
      });
      if (sub === this.#sub) return;
      this.disconnectedCallback();
      this.#sub = sub;
      join(this, sub);
    }
  }

  customElements.define(TAG, TurboCableStreamSource);

  if (sessionHeader) {
    document.addEventListener("turbo:before-fetch-request", (event) => {
      const id = client.sessionId;
      if (id) (event as BeforeFetchRequest).detail.fetchOptions.headers[sessionHeader] = id;
    });
  }
}

function previewing(): boolean {
  return document.documentElement.hasAttribute("data-turbo-preview");
}

/** Turbo's stream sources, looked up when needed: Turbo is usually evaluated after startTurboStreams(). */
function turbo(): StreamSources | undefined {
  return (globalThis as { Turbo?: StreamSources }).Turbo;
}

/** Hands a message to Turbo through its element, as a MessageEvent. */
function receive(el: HTMLElement, data: unknown): void {
  const streams = turbo();
  if (!streams) throw new Error("startTurboStreams: Turbo is not loaded (window.Turbo): import @hotwired/turbo-rails");
  streams.connectStreamSource(el);
  el.dispatchEvent(new MessageEvent("message", { data }));
}

/** data-* attributes as subscription params: dataset's camelCase keys in snake_case. */
function snakeize(dataset: DOMStringMap): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(dataset).map(([key, value]) => [
      key[0]!.toLowerCase() + key.slice(1).replace(/[A-Z]+/g, (m) => `_${m.toLowerCase()}`),
      value,
    ]),
  );
}
