import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { createClient, tokenFromPage, type ClientOptions, type DisconnectEvent } from "../../src/index.ts";
import { FakeSocket } from "./fake-socket.ts";

const URL = "ws://cable.test/cable";

beforeEach(() => FakeSocket.reset());

function client(options: ClientOptions = {}) {
  return createClient(URL, { WebSocket: FakeSocket, reconnect: { minDelay: 100, maxDelay: 1000 }, ...options });
}

function disconnects(c: ReturnType<typeof client>): DisconnectEvent[] {
  const events: DisconnectEvent[] = [];
  c.on("disconnect", (e) => events.push(e));
  return events;
}

const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));

const expire = (socket: FakeSocket) => {
  socket.receive({ type: "disconnect", reason: "token_expired", reconnect: false });
  socket.drop(1000);
};

const tokenOf = (socket: FakeSocket) => socket.protocols.find((p) => p.startsWith("cabby-token."))?.slice(12);

test("refreshToken gives the token after token_expired, and the client keeps it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(Math, "random", () => 0.5);
  let calls = 0;
  const c = client({ token: "old", refreshToken: async () => `new${++calls}` });
  const events = disconnects(c);
  FakeSocket.last.welcome();
  assert.equal(calls, 0, "not asked for the first connection");

  expire(FakeSocket.last);
  assert.deepEqual(events, [{ reason: "token_expired", willReconnect: true }]);
  t.mock.timers.tick(75);
  await flush();
  assert.equal(calls, 1);
  assert.equal(FakeSocket.instances.length, 2);
  assert.equal(tokenOf(FakeSocket.last), "new1");

  FakeSocket.last.welcome();
  FakeSocket.last.drop();
  t.mock.timers.tick(75);
  await flush();
  assert.equal(calls, 1, "a dropped connection is not an expired token");
  assert.equal(tokenOf(FakeSocket.last), "new1");
});

test("refreshToken wins over a token function after token_expired", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(Math, "random", () => 0.5);
  client({ token: () => "from-the-function", refreshToken: () => "refreshed" });
  FakeSocket.last.welcome();
  expire(FakeSocket.last);
  t.mock.timers.tick(75);
  await flush();
  assert.equal(tokenOf(FakeSocket.last), "refreshed");
});

test("a failing refreshToken is asked again after the backoff", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(Math, "random", () => 0.5);
  let calls = 0;
  const c = client({
    token: "old",
    refreshToken: async () => {
      if (++calls === 1) throw new Error("offline");
      return "fresh";
    },
  });
  FakeSocket.last.welcome();
  expire(FakeSocket.last);
  t.mock.timers.tick(75);
  await flush();
  await flush();
  assert.equal(FakeSocket.instances.length, 1);
  assert.equal(c.state, "connecting");
  t.mock.timers.tick(150);
  await flush();
  assert.equal(calls, 2);
  assert.equal(tokenOf(FakeSocket.last), "fresh");
});

test("a refreshToken with no token connects without one", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(Math, "random", () => 0.5);
  client({ token: "old", refreshToken: async () => undefined });
  FakeSocket.last.welcome();
  expire(FakeSocket.last);
  t.mock.timers.tick(75);
  await flush();
  assert.deepEqual(FakeSocket.last.protocols, ["actioncable-v1-ext-json"]);
});

// A stand-in for the browser's DOMParser: enough to find <meta name content> in a page.
class FakeDOMParser {
  parseFromString(html: string) {
    return {
      querySelector(selector: string) {
        const name = /name="([^"]+)"/.exec(selector)?.[1];
        const tag = html.match(/<meta [^>]*>/g)?.find((m) => m.includes(`name="${name}"`));
        const content = tag && /content="([^"]*)"/.exec(tag)?.[1];
        return content === undefined ? null : { content: content.replaceAll("&amp;", "&") };
      },
    };
  }
}

function page(t: { after(fn: () => void): void }, html: string, status = 200) {
  const g = globalThis as Record<string, unknown>;
  const saved = { fetch: g.fetch, DOMParser: g.DOMParser, location: g.location };
  const requests: { url: string; init: RequestInit | undefined }[] = [];
  g.fetch = async (url: string, init?: RequestInit) => {
    requests.push({ url, init });
    return new Response(html, { status });
  };
  g.DOMParser = FakeDOMParser;
  g.location = { href: "https://app.test/rooms/1" };
  t.after(() => Object.assign(g, saved));
  return requests;
}

test("tokenFromPage loads the current page again and reads its cabby-token meta tag", async (t) => {
  const requests = page(t, '<head><meta name="cabby-token" content="t.from.meta"></head>');
  assert.equal(await tokenFromPage()(), "t.from.meta");
  assert.equal(requests[0]?.url, "https://app.test/rooms/1");
  assert.equal(requests[0]?.init?.credentials, "same-origin");
  assert.equal(requests[0]?.init?.cache, "no-store", "a cached page would hold the old token");
});

test("tokenFromPage reads the token from the action-cable-url meta tag's query", async (t) => {
  page(t, '<meta name="action-cable-url" content="/cable?tenant=acme&amp;jid=t.in.url">');
  assert.equal(await tokenFromPage()(), "t.in.url");
  page(t, '<meta name="action-cable-url" content="wss://cable.test/cable?token=t.renamed">');
  assert.equal(await tokenFromPage({ param: "token" })(), "t.renamed");
});

test("tokenFromPage loads the page it is given, and fails on an error status", async (t) => {
  const requests = page(t, "gone", 500);
  await assert.rejects(tokenFromPage({ url: "/token-page" })(), /500/);
  assert.equal(requests[0]?.url, "/token-page");
});

test("tokenFromPage gives no token for a page without one", async (t) => {
  page(t, "<head></head>");
  assert.equal(await tokenFromPage()(), undefined);
});
