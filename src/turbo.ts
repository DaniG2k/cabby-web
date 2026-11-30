import type { Client } from "./client.ts";
import type { Subscription } from "./subscription.ts";

export interface TurboStreamsOptions {
  /**
   * How long a subscription whose elements have all gone stays open, in ms, so that an element
   * for it on the next page (a Turbo Drive visit) keeps it (default 300); 0 or false closes it
   * at once.
   */
  closeDelay?: number | false;
  /**
   * The header that carries client.sessionId on Turbo's requests to the page's own origin
   * (default "X-Socket-ID"); false sends none.
   */
  sessionHeader?: string | false;
}

/** What Turbo (window.Turbo) offers for stream sources. */
interface StreamSources {
  connectStreamSource(source: EventTarget): void;
  disconnectStreamSource(source: EventTarget): void;
}

/** The request's URL is a URL since Turbo 7.1, its href in Turbo 7.0. */
type BeforeFetchRequest = CustomEvent<{ fetchOptions: { headers: Record<string, string> }; url?: URL | string }>;

const TAG = "turbo-cable-stream-source";

/**
 * Defines <turbo-cable-stream-source>, the element turbo_stream_from renders, on this client:
 * its subscriptions share the client's connection and recover missed messages after a reconnect.
 * Also sends client.sessionId with Turbo's requests to the page's own origin. Call it before
 * @hotwired/turbo-rails is imported, which then keeps this element and opens no connection of
 * its own.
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
    sub.on("history", (detail) => {
      for (const el of elements) el.dispatchEvent(new CustomEvent("cabby:history", { bubbles: true, detail }));
    });
    return elements;
  };

  /** Ends the wait of a subscription that was going to be closed. */
  const keep = (sub: Subscription) => {
    clearTimeout(closing.get(sub));
    closing.delete(sub);
  };

  const join = (el: HTMLElement, sub: Subscription) => {
    keep(sub);
    (sources.get(sub) ?? watch(sub)).add(el);
    mark(sub);
  };

  const close = (sub: Subscription) => {
    keep(sub);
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

  // The copy Turbo keeps shows the page as it is now, not as it was rendered: a page restored
  // from it asks from the time up to which its subscriptions have every message.
  document.addEventListener("turbo:before-cache", () => {
    for (const [{ syncedAt }, elements] of sources) {
      if (syncedAt === undefined) continue;
      for (const el of elements) if (el.hasAttribute("since")) el.setAttribute("since", String(syncedAt));
    }
  });

  class TurboCableStreamSource extends HTMLElement {
    static readonly observedAttributes = ["channel", "signed-stream-name"];
    static readonly client = client;
    #sub: Subscription | undefined;
    /** False once the element has subscribed: since tells the state of the page it came in. */
    #fresh = true;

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

    /**
     * Joins the subscription the attributes name, leaving the previous one if it was another. An
     * element with since that comes to a subscription no element uses (kept for closeDelay) starts
     * a new one from since: the messages after it went to the page this one replaced.
     */
    #subscribe(): void {
      const since = this.#fresh ? sinceOf(this) : undefined;
      this.#fresh = false;
      const open = () =>
        client.channel(
          this.getAttribute("channel") ?? "",
          { signed_stream_name: this.getAttribute("signed-stream-name"), ...snakeize(this.dataset) },
          { since },
        );
      let sub = open();
      if (sub === this.#sub) return;
      this.disconnectedCallback();
      if (since !== undefined && closing.has(sub)) {
        close(sub);
        sub = open();
      }
      this.#sub = sub;
      join(this, sub);
    }
  }

  customElements.define(TAG, TurboCableStreamSource);

  if (sessionHeader) {
    document.addEventListener("turbo:before-fetch-request", (event) => {
      const { fetchOptions, url } = (event as BeforeFetchRequest).detail;
      const id = client.sessionId;
      if (id && sameOrigin(url)) fetchOptions.headers[sessionHeader] = id;
    });
  }
}

/** The since attribute: unix seconds, or undefined when missing or not a number. */
function sinceOf(el: HTMLElement): number | undefined {
  const since = parseInt(el.getAttribute("since") ?? "", 10);
  return since >= 0 ? since : undefined;
}

/** Whether a request goes to the page's own origin; false when its URL is missing or unreadable. */
function sameOrigin(url: URL | string | undefined): boolean {
  if (!url) return false;
  try {
    return new URL(url, location.href).origin === location.origin;
  } catch {
    return false;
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
