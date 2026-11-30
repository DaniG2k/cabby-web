import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";

import { createClient, type Client, type ConnectEvent, type HistoryEvent } from "../../src/index.ts";
import { SKIP, gate, sleep, startServer, waitFor, type Server } from "./server.ts";

const quick = { minDelay: 50, maxDelay: 200 };

function track(c: Client) {
  const connects: ConnectEvent[] = [];
  const disconnects: unknown[] = [];
  c.on("connect", (e) => connects.push(e));
  c.on("disconnect", (e) => disconnects.push(e));
  return { connects, disconnects };
}

describe("recovery with a restored session (memory broker)", { skip: SKIP }, () => {
  let server: Server;
  let client: Client | undefined;

  before(async () => {
    server = await startServer(["--public", "--broker=memory", "--broadcast_adapter=http"]);
  });
  after(async () => {
    client?.close();
    await server?.stop();
  });

  test("messages published while the connection was down arrive after the reconnect", async () => {
    const net = gate();
    client = createClient(server.url, { WebSocket: net.WebSocket, reconnect: quick });
    const { connects, disconnects } = track(client);
    const room = client.stream("restore-room");
    const got: unknown[] = [];
    const history: HistoryEvent[] = [];
    room.on("message", (data) => got.push(data));
    room.on("history", (e) => history.push(e));
    await room.ready();
    const firstSid = client.sessionId;

    await server.broadcast("restore-room", "a");
    await waitFor(() => got.length === 1, "the first message");

    net.cut();
    await waitFor(() => disconnects.length === 1, "the disconnect");
    await server.broadcast("restore-room", "b");
    await server.broadcast("restore-room", "c");
    net.restore();

    await waitFor(() => connects.length === 2, "the reconnect");
    assert.deepEqual(connects[1], { restored: true, reconnected: true });
    assert.equal(client.restored, true);
    assert.notEqual(client.sessionId, firstSid);
    await waitFor(() => got.length === 3, "the missed messages");
    assert.deepEqual(got, ["a", "b", "c"]);
    assert.deepEqual(history, [{ ok: true }]);

    await server.broadcast("restore-room", "d");
    await waitFor(() => got.length === 4, "a live message");
    assert.deepEqual(got, ["a", "b", "c", "d"]);
  });
});

describe("recovery after a history answer that did not arrive (memory broker)", { skip: SKIP }, () => {
  let server: Server;
  let client: Client | undefined;

  before(async () => {
    server = await startServer(["--public", "--broker=memory", "--broadcast_adapter=http"]);
  });
  after(async () => {
    client?.close();
    await server?.stop();
  });

  test("the next reconnect asks from the same point and gets the gap once", async () => {
    const net = gate();
    client = createClient(server.url, { WebSocket: net.WebSocket, reconnect: quick, historyTimeout: 300 });
    const { connects, disconnects } = track(client);
    const room = client.stream("lost-answer-room");
    const got: unknown[] = [];
    const history: HistoryEvent[] = [];
    room.on("message", (data) => got.push(data));
    room.on("history", (e) => history.push(e));
    await room.ready();
    await server.broadcast("lost-answer-room", "a");
    await waitFor(() => got.length === 1, "the first message");

    net.cut();
    await waitFor(() => disconnects.length === 1, "the disconnect");
    await server.broadcast("lost-answer-room", "b");
    await server.broadcast("lost-answer-room", "c");
    const lost = net.loseHistoryAnswer();
    net.restore();
    await lost;
    await server.broadcast("lost-answer-room", "d");
    await waitFor(() => history.length === 1, "the history timeout");
    assert.deepEqual(got, ["a", "d"]);
    assert.deepEqual(history, [{ ok: false }]);

    net.cut();
    await waitFor(() => disconnects.length === 2, "the second disconnect");
    net.restore();
    await waitFor(() => connects.length === 3 && history.length === 2, "the second reconnect and its answer");
    assert.deepEqual(connects[2], { restored: true, reconnected: true });
    assert.deepEqual(got, ["a", "d", "b", "c"], "b and c arrive; d comes back too and is dropped");
    assert.deepEqual(history, [{ ok: false }, { ok: true }]);

    await server.broadcast("lost-answer-room", "e");
    await waitFor(() => got.length === 5, "a live message");
    assert.deepEqual(got, ["a", "d", "b", "c", "e"]);
  });
});

describe("recovery through the history when the session has expired", { skip: SKIP }, () => {
  let server: Server;
  let client: Client | undefined;

  before(async () => {
    server = await startServer(["--public", "--broker=memory", "--broadcast_adapter=http", "--sessions_ttl=1"]);
  });
  after(async () => {
    client?.close();
    await server?.stop();
  });

  test("the client resubscribes and asks for the messages it missed", async () => {
    const net = gate();
    client = createClient(server.url, { WebSocket: net.WebSocket, reconnect: quick });
    const { connects, disconnects } = track(client);
    const room = client.stream("history-room");
    const quiet = client.stream("history-quiet");
    const got: unknown[] = [];
    const quietGot: unknown[] = [];
    room.on("message", (data) => got.push(data));
    quiet.on("message", (data) => quietGot.push(data));
    await Promise.all([room.ready(), quiet.ready()]);

    await server.broadcast("history-room", 1);
    await waitFor(() => got.length === 1, "the first message");

    net.cut();
    await waitFor(() => disconnects.length === 1, "the disconnect");
    await server.broadcast("history-room", 2);
    await server.broadcast("history-quiet", "q1"); // a stream with no known position: found by time
    await server.broadcast("history-room", 3);
    await sleep(2500); // longer than --sessions_ttl=1 and the broker's 1 s expiry pass
    net.restore();

    await waitFor(() => connects.length === 2, "the reconnect");
    assert.deepEqual(connects[1], { restored: false, reconnected: true });
    await waitFor(() => got.length === 3 && quietGot.length === 1, "the missed messages");
    assert.deepEqual(got, [1, 2, 3]);
    assert.deepEqual(quietGot, ["q1"]);
    assert.equal(room.state, "subscribed");
  });
});

describe("recovery without a broker", { skip: SKIP }, () => {
  let server: Server;
  let client: Client | undefined;

  before(async () => {
    server = await startServer(["--public"]);
  });
  after(async () => {
    client?.close();
    await server?.stop();
  });

  test("the subscription comes back and reports that its history is not available", async () => {
    const net = gate();
    client = createClient(server.url, { WebSocket: net.WebSocket, reconnect: quick });
    const { connects } = track(client);
    const room = client.stream("plain-room");
    const history: HistoryEvent[] = [];
    room.on("history", (e) => history.push(e));
    await room.ready();
    net.cut();
    net.restore();
    await waitFor(() => connects.length === 2 && history.length === 1, "the reconnect and the history answer");
    assert.equal(connects[1]?.restored, false);
    assert.deepEqual(history, [{ ok: false }]);
    assert.equal(room.state, "subscribed");
  });
});
