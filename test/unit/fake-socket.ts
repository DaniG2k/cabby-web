// A scripted WebSocket for unit tests: the test plays the server side.

type Handler = ((ev: any) => void) | null;

export class FakeSocket {
  static instances: FakeSocket[] = [];

  static reset(): void {
    FakeSocket.instances = [];
  }

  static get last(): FakeSocket {
    const socket = FakeSocket.instances.at(-1);
    if (!socket) throw new Error("no socket was created");
    return socket;
  }

  readonly url: string;
  readonly protocols: string[];
  readyState = 0;
  protocol = "";
  sent: string[] = [];
  closedByClient = false;

  onopen: Handler = null;
  onmessage: Handler = null;
  onclose: Handler = null;
  onerror: Handler = null;

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols === undefined ? [] : Array.isArray(protocols) ? protocols : [protocols];
    FakeSocket.instances.push(this);
  }

  send(data: string): void {
    if (this.readyState !== 1) throw new Error("send on a socket that is not open");
    this.sent.push(data);
  }

  close(): void {
    this.closedByClient = true;
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code: 1000, reason: "", wasClean: true });
  }

  // --- the server side ---

  open(protocol = "actioncable-v1-ext-json"): void {
    this.readyState = 1;
    this.protocol = protocol;
    this.onopen?.({});
  }

  receive(message: object | string): void {
    this.onmessage?.({ data: typeof message === "string" ? message : JSON.stringify(message) });
  }

  welcome(sid = "sid-1", extra: object = {}): void {
    if (this.readyState === 0) this.open();
    this.receive({ type: "welcome", sid, ...extra });
  }

  drop(code = 1006): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason: "", wasClean: false });
  }

  refuse(): void {
    this.onerror?.({});
    this.drop(1006);
  }

  takeSent(): string[] {
    const sent = this.sent;
    this.sent = [];
    return sent;
  }
}
