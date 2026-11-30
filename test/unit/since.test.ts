import { test, beforeEach, type TestContext } from "node:test";
import assert from "node:assert/strict";

import { createClient, type HistoryEvent } from "../../src/index.ts";
import { FakeSocket } from "./fake-socket.ts";

beforeEach(() => FakeSocket.reset());

const ROOM = '{"channel":"$pubsub","stream_name":"room"}';
const q = (s: string) => JSON.stringify(s);
const T0 = 1_700_000_000_000; // the mocked clock, in ms
const SINCE = 1_699_999_990; // the page was rendered 10 s before T0

const m = (offset: number) => ({ identifier: ROOM, message: `m${offset}`, stream_id: "room", epoch: "e1", offset });

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
  t.mock.method(Math, "random", () => 0.5);
  const client = createClient("ws://cable.test/cable", { WebSocket: FakeSocket, reconnect: { minDelay: 100 } });
  FakeSocket.last.welcome("sid-1");
  const reconnect = (welcome: object = {}) => {
    FakeSocket.last.drop();
    t.mock.timers.tick(75);
    FakeSocket.last.welcome("sid-n", welcome);
    return FakeSocket.last;
  };
  return { client, reconnect };
}

// A stream subscribed with since, collecting what it delivers and reports.
function room(t: TestContext) {
  const { client, reconnect } = setup(t);
  const sub = client.stream("room", { since: SINCE });
  const got: unknown[] = [];
  const history: HistoryEvent[] = [];
  sub.on("message", (data) => got.push(data));
  sub.on("history", (e) => history.push(e));
  return { client, sub, got, history, reconnect, socket: FakeSocket.last };
}

test("since at creation: the first subscribe asks for the messages since then", (t) => {
  const { socket } = room(t);
  assert.deepEqual(socket.takeSent(), [`{"command":"subscribe","identifier":${q(ROOM)},"history":{"since":${SINCE}}}`]);
});

test("each kind of subscription takes since, and it is not part of the identifier", (t) => {
  const { client } = setup(t);
  const socket = FakeSocket.last;
  const subs = [
    client.stream("a", { since: SINCE }),
    client.signedStream("b--sig", { since: SINCE }),
    client.turboStream("c--sig", { since: SINCE }),
    client.channel("ChatChannel", { room: 1 }, { since: SINCE }),
  ];
  assert.deepEqual(
    subs.map((s) => s.identifier),
    [
      '{"channel":"$pubsub","stream_name":"a"}',
      '{"channel":"$pubsub","signed_stream_name":"b--sig"}',
      '{"channel":"Turbo::StreamsChannel","signed_stream_name":"c--sig"}',
      '{"channel":"ChatChannel","room":1}',
    ],
  );
  assert.deepEqual(
    socket.takeSent().map((frame) => JSON.parse(frame).history),
    subs.map(() => ({ since: SINCE })),
  );
});

test("a subscription made before the welcome sends its since with the first subscribe", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
  const client = createClient("ws://cable.test/cable", { WebSocket: FakeSocket });
  client.stream("room", { since: SINCE });
  FakeSocket.last.welcome();
  assert.deepEqual(FakeSocket.last.takeSent(), [
    `{"command":"subscribe","identifier":${q(ROOM)},"history":{"since":${SINCE}}}`,
  ]);
});

test("the answer is delivered in stream order, once, before later messages; the event says it was the first request", (t) => {
  const { socket, got, history } = room(t);
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  socket.receive(m(3)); // live, before the history
  socket.receive(m(1));
  socket.receive(m(2));
  socket.receive(m(3));
  assert.deepEqual(got, [], "held until the answer");
  socket.receive({ type: "confirm_history", identifier: ROOM });
  assert.deepEqual(got, ["m1", "m2", "m3"]);
  assert.deepEqual(history, [{ ok: true, initial: true }]);
  socket.receive(m(4));
  assert.deepEqual(got, ["m1", "m2", "m3", "m4"]);
});

test("a rejected first request is reported as initial and the held messages are delivered", (t) => {
  const { socket, got, history } = room(t);
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  socket.receive(m(5));
  socket.receive({ type: "reject_history", identifier: ROOM });
  assert.deepEqual(got, ["m5"]);
  assert.deepEqual(history, [{ ok: false, initial: true }]);
});

test("after the first answer, a failed request on reconnect is not initial", (t) => {
  const { socket, history, reconnect } = room(t);
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  socket.receive({ type: "reject_history", identifier: ROOM });
  const next = reconnect();
  assert.deepEqual(next.takeSent(), [`{"command":"subscribe","identifier":${q(ROOM)},"history":{"since":1700000000}}`]);
  next.receive({ type: "confirm_subscription", identifier: ROOM });
  next.receive({ type: "reject_history", identifier: ROOM });
  assert.deepEqual(history, [{ ok: false, initial: true }, { ok: false }]);
});

test("an unanswered first request times out as initial, and is asked again unchanged until an answer comes", (t) => {
  const { socket, got, history, reconnect } = room(t);
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  socket.receive(m(4));
  t.mock.timers.tick(5000);
  assert.deepEqual(got, ["m4"]);
  assert.deepEqual(history, [{ ok: false, initial: true }]);
  socket.receive({ type: "ping", message: 1700000005 });

  const restored = reconnect({ restored: true, restored_ids: [ROOM] });
  assert.deepEqual(restored.takeSent(), [`{"command":"history","identifier":${q(ROOM)},"history":{"since":${SINCE}}}`]);
  const resubscribed = reconnect();
  assert.deepEqual(resubscribed.takeSent(), [
    `{"command":"subscribe","identifier":${q(ROOM)},"history":{"since":${SINCE}}}`,
  ]);
  resubscribed.receive({ type: "confirm_subscription", identifier: ROOM });
  [1, 2, 3, 4].forEach((o) => resubscribed.receive(m(o)));
  resubscribed.receive({ type: "confirm_history", identifier: ROOM });
  assert.deepEqual(got, ["m4", "m1", "m2", "m3"], "m4 comes back in the answer and is dropped");
  assert.deepEqual(history, [{ ok: false, initial: true }, { ok: true, initial: true }]);
});

test("a disconnect before the confirmation asks again from the same since", (t) => {
  const { socket, reconnect } = room(t);
  socket.takeSent();
  assert.deepEqual(reconnect().takeSent(), [
    `{"command":"subscribe","identifier":${q(ROOM)},"history":{"since":${SINCE}}}`,
  ]);
});

test("since is used only by the call that creates the subscription", (t) => {
  const { client } = setup(t);
  const socket = FakeSocket.last;
  const first = client.stream("room");
  socket.takeSent();
  assert.equal(client.stream("room", { since: SINCE }), first);
  assert.deepEqual(socket.takeSent(), [], "nothing is sent for the existing one");

  first.unsubscribe();
  socket.takeSent();
  client.stream("room", { since: SINCE });
  assert.deepEqual(socket.takeSent(), [`{"command":"subscribe","identifier":${q(ROOM)},"history":{"since":${SINCE}}}`]);
});

test("a subscription without since reports history events without initial, as before", (t) => {
  const { client, reconnect } = setup(t);
  const sub = client.stream("room");
  const history: HistoryEvent[] = [];
  sub.on("history", (e) => history.push(e));
  FakeSocket.last.receive({ type: "confirm_subscription", identifier: ROOM });
  const next = reconnect();
  next.receive({ type: "confirm_subscription", identifier: ROOM });
  next.receive({ type: "confirm_history", identifier: ROOM });
  assert.deepEqual(history, [{ ok: true }]);
  assert.equal("initial" in history[0]!, false);
});

test("syncedAt: since until the answer, then the server time of the answer and of each ping", (t) => {
  const { client, sub, socket } = room(t);
  assert.equal(client.stream("plain").syncedAt, undefined, "unset before a confirmation, without since");
  assert.equal(sub.syncedAt, SINCE);
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  t.mock.timers.tick(2000);
  socket.receive({ type: "ping", message: 1700000002 });
  assert.equal(sub.syncedAt, SINCE, "not moved while the answer is awaited");
  socket.receive({ type: "confirm_history", identifier: ROOM });
  assert.equal(sub.syncedAt, 1700000002);
  t.mock.timers.tick(3000);
  socket.receive({ type: "ping", message: 1700000005 });
  assert.equal(sub.syncedAt, 1700000005);
});
