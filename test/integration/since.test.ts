import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";

import { createClient, type Client, type HistoryEvent, type Subscription } from "../../src/index.ts";
import { startTurboStreams } from "../../src/turbo.ts";
import { installPage } from "../unit/fake-dom.ts";
import { SKIP, gate, nextSecond, signStream, sleep, startServer, waitFor, type Server } from "./server.ts";

const SECRET = "since-secret";
const quick = { minDelay: 50, maxDelay: 200 };

function collect(sub: Subscription) {
  const got: unknown[] = [];
  const history: HistoryEvent[] = [];
  sub.on("message", (data) => got.push(data));
  sub.on("history", (e) => history.push(e));
  return { got, history };
}

describe("a first subscribe with since (memory broker)", { skip: SKIP }, () => {
  let server: Server;
  const clients: Client[] = [];
  const open = (options = {}) => {
    const c = createClient(server.url, options);
    clients.push(c);
    return c;
  };

  before(async () => {
    server = await startServer([
      "--public",
      "--broker=memory",
      "--broadcast_adapter=http",
      `--streams_secret=${SECRET}`,
      "--turbo_streams",
    ]);
  });
  after(async () => {
    for (const c of clients) c.close();
    await server?.stop();
  });

  const kinds: [string, (c: Client, stream: string, since: number) => Subscription][] = [
    ["a public stream", (c, stream, since) => c.stream(stream, { since })],
    ["a signed stream", (c, stream, since) => c.signedStream(signStream(stream, SECRET), { since })],
    ["a Turbo stream", (c, stream, since) => c.turboStream(signStream(stream, SECRET), { since })],
  ];
  for (const [kind, subscribe] of kinds) {
    test(`${kind}: the messages since then arrive once, in order, then the live ones`, async () => {
      const stream = `since-${kind.replaceAll(" ", "-")}`;
      await server.broadcast(stream, "before");
      const since = await nextSecond();
      await server.broadcast(stream, "after 1");
      await server.broadcast(stream, "after 2");
      const sub = subscribe(open(), stream, since);
      const { got, history } = collect(sub);
      await waitFor(() => history.length === 1, "the history answer");
      await server.broadcast(stream, "live");
      await waitFor(() => got.length === 3, "the live message");
      assert.deepEqual(got, ["after 1", "after 2", "live"]);
      assert.deepEqual(history, [{ ok: true, initial: true }]);
    });
  }

  test("a Turbo stream source element with since", async () => {
    const page = installPage();
    const client = open();
    startTurboStreams(client);
    const turbo = page.loadTurbo();
    await server.broadcast("since-element", "before");
    const since = await nextSecond();
    await server.broadcast("since-element", "missed");
    const el = page.add(page.source(signStream("since-element", SECRET), { since }));
    const events: unknown[] = [];
    el.addEventListener("cabby:history", (e) => events.push((e as CustomEvent).detail));
    await waitFor(() => events.length === 1, "the cabby:history event");
    assert.deepEqual(events, [{ ok: true, initial: true }]);
    assert.deepEqual(turbo.from(el), ["missed"]);
    assert.equal(el.hasAttribute("connected"), true);
  });

  test("a stream with nothing stored is confirmed, not reported as a failure", async () => {
    const { got, history } = collect(open().stream("since-never-used", { since: Math.floor(Date.now() / 1000) - 60 }));
    await waitFor(() => history.length === 1, "the history answer");
    assert.deepEqual(history, [{ ok: true, initial: true }]);
    assert.deepEqual(got, []);
  });

  test("a message published in the same second as since, before it, is sent too", async () => {
    await nextSecond();
    await server.broadcast("since-same-second", "just before");
    const since = Math.floor(Date.now() / 1000);
    const { got, history } = collect(open().stream("since-same-second", { since }));
    await waitFor(() => history.length === 1, "the history answer");
    assert.deepEqual(got, ["just before"]);
  });
});

describe("a first subscribe with since older than the history kept (--history_limit=3, --history_ttl=2)", { skip: SKIP }, () => {
  let server: Server;
  const clients: Client[] = [];
  const subscribe = (stream: string, since: number) => {
    const c = createClient(server.url);
    clients.push(c);
    return collect(c.stream(stream, { since }));
  };

  before(async () => {
    server = await startServer([
      "--public",
      "--broker=memory",
      "--broadcast_adapter=http",
      "--history_limit=3",
      "--history_ttl=2",
    ]);
  });
  after(async () => {
    for (const c of clients) c.close();
    await server?.stop();
  });

  test("past the limit: the server sends what it keeps and confirms; the event cannot tell", async () => {
    const since = Math.floor(Date.now() / 1000) - 1;
    for (let i = 1; i <= 5; i++) await server.broadcast("since-trimmed", `m${i}`);
    const { got, history } = subscribe("since-trimmed", since);
    await waitFor(() => history.length === 1, "the history answer");
    assert.deepEqual(got, ["m3", "m4", "m5"]);
    assert.deepEqual(history, [{ ok: true, initial: true }]);
  });

  test("past the TTL: the expired messages are left out, and a stream with all expired is confirmed", async () => {
    const since = Math.floor(Date.now() / 1000);
    await server.broadcast("since-ttl", "expired");
    await server.broadcast("since-all-expired", "expired");
    await sleep(3000);
    await server.broadcast("since-ttl", "kept");
    const partly = subscribe("since-ttl", since);
    const all = subscribe("since-all-expired", since);
    await waitFor(() => partly.history.length === 1 && all.history.length === 1, "the history answers");
    assert.deepEqual(partly.got, ["kept"]);
    assert.deepEqual(all.got, []);
    assert.deepEqual([...partly.history, ...all.history], [{ ok: true, initial: true }, { ok: true, initial: true }]);
  });
});

describe("a first subscribe with since without a broker", { skip: SKIP }, () => {
  let server: Server;
  let client: Client | undefined;

  before(async () => {
    server = await startServer(["--public", "--broadcast_adapter=http"]);
  });
  after(async () => {
    client?.close();
    await server?.stop();
  });

  test("the first request fails as initial; one after a reconnect fails without it", async () => {
    const net = gate();
    client = createClient(server.url, { WebSocket: net.WebSocket, reconnect: quick });
    const room = client.stream("since-no-broker", { since: Math.floor(Date.now() / 1000) });
    const { got, history } = collect(room);
    await waitFor(() => history.length === 1, "the first answer");
    assert.deepEqual(history, [{ ok: false, initial: true }]);
    assert.equal(room.state, "subscribed");
    await server.broadcast("since-no-broker", "live");
    await waitFor(() => got.length === 1, "a live message");

    net.cut();
    net.restore();
    await waitFor(() => history.length === 2, "the answer after the reconnect");
    assert.deepEqual(history, [{ ok: false, initial: true }, { ok: false }]);
  });
});
