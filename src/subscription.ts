import { Emitter } from "./emitter.ts";

export type SubscriptionState = "pending" | "subscribed" | "rejected" | "closed";

/** Where a message sits in its stream; empty when the server keeps no history for it. */
export interface MessageMeta {
  stream?: string;
  epoch?: string;
  offset?: number;
}

export interface SubscribeEvent {
  /** True when the server kept the subscription across a reconnect. */
  restored: boolean;
}

export interface HistoryEvent {
  /** False when the server could not send the missed messages (no history, or it expired). */
  ok: boolean;
}

export interface PresenceEvent {
  type: "join" | "leave";
  id: string;
  info: unknown;
}

export interface PresenceInfo {
  total: number;
  records: { id: string; info: unknown }[];
}

export type SubscriptionEvents = {
  message: [data: unknown, meta: MessageMeta];
  subscribe: [SubscribeEvent];
  reject: [];
  presence: [PresenceEvent];
  history: [HistoryEvent];
};

/** @internal What a subscription needs from its client. */
export interface Link {
  send(frame: object): boolean;
  forget(subscription: Subscription): void;
  /** The server's clock in unix seconds, as estimated from its pings. */
  serverNow(): number;
}

type Position = { epoch: string; offset: number };
type Held = { data: unknown; meta: MessageMeta };
type Waiter = { resolve: () => void; reject: (error: Error) => void };
type InfoRequest = { resolve: (info: PresenceInfo) => void; reject: (error: Error) => void; timer: unknown };
type Frame = Record<string, any>;

export class Presence {
  private readonly sub: Subscription;

  /** @internal */
  constructor(sub: Subscription) {
    this.sub = sub;
  }

  /** Joins the stream's presence as `id`; joined again after each reconnect until leave(). */
  join(id: string, info?: unknown): void {
    this.sub.join(id, info);
  }

  leave(): void {
    this.sub.leave();
  }

  /** The current presence of the stream. */
  info(options: { timeout?: number } = {}): Promise<PresenceInfo> {
    return this.sub.presenceInfo(options.timeout ?? 5000);
  }
}

export class Subscription extends Emitter<SubscriptionEvents> {
  readonly identifier: string;
  readonly presence: Presence;

  private readonly link: Link;
  private current: SubscriptionState = "pending";
  private positions = new Map<string, Position>();
  /** The server time (unix seconds) up to which this subscription has every message. */
  private syncedAt: number | undefined;
  /** Messages held while a history request is answered; undefined when none is. */
  private held: Held[] | undefined;
  private joined: { id: string; info: unknown } | undefined;
  private joinSent = false;
  private waiters: Waiter[] = [];
  private infoRequests: InfoRequest[] = [];

  /** @internal */
  constructor(identifier: string, link: Link) {
    super();
    this.identifier = identifier;
    this.link = link;
    this.presence = new Presence(this);
  }

  get state(): SubscriptionState {
    return this.current;
  }

  /** Resolves once the server confirms the subscription; rejects if it refuses it. */
  ready(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.current === "subscribed") resolve();
      else if (this.current === "pending") this.waiters.push({ resolve, reject });
      else reject(this.endError());
    });
  }

  /** Calls an action of the channel. False when not subscribed (nothing is sent). */
  perform(action: string, data: Record<string, unknown> = {}): boolean {
    return this.sendWhenSubscribed({
      command: "message",
      identifier: this.identifier,
      data: JSON.stringify({ ...data, action }),
    });
  }

  /** Sends data to the other clients of the stream, through the server. */
  whisper(data: unknown): boolean {
    return this.sendWhenSubscribed({ command: "whisper", identifier: this.identifier, data });
  }

  unsubscribe(): void {
    if (this.current === "closed") return;
    const wasRejected = this.current === "rejected";
    this.current = "closed";
    this.link.forget(this);
    if (!wasRejected) this.link.send({ command: "unsubscribe", identifier: this.identifier });
    this.held = undefined;
    this.settle(this.endError());
    this.failInfo("unsubscribed");
  }

  // --- used by Presence ---

  /** @internal */
  join(id: string, info: unknown): void {
    this.joined = { id, info };
    this.sendWhenSubscribed(this.joinFrame());
  }

  /** @internal */
  leave(): void {
    this.joined = undefined;
    this.sendWhenSubscribed({ command: "leave", identifier: this.identifier });
  }

  /** @internal */
  presenceInfo(timeout: number): Promise<PresenceInfo> {
    return new Promise((resolve, reject) => {
      if (!this.sendWhenSubscribed({ command: "presence", identifier: this.identifier })) {
        reject(new Error("presence info: not subscribed"));
        return;
      }
      const request: InfoRequest = { resolve, reject, timer: undefined };
      request.timer = setTimeout(() => {
        this.infoRequests = this.infoRequests.filter((r) => r !== request);
        reject(new Error("presence info: timed out"));
      }, timeout);
      this.infoRequests.push(request);
    });
  }

  // --- used by the client ---

  /** @internal Sends the subscription on a new connection, or picks up a restored one. */
  resume(restored: boolean): void {
    if (!restored) {
      this.link.send(this.subscribeFrame());
      return;
    }
    const missed = this.syncedAt !== undefined;
    if (missed) this.held = [];
    this.confirmed(true);
    if (missed) this.link.send({ command: "history", identifier: this.identifier, history: this.historyRequest() });
    if (this.joined) this.link.send(this.joinFrame());
  }

  /** @internal */
  disconnected(): void {
    if (this.current === "subscribed") this.current = "pending";
    this.joinSent = false;
    this.release();
    this.failInfo("disconnected");
  }

  /** @internal A ping from the server: everything up to its time has arrived. */
  synced(serverSeconds: number): void {
    if (this.current === "subscribed" && !this.held) this.syncedAt = serverSeconds;
  }

  /** @internal */
  handle(frame: Frame): void {
    if (this.current === "closed" || this.current === "rejected") return;
    switch (frame.type) {
      case "confirm_subscription":
        this.confirmed(false);
        if (this.joined && !this.joinSent) this.link.send(this.joinFrame());
        this.joinSent = false;
        return;
      case "reject_subscription":
        this.current = "rejected";
        this.held = undefined;
        this.link.forget(this);
        this.settle(this.endError());
        this.emit("reject");
        return;
      case "confirm_history":
      case "reject_history":
        if (!this.held) return;
        this.release();
        this.syncedAt = this.link.serverNow();
        this.emit("history", { ok: frame.type === "confirm_history" });
        return;
      case "presence":
        this.presenceFrame(frame.message ?? {});
        return;
      case undefined:
        if ("message" in frame) this.receive(frame.message, metaOf(frame));
    }
  }

  // --- internals ---

  private confirmed(restored: boolean): void {
    this.current = "subscribed";
    if (!this.held) this.syncedAt = this.link.serverNow();
    this.settle();
    this.emit("subscribe", { restored });
  }

  private receive(data: unknown, meta: MessageMeta): void {
    if (this.held) this.held.push({ data, meta });
    else this.deliver(data, meta);
  }

  private deliver(data: unknown, meta: MessageMeta): void {
    const { stream, epoch = "", offset = 0 } = meta;
    if (stream !== undefined) {
      const seen = this.positions.get(stream);
      if (seen && seen.epoch === epoch && offset <= seen.offset) return;
      this.positions.set(stream, { epoch, offset });
    }
    this.emit("message", data, meta);
  }

  /** Delivers the held messages, each stream's in offset order, in the places they arrived in. */
  private release(): void {
    const held = this.held;
    this.held = undefined;
    if (!held) return;
    const slots = new Map<string, number[]>();
    held.forEach(({ meta }, i) => {
      if (meta.stream !== undefined) slots.set(meta.stream, [...(slots.get(meta.stream) ?? []), i]);
    });
    for (const indexes of slots.values()) {
      const sorted = indexes.map((i) => held[i]!).sort((a, b) => (a.meta.offset ?? 0) - (b.meta.offset ?? 0));
      indexes.forEach((slot, k) => (held[slot] = sorted[k]!));
    }
    for (const { data, meta } of held) this.deliver(data, meta);
  }

  private presenceFrame(message: Frame): void {
    if (message.type === "join" || message.type === "leave") {
      this.emit("presence", { type: message.type, id: String(message.id ?? ""), info: message.info });
      return;
    }
    const request = this.infoRequests.shift();
    if (!request) return;
    clearTimeout(request.timer as number);
    if (message.type === "info") {
      const records = Array.isArray(message.records) ? message.records : [];
      request.resolve({
        total: Number(message.total ?? 0),
        records: records.map((r: Frame) => ({ id: String(r.id ?? ""), info: r.info })),
      });
    } else {
      request.reject(new Error("presence error"));
    }
  }

  private subscribeFrame(): Frame {
    const frame: Frame = { command: "subscribe", identifier: this.identifier };
    if (this.syncedAt !== undefined) {
      frame.history = this.historyRequest();
      this.held = [];
    }
    if (this.joined) {
      frame.presence = { id: this.joined.id, info: this.joined.info };
      this.joinSent = true;
    }
    return frame;
  }

  private historyRequest(): Frame {
    const request: Frame = { since: this.syncedAt };
    if (this.positions.size) request.streams = Object.fromEntries(this.positions);
    return request;
  }

  private joinFrame(): Frame {
    const { id, info } = this.joined!;
    return { command: "join", identifier: this.identifier, presence: { id, info } };
  }

  private sendWhenSubscribed(frame: Frame): boolean {
    return this.current === "subscribed" && this.link.send(frame);
  }

  private endError(): Error {
    return new Error(this.current === "rejected" ? "subscription rejected" : "unsubscribed");
  }

  private settle(error?: Error): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) {
      if (error) w.reject(error);
      else w.resolve();
    }
  }

  private failInfo(reason: string): void {
    const requests = this.infoRequests;
    this.infoRequests = [];
    for (const r of requests) {
      clearTimeout(r.timer as number);
      r.reject(new Error(`presence info: ${reason}`));
    }
  }
}

function metaOf(frame: Frame): MessageMeta {
  if (typeof frame.stream_id !== "string" || !frame.stream_id) return {};
  return { stream: frame.stream_id, epoch: String(frame.epoch ?? ""), offset: Number(frame.offset ?? 0) };
}
