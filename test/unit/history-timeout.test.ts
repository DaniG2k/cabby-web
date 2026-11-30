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

test("a confirm_history that comes after the timeout is not reported again", (t) => {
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
  assert.deepEqual(reconnect(t, false).sent, [], "nothing is asked again");
});

// --- after an unanswered request: the next ones ask from the same point ---

// A message of the room channel; its data names its place: m7 is offset 7 of "room" in epoch
// e1, lobby7 offset 7 of "lobby", m7e2 offset 7 of "room" in epoch e2.
const m = (offset: number, stream = "room", epoch = "e1") => ({
  identifier: ROOM,
  message: `${stream === "room" ? "m" : stream}${offset}${epoch === "e1" ? "" : epoch}`,
  stream_id: stream,
  epoch,
  offset,
});
const range = (first: number, last: number, step = 1) =>
  Array.from({ length: Math.floor((last - first) / step) + 1 }, (_, i) => first + i * step);
const names = (offsets: number[], stream = "room") => offsets.map((o) => m(o, stream).message);
const deliver = (socket: FakeSocket, offsets: number[], stream = "room") =>
  offsets.forEach((o) => socket.receive(m(o, stream)));
const answer = (socket: FakeSocket, offsets: number[], type = "confirm_history") => {
  deliver(socket, offsets);
  socket.receive({ type, identifier: ROOM });
};

const historyFrame = (history: object) => JSON.stringify({ command: "history", identifier: ROOM, history });
const subscribeFrame = (history: object) => JSON.stringify({ command: "subscribe", identifier: ROOM, history });
// What waitingForHistory's request asked for: everything after m1.
const AFTER_M1 = { since: 1700000000, streams: { room: { epoch: "e1", offset: 1 } } };

// Drops the connection and reconnects; the new socket and what the client sent on it.
function reconnect(t: TestContext, restored = true) {
  FakeSocket.last.drop();
  t.mock.timers.tick(75);
  const socket = FakeSocket.last;
  if (restored) socket.welcome("sid-n", { restored: true, restored_ids: [ROOM] });
  else {
    socket.welcome("sid-n");
    socket.receive({ type: "confirm_subscription", identifier: ROOM });
  }
  return { socket, sent: socket.takeSent() };
}

test("after a timeout the next request asks from the same stream positions, and the gap arrives once", (t) => {
  const { socket, got, history } = waitingForHistory(t);
  // m2 and m3 were published while the connection was down; the answer with them is lost.
  socket.receive(m(4));
  t.mock.timers.tick(5000);
  assert.deepEqual(got, ["m1", "m4"]);
  socket.receive({ type: "ping", message: 1700000010 });

  const next = reconnect(t);
  assert.deepEqual(next.sent, [historyFrame(AFTER_M1)], "asks after m1 again, not after m4");
  answer(next.socket, [2, 3, 4]);
  assert.deepEqual(got, ["m1", "m4", "m2", "m3"], "m4 comes back in the answer and is dropped");
  assert.deepEqual(history, [{ ok: false }, { ok: true }]);
});

test("the gap is delivered even after more than 128 newer messages were", (t) => {
  const { socket, got } = waitingForHistory(t);
  t.mock.timers.tick(5000);
  deliver(socket, range(4, 300));
  const next = reconnect(t);
  assert.deepEqual(next.sent, [historyFrame(AFTER_M1)]);
  answer(next.socket, range(2, 300));
  assert.deepEqual(got, ["m1", ...names(range(4, 300)), "m2", "m3"]);
});

test("two unanswered requests in a row: the third asks from the first's point and gets both gaps", (t) => {
  const { socket, got, history } = waitingForHistory(t);
  t.mock.timers.tick(5000);
  deliver(socket, [4, 5]); // m2 and m3 are missing
  const second = reconnect(t); // m6 and m7 are published while it is down
  assert.deepEqual(second.sent, [historyFrame(AFTER_M1)]);
  second.socket.receive(m(8));
  t.mock.timers.tick(5000);
  second.socket.receive({ type: "ping", message: 1700000020 });
  assert.deepEqual(got, ["m1", "m4", "m5", "m8"]);

  const third = reconnect(t);
  assert.deepEqual(third.sent, [historyFrame(AFTER_M1)]);
  answer(third.socket, range(2, 8));
  assert.deepEqual(got, ["m1", "m4", "m5", "m8", "m2", "m3", "m6", "m7"]);
  assert.deepEqual(history, [{ ok: false }, { ok: false }, { ok: true }]);
});

test("a request cut short by a disconnect is asked again from the same point", (t) => {
  const { socket, got, history } = waitingForHistory(t);
  socket.receive(m(4));
  const next = reconnect(t); // delivers the held m4
  assert.deepEqual(got, ["m1", "m4"]);
  assert.deepEqual(next.sent, [historyFrame(AFTER_M1)]);
  answer(next.socket, [2, 3, 4]);
  assert.deepEqual(got, ["m1", "m4", "m2", "m3"]);
  assert.deepEqual(history, [{ ok: true }]);
});

test("a stream first heard from while the request was unanswered is asked by time, and its earlier messages arrive", (t) => {
  const { socket, got } = waitingForHistory(t);
  t.mock.timers.tick(5000);
  deliver(socket, range(300, 500), "lobby");
  const next = reconnect(t);
  assert.deepEqual(next.sent, [historyFrame(AFTER_M1)], "no lobby position: since covers it");
  deliver(next.socket, range(250, 500), "lobby");
  next.socket.receive({ type: "confirm_history", identifier: ROOM });
  assert.deepEqual(got, ["m1", ...names(range(300, 500), "lobby"), ...names(range(250, 299), "lobby")]);
});

test("a stream whose epoch changed is asked from its old place; once rejected, from its new one", (t) => {
  const { socket, got, history } = waitingForHistory(t);
  t.mock.timers.tick(5000);
  socket.receive(m(5, "room", "e2"));
  const next = reconnect(t);
  assert.deepEqual(next.sent, [historyFrame(AFTER_M1)]);
  // The stream's history restarted, so the server cannot send what came after m1.
  next.socket.receive({ type: "reject_history", identifier: ROOM });
  assert.deepEqual(got, ["m1", "m5e2"]);
  assert.deepEqual(history, [{ ok: false }, { ok: false }]);
  assert.deepEqual(reconnect(t).sent, [historyFrame({ since: 1700000005, streams: { room: { epoch: "e2", offset: 5 } } })]);
});

test("an answer ends the gaps: an offset skipped before it follows the late-message rule again", (t) => {
  const { socket, got } = waitingForHistory(t);
  t.mock.timers.tick(5000);
  socket.receive(m(4)); // m2 and m3 are skipped while the request waits
  const next = reconnect(t);
  next.socket.receive({ type: "reject_history", identifier: ROOM });
  for (let offset = 5; offset <= 140; offset++) next.socket.receive(m(offset));
  next.socket.receive(m(2)); // more than 128 behind by now: too far to tell from a repeat
  assert.equal(got.includes("m2"), false);
  assert.equal(got.at(-1), "m140");
});

test("a reject_history ends the wait: repeats are dropped and the next request asks from the latest positions", (t) => {
  const { socket, got, history } = waitingForHistory(t);
  t.mock.timers.tick(5000);
  socket.receive(m(4));
  const next = reconnect(t);
  assert.deepEqual(next.sent, [historyFrame(AFTER_M1)]);
  next.socket.receive(m(4));
  next.socket.receive(m(5));
  next.socket.receive({ type: "reject_history", identifier: ROOM });
  assert.deepEqual(got, ["m1", "m4", "m5"]);
  assert.deepEqual(history, [{ ok: false }, { ok: false }]);
  assert.deepEqual(reconnect(t).sent, [historyFrame({ since: 1700000005, streams: { room: { epoch: "e1", offset: 5 } } })]);
});

test("a confirm_history after the timeout delivers the gap and ends the wait", (t) => {
  const { socket, got, history } = waitingForHistory(t);
  t.mock.timers.tick(5000);
  deliver(socket, range(4, 300));
  answer(socket, [2, 3]); // the answer was only slow
  assert.deepEqual(got, ["m1", ...names(range(4, 300)), "m2", "m3"]);
  assert.deepEqual(history, [{ ok: false }], "the timeout already reported it");
  assert.deepEqual(reconnect(t).sent, [historyFrame({ since: 1700000005, streams: { room: { epoch: "e1", offset: 300 } } })]);
});

test("a session restored after an unanswered request of a resubscription asks from the same point", (t) => {
  const { socket } = waitingForHistory(t, {}, false);
  t.mock.timers.tick(5000);
  socket.receive(m(4));
  assert.deepEqual(reconnect(t, true).sent, [historyFrame(AFTER_M1)]);
});

test("a resubscription after an unanswered request of a restored session asks from the same point", (t) => {
  const { socket } = waitingForHistory(t);
  t.mock.timers.tick(5000);
  socket.receive(m(4));
  assert.deepEqual(reconnect(t, false).sent, [subscribeFrame(AFTER_M1)]);
});

test("a stream keeps at most 128 gaps: the oldest are given up, and nothing is delivered twice", (t) => {
  const { socket, got } = waitingForHistory(t);
  t.mock.timers.tick(5000);
  deliver(socket, range(3, 261, 2)); // 130 gaps: m2, m4, ..., m260
  const next = reconnect(t);
  answer(next.socket, range(2, 261));
  assert.deepEqual(got, ["m1", ...names(range(3, 261, 2)), ...names(range(6, 260, 2))]);
});

test("a stream subscribed again after unsubscribe() while waiting starts without history", (t) => {
  const { client, room, socket } = waitingForHistory(t);
  t.mock.timers.tick(5000);
  socket.receive(m(4));
  room.unsubscribe();
  socket.takeSent();
  client.stream("room");
  assert.deepEqual(socket.takeSent(), [`{"command":"subscribe","identifier":${q(ROOM)}}`]);
});
