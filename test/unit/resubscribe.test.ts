import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";

import type { HistoryEvent } from "../../src/index.ts";
import { FakeSocket } from "./fake-socket.ts";
import { pendingTimers, testClient, useMockedTime } from "./timers.ts";

useMockedTime();

const ROOM = '{"channel":"$pubsub","stream_name":"room"}';
const LOBBY = '{"channel":"$pubsub","stream_name":"lobby"}';
const q = (s: string) => JSON.stringify(s);
const SUBSCRIBE = `{"command":"subscribe","identifier":${q(ROOM)}}`;
const SINCE = 1_699_999_990;
const SUBSCRIBE_SINCE = `{"command":"subscribe","identifier":${q(ROOM)},"history":{"since":${SINCE}}}`;
/** The waits between the sends of an unanswered subscribe, with Math.random() at 0.5. */
const WAITS = [1500, 3000, 6000, 12_000, 22_500, 22_500];

const m = (offset: number) => ({ identifier: ROOM, message: `m${offset}`, stream_id: "room", epoch: "e1", offset });

// A connected client whose server answers nothing unless the test says so. The ping interval is
// long enough for the connection to stay up however far the clock is moved.
function connected(t: TestContext, random = () => 0.5) {
  t.mock.method(Math, "random", random);
  const client = testClient({
    reconnect: { minDelay: 100 },
    pingInterval: 3_600_000,
  });
  FakeSocket.last.welcome("sid-1");
  return { client, socket: FakeSocket.last };
}

/** Moves the clock through the first `n` waits, one at a time (a tick runs no timer set during it). */
const wait = (t: TestContext, n: number) => WAITS.slice(0, n).forEach((ms) => t.mock.timers.tick(ms));
const confirm = (socket: FakeSocket, identifier = ROOM) => socket.receive({ type: "confirm_subscription", identifier });

test("a subscribe the server leaves unanswered is sent again, with doubling waits up to 30 s", (t) => {
  const { client, socket } = connected(t);
  client.stream("room");
  assert.deepEqual(socket.takeSent(), [SUBSCRIBE]);
  for (const wait of WAITS) {
    t.mock.timers.tick(wait - 1);
    assert.deepEqual(socket.takeSent(), [], `not before ${wait} ms`);
    t.mock.timers.tick(1);
    assert.deepEqual(socket.takeSent(), [SUBSCRIBE], `sent again after ${wait} ms`);
  }
});

test("each wait is a random 50 to 100 % of 2 s, 4 s, 8 s and so on", (t) => {
  let random = 0;
  const { client, socket } = connected(t, () => random);
  client.stream("room");
  socket.takeSent();
  random = 0.999;
  t.mock.timers.tick(999);
  assert.deepEqual(socket.takeSent(), []);
  t.mock.timers.tick(1);
  assert.deepEqual(socket.takeSent(), [SUBSCRIBE], "half of 2 s");
  t.mock.timers.tick(3997);
  assert.deepEqual(socket.takeSent(), []);
  t.mock.timers.tick(1);
  assert.deepEqual(socket.takeSent(), [SUBSCRIBE], "nearly all of 4 s");
});

test("the sends stop once the server confirms the subscription", (t) => {
  const { client, socket } = connected(t);
  const room = client.stream("room");
  wait(t, 1);
  assert.deepEqual(socket.takeSent(), [SUBSCRIBE, SUBSCRIBE]);
  confirm(socket);
  assert.equal(room.state, "subscribed");
  t.mock.timers.tick(600_000);
  assert.deepEqual(socket.takeSent(), []);
});

test("the sends stop once the server rejects the subscription", (t) => {
  const { client, socket } = connected(t);
  const room = client.signedStream("bad--sig");
  wait(t, 1);
  socket.receive({ type: "reject_subscription", identifier: room.identifier });
  assert.equal(room.state, "rejected");
  socket.takeSent();
  t.mock.timers.tick(600_000);
  assert.deepEqual(socket.takeSent(), []);
});

test("the sends stop on unsubscribe()", (t) => {
  const { client, socket } = connected(t);
  const room = client.stream("room");
  socket.takeSent();
  room.unsubscribe();
  t.mock.timers.tick(600_000);
  assert.deepEqual(socket.takeSent(), [`{"command":"unsubscribe","identifier":${q(ROOM)}}`]);
});

test("the sends stop when the connection closes, and a new connection starts from the first wait", (t) => {
  const { client, socket } = connected(t);
  client.stream("room");
  wait(t, 3); // sent four times; the next wait would be 12 s
  assert.equal(socket.takeSent().length, 4);
  socket.drop();
  t.mock.timers.tick(75); // the reconnect
  const next = FakeSocket.last;
  assert.notEqual(next, socket);
  next.open();
  t.mock.timers.tick(10_000);
  assert.deepEqual(next.takeSent(), [], "nothing before the welcome");
  next.welcome("sid-2");
  assert.deepEqual(next.takeSent(), [SUBSCRIBE]);
  t.mock.timers.tick(WAITS[0]! - 1);
  assert.deepEqual(next.takeSent(), []);
  t.mock.timers.tick(1);
  assert.deepEqual(next.takeSent(), [SUBSCRIBE], "after the first wait again");
  assert.deepEqual(socket.sent, [], "nothing on the closed socket");
  void client;
});

test("a subscription made before the welcome is sent again only once connected", (t) => {
  t.mock.method(Math, "random", () => 0.5);
  const client = testClient({ pingInterval: 3_600_000 });
  client.stream("room");
  const socket = FakeSocket.last;
  t.mock.timers.tick(60_000);
  socket.welcome();
  assert.deepEqual(socket.takeSent(), [SUBSCRIBE]);
  wait(t, 1);
  assert.deepEqual(socket.takeSent(), [SUBSCRIBE]);
});

test("a subscription the server restores is not sent again", (t) => {
  const { client, socket } = connected(t);
  client.stream("room");
  confirm(socket);
  socket.drop();
  t.mock.timers.tick(75);
  const next = FakeSocket.last;
  next.welcome("sid-2", { restored: true, restored_ids: [ROOM] });
  assert.deepEqual(
    next.takeSent().map((frame) => JSON.parse(frame).command),
    ["history"],
    "only the missed messages are asked for",
  );
  t.mock.timers.tick(600_000);
  assert.deepEqual(next.takeSent(), []);
});

test("each send carries the same history request, and the wait for its answer starts at the confirmation", (t) => {
  const { client, socket } = connected(t);
  const room = client.stream("room", { since: SINCE });
  const history: HistoryEvent[] = [];
  room.on("history", (e) => history.push(e));
  wait(t, 3); // past the 5 s history timeout
  assert.deepEqual(socket.takeSent(), Array(4).fill(SUBSCRIBE_SINCE));
  assert.deepEqual(history, [], "nothing to report while the subscribe is unanswered");
  confirm(socket);
  t.mock.timers.tick(4999);
  assert.deepEqual(history, []);
  t.mock.timers.tick(1);
  assert.deepEqual(history, [{ ok: false, initial: true }]);
});

const JOIN = `{"command":"join","identifier":${q(ROOM)},"presence":{"id":"u1","info":{"name":"Ann"}}}`;
const SUBSCRIBE_JOINED = `{"command":"subscribe","identifier":${q(ROOM)},"presence":{"id":"u1","info":{"name":"Ann"}}}`;

test("a presence joined before the first send goes with every send, and is not joined again", (t) => {
  const { client, socket } = connected(t);
  const room = client.stream("room");
  socket.takeSent();
  socket.drop();
  t.mock.timers.tick(75);
  room.presence.join("u1", { name: "Ann" });
  const next = FakeSocket.last;
  next.welcome("sid-2");
  wait(t, 1);
  assert.deepEqual(next.takeSent(), [SUBSCRIBE_JOINED, SUBSCRIBE_JOINED]);
  confirm(next);
  assert.deepEqual(next.takeSent(), [], "joined by the subscribe, whichever send was confirmed");
});

test("a presence joined after the first send goes with the next ones, and is joined after the confirmation", (t) => {
  const { client, socket } = connected(t);
  const room = client.stream("room");
  socket.takeSent();
  room.presence.join("u1", { name: "Ann" });
  assert.deepEqual(socket.takeSent(), []);
  wait(t, 1);
  assert.deepEqual(socket.takeSent(), [SUBSCRIBE_JOINED]);
  // The confirmation may answer the first send, which had no presence: a join with the same id
  // again is harmless, a missing one is not.
  confirm(socket);
  assert.deepEqual(socket.takeSent(), [JOIN]);
});

test("a second confirmation (a send that crossed a late answer) changes nothing", async (t) => {
  const { client, socket } = connected(t);
  const room = client.stream("room", { since: SINCE });
  const events: unknown[] = [];
  const got: unknown[] = [];
  const history: HistoryEvent[] = [];
  room.on("subscribe", (e) => events.push(e));
  room.on("message", (data) => got.push(data));
  room.on("history", (e) => history.push(e));
  wait(t, 1);
  assert.deepEqual(socket.takeSent(), [SUBSCRIBE_SINCE, SUBSCRIBE_SINCE]);
  room.presence.join("u1");

  // The answer to the first subscribe: confirmed, with its history and a live message.
  confirm(socket);
  assert.deepEqual(socket.takeSent(), [`{"command":"join","identifier":${q(ROOM)},"presence":{"id":"u1"}}`]);
  [m(3), m(1), m(2)].forEach((frame) => socket.receive(frame));
  socket.receive({ type: "confirm_history", identifier: ROOM });
  await room.ready();

  // The answer to the second: the server confirms again and sends the history again.
  confirm(socket);
  [m(1), m(2), m(3)].forEach((frame) => socket.receive(frame));
  socket.receive({ type: "confirm_history", identifier: ROOM });
  socket.receive(m(4));

  assert.deepEqual(events, [{ restored: false }], "one subscribe event");
  assert.deepEqual(history, [{ ok: true, initial: true }], "one history event");
  assert.deepEqual(got, ["m1", "m2", "m3", "m4"], "each message once");
  assert.equal(room.state, "subscribed");
  t.mock.timers.tick(600_000);
  assert.deepEqual(socket.takeSent(), [], "no second join, history request or subscribe");
});

// A client with every kind of timer running: a subscribe waiting for its answer, a history
// request waiting for its answer, a presence query waiting for its answer, the stale timer.
function busy(t: TestContext) {
  const { client, socket } = connected(t);
  client.stream("room");
  const lobby = client.stream("lobby", { since: SINCE });
  confirm(socket, LOBBY);
  const info = lobby.presence.info();
  assert.ok(pendingTimers() >= 4, `the timers are counted (${pendingTimers()})`);
  return { client, socket, info };
}

test("no timer is left once the client is closed", async (t) => {
  const { client, info } = busy(t);
  client.close();
  assert.equal(pendingTimers(), 0);
  await assert.rejects(info, /disconnected/);
});

test("no timer is left once the server closes the connection for good", async (t) => {
  const { client, socket, info } = busy(t);
  socket.receive({ type: "disconnect", reason: "unauthorized", reconnect: false });
  socket.drop();
  assert.equal(client.state, "closed");
  assert.equal(pendingTimers(), 0);
  await assert.rejects(info, /disconnected/);
});
