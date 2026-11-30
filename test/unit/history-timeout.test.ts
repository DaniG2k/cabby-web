import { test, beforeEach, type TestContext } from "node:test";
import assert from "node:assert/strict";

import { createClient, type ClientOptions, type HistoryEvent } from "../../src/index.ts";
import { FakeSocket } from "./fake-socket.ts";

beforeEach(() => FakeSocket.reset());

const ROOM = '{"channel":"$pubsub","stream_name":"room"}';
const q = (s: string) => JSON.stringify(s);
const T0 = 1_700_000_000_000;

// A client subscribed to "room" (confirmed at T0) that has just reconnected and
// sent a history request the server does not answer.
function waitingForHistory(t: TestContext, options: ClientOptions = {}, restored = true) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
  t.mock.method(Math, "random", () => 0.5);
  const client = createClient("ws://cable.test/cable", {
    WebSocket: FakeSocket,
    reconnect: { minDelay: 100, maxDelay: 1000 },
    pingInterval: 60_000,
    ...options,
  });
  FakeSocket.last.welcome("sid-1");
  const room = client.stream("room");
  const got: unknown[] = [];
  const history: HistoryEvent[] = [];
  room.on("message", (data) => got.push(data));
  room.on("history", (e) => history.push(e));
  FakeSocket.last.receive({ type: "confirm_subscription", identifier: ROOM });
  FakeSocket.last.receive({ identifier: ROOM, message: "m1", stream_id: "room", epoch: "e1", offset: 1 });
  FakeSocket.last.drop();
  t.mock.timers.tick(75);
  const socket = FakeSocket.last;
  if (restored) socket.welcome("sid-2", { restored: true, restored_ids: [ROOM] });
  else {
    socket.welcome("sid-2");
    socket.receive({ type: "confirm_subscription", identifier: ROOM });
  }
  socket.takeSent();
  return { client, room, socket, got, history };
}

test("an unanswered history request stops holding messages after the default 5 s", (t) => {
  const { socket, got, history } = waitingForHistory(t);
  socket.receive({ identifier: ROOM, message: "m3", stream_id: "room", epoch: "e1", offset: 3 });
  socket.receive({ identifier: ROOM, message: "m2", stream_id: "room", epoch: "e1", offset: 2 });
  socket.receive({ identifier: ROOM, message: "m1", stream_id: "room", epoch: "e1", offset: 1 });
  t.mock.timers.tick(4999);
  assert.deepEqual(got, ["m1"]);
  assert.deepEqual(history, []);
  t.mock.timers.tick(1);
  // In arrival order, with the repeat of m1 dropped: m2 comes after m3, late but delivered.
  assert.deepEqual(got, ["m1", "m3", "m2"]);
  assert.deepEqual(history, [{ ok: false }]);
  socket.receive({ identifier: ROOM, message: "m4", stream_id: "room", epoch: "e1", offset: 4 });
  assert.deepEqual(got, ["m1", "m3", "m2", "m4"], "later messages are delivered right away");
});

test("the history timeout is an option", (t) => {
  const { history } = waitingForHistory(t, { historyTimeout: 1000 });
  t.mock.timers.tick(999);
  assert.deepEqual(history, []);
  t.mock.timers.tick(1);
  assert.deepEqual(history, [{ ok: false }]);
});

test("after a timeout the next reconnect asks again from the same point", (t) => {
  const { socket } = waitingForHistory(t);
  t.mock.timers.tick(5000);
  t.mock.timers.tick(10_000);
  socket.receive({ type: "ping", message: 1700000020 });
  socket.drop();
  t.mock.timers.tick(75);
  const next = FakeSocket.last;
  next.welcome("sid-3", { restored: true, restored_ids: [ROOM] });
  assert.deepEqual(next.takeSent(), [
    `{"command":"history","identifier":${q(ROOM)},"history":{"since":1700000000,"streams":{"room":{"epoch":"e1","offset":1}}}}`,
  ]);
});

test("a confirm_history that comes after the timeout is ignored", (t) => {
  const { socket, got, history } = waitingForHistory(t);
  t.mock.timers.tick(5000);
  socket.receive({ type: "confirm_history", identifier: ROOM });
  assert.deepEqual(history, [{ ok: false }]);
  socket.receive({ identifier: ROOM, message: "m2", stream_id: "room", epoch: "e1", offset: 2 });
  assert.deepEqual(got, ["m1", "m2"]);
});

test("an answered history request does not time out later", (t) => {
  const { socket, history } = waitingForHistory(t);
  socket.receive({ type: "confirm_history", identifier: ROOM });
  t.mock.timers.tick(10_000);
  assert.deepEqual(history, [{ ok: true }]);
});

test("a disconnect clears the history timeout", (t) => {
  const { socket, got, history } = waitingForHistory(t);
  socket.receive({ identifier: ROOM, message: "m2", stream_id: "room", epoch: "e1", offset: 2 });
  socket.drop();
  assert.deepEqual(got, ["m1", "m2"]);
  t.mock.timers.tick(10_000);
  assert.deepEqual(history, []);
});

test("unsubscribe() clears the history timeout", (t) => {
  const { room, history } = waitingForHistory(t);
  room.unsubscribe();
  t.mock.timers.tick(10_000);
  assert.deepEqual(history, []);
});

test("a rejection clears the history timeout", (t) => {
  const client = waitingForHistory(t, {}, false);
  // The subscription was sent again with a history request; the server now refuses it.
  client.socket.receive({ type: "reject_subscription", identifier: ROOM });
  t.mock.timers.tick(10_000);
  assert.deepEqual(client.history, []);
  assert.equal(client.room.state, "rejected");
});
