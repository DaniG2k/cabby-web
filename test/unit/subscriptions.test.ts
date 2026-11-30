import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { createClient, type MessageMeta, type PresenceEvent } from "../../src/index.ts";
import { FakeSocket } from "./fake-socket.ts";

beforeEach(() => FakeSocket.reset());

function connected() {
  const client = createClient("ws://cable.test/cable", { WebSocket: FakeSocket });
  const socket = FakeSocket.last;
  socket.welcome("sid-1");
  return { client, socket };
}

const ROOM = '{"channel":"$pubsub","stream_name":"room"}';

test("stream() subscribes to a public stream on the $pubsub channel", () => {
  const { client, socket } = connected();
  const room = client.stream("room");
  assert.equal(room.identifier, ROOM);
  assert.equal(room.state, "pending");
  assert.deepEqual(socket.takeSent(), [`{"command":"subscribe","identifier":${JSON.stringify(ROOM)}}`]);
});

test("signedStream() and turboStream() send signed names to the channels the server routes", () => {
  const { client, socket } = connected();
  assert.equal(client.signedStream("abc--123").identifier, '{"channel":"$pubsub","signed_stream_name":"abc--123"}');
  assert.equal(
    client.turboStream("abc--456").identifier,
    '{"channel":"Turbo::StreamsChannel","signed_stream_name":"abc--456"}',
  );
  assert.equal(socket.takeSent().length, 2);
});

test("channel() puts the channel name first and then the params", () => {
  const { client, socket } = connected();
  const chat = client.channel("ChatChannel", { room: 1, kind: "public" });
  assert.equal(chat.identifier, '{"channel":"ChatChannel","room":1,"kind":"public"}');
  assert.deepEqual(socket.takeSent(), [
    '{"command":"subscribe","identifier":"{\\"channel\\":\\"ChatChannel\\",\\"room\\":1,\\"kind\\":\\"public\\"}"}',
  ]);
});

test("a subscription made before the welcome is sent after it", () => {
  const client = createClient("ws://cable.test/cable", { WebSocket: FakeSocket });
  const room = client.stream("room");
  const socket = FakeSocket.last;
  socket.open();
  assert.deepEqual(socket.sent, []);
  socket.welcome();
  assert.deepEqual(socket.takeSent(), [`{"command":"subscribe","identifier":${JSON.stringify(ROOM)}}`]);
  assert.equal(room.state, "pending");
});

test("subscribing twice to the same identifier returns the same subscription", () => {
  const { client, socket } = connected();
  assert.equal(client.stream("room"), client.stream("room"));
  assert.equal(socket.takeSent().length, 1);
});

test("a confirmation marks the subscription subscribed and resolves ready()", async () => {
  const { client, socket } = connected();
  const room = client.stream("room");
  const seen: unknown[] = [];
  room.on("subscribe", (e) => seen.push(e));
  const ready = room.ready();
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  await ready;
  assert.equal(room.state, "subscribed");
  assert.deepEqual(seen, [{ restored: false }]);
  await room.ready();
});

test("a rejection marks the subscription rejected and rejects ready()", async () => {
  const { client, socket } = connected();
  const room = client.signedStream("bad--sig");
  const rejected: unknown[] = [];
  room.on("reject", () => rejected.push(true));
  const ready = room.ready();
  socket.receive({ type: "reject_subscription", identifier: room.identifier });
  await assert.rejects(ready, /rejected/);
  assert.equal(room.state, "rejected");
  assert.equal(rejected.length, 1);
  assert.notEqual(client.signedStream("bad--sig"), room, "a rejected subscription can be tried again");
});

test("messages reach the subscription with their stream position", () => {
  const { client, socket } = connected();
  const room = client.stream("room");
  const got: [unknown, MessageMeta][] = [];
  room.on("message", (data, meta) => got.push([data, meta]));
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  socket.receive({ identifier: ROOM, message: { text: "hi" }, stream_id: "room", epoch: "e1", offset: 1 });
  socket.receive({ identifier: ROOM, message: "plain" });
  socket.receive({ identifier: '{"channel":"$pubsub","stream_name":"other"}', message: "elsewhere" });
  assert.deepEqual(got, [
    [{ text: "hi" }, { stream: "room", epoch: "e1", offset: 1 }],
    ["plain", {}],
  ]);
});

test("a message seen twice at the same stream position is delivered once", () => {
  const { client, socket } = connected();
  const room = client.stream("room");
  const got: unknown[] = [];
  room.on("message", (data) => got.push(data));
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  socket.receive({ identifier: ROOM, message: 1, stream_id: "room", epoch: "e1", offset: 1 });
  socket.receive({ identifier: ROOM, message: 1, stream_id: "room", epoch: "e1", offset: 1 });
  socket.receive({ identifier: ROOM, message: 2, stream_id: "room", epoch: "e2", offset: 1 });
  assert.deepEqual(got, [1, 2]);
});

// Offsets of "room" in epoch "e1", as the listener got them.
function offsetsOf(receive: number[]) {
  const { client, socket } = connected();
  const room = client.stream("room");
  const got: number[] = [];
  room.on("message", (_data, meta) => got.push(meta.offset!));
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  for (const offset of receive) {
    socket.receive({ identifier: ROOM, message: offset, stream_id: "room", epoch: "e1", offset });
  }
  return got;
}

test("a message that arrives after a later one of its stream is delivered, once", () => {
  assert.deepEqual(offsetsOf([41, 43, 42, 42, 43, 41]), [41, 43, 42]);
});

test("a repeat is still dropped after many messages", () => {
  const run = Array.from({ length: 600 }, (_, i) => i + 1);
  assert.deepEqual(offsetsOf([...run, 600, 599, 480]), run);
});

test("a message too far behind its stream to tell from a repeat is dropped", () => {
  assert.deepEqual(offsetsOf([1000, 872, 873]), [1000, 873]);
});

test("perform() sends the action inside the JSON data string", () => {
  const { client, socket } = connected();
  const chat = client.channel("ChatChannel", { room: 1 });
  socket.takeSent();
  assert.equal(chat.perform("speak", { text: "hi" }), false, "not sent before the confirmation");
  socket.receive({ type: "confirm_subscription", identifier: chat.identifier });
  assert.equal(chat.perform("speak", { text: "hi" }), true);
  chat.perform("ping");
  assert.deepEqual(socket.takeSent(), [
    `{"command":"message","identifier":${JSON.stringify(chat.identifier)},"data":"{\\"text\\":\\"hi\\",\\"action\\":\\"speak\\"}"}`,
    `{"command":"message","identifier":${JSON.stringify(chat.identifier)},"data":"{\\"action\\":\\"ping\\"}"}`,
  ]);
});

test("whisper() sends the data as JSON to the other clients of the stream", () => {
  const { client, socket } = connected();
  const room = client.stream("room");
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  socket.takeSent();
  assert.equal(room.whisper({ typing: true }), true);
  assert.deepEqual(socket.takeSent(), [
    `{"command":"whisper","identifier":${JSON.stringify(ROOM)},"data":{"typing":true}}`,
  ]);
});

test("presence: join, leave and their events", () => {
  const { client, socket } = connected();
  const room = client.stream("room");
  const events: PresenceEvent[] = [];
  room.on("presence", (e) => events.push(e));
  socket.takeSent();
  room.presence.join("u1", { name: "Ann" });
  assert.deepEqual(socket.takeSent(), [], "waits for the confirmation");
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  assert.deepEqual(socket.takeSent(), [
    `{"command":"join","identifier":${JSON.stringify(ROOM)},"presence":{"id":"u1","info":{"name":"Ann"}}}`,
  ]);
  socket.receive({ type: "presence", identifier: ROOM, message: { id: "u1", info: { name: "Ann" }, type: "join" } });
  socket.receive({ type: "presence", identifier: ROOM, message: { id: "u2", type: "leave" } });
  assert.deepEqual(events, [
    { type: "join", id: "u1", info: { name: "Ann" } },
    { type: "leave", id: "u2", info: undefined },
  ]);
  room.presence.leave();
  assert.deepEqual(socket.takeSent(), [`{"command":"leave","identifier":${JSON.stringify(ROOM)}}`]);
});

test("presence.info() asks the server and resolves with the records", async () => {
  const { client, socket } = connected();
  const room = client.stream("room");
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  socket.takeSent();
  const info = room.presence.info();
  assert.deepEqual(socket.takeSent(), [`{"command":"presence","identifier":${JSON.stringify(ROOM)}}`]);
  socket.receive({
    type: "presence",
    identifier: ROOM,
    message: { type: "info", total: 1, records: [{ info: { name: "Ann" }, id: "u1" }] },
  });
  assert.deepEqual(await info, { total: 1, records: [{ id: "u1", info: { name: "Ann" } }] });
});

test("presence.info() rejects on a server error, a disconnect, a timeout or before the confirmation", async (t) => {
  const { client, socket } = connected();
  const room = client.stream("room");
  await assert.rejects(room.presence.info(), /not subscribed/);
  socket.receive({ type: "confirm_subscription", identifier: ROOM });

  const failed = room.presence.info();
  socket.receive({ type: "presence", identifier: ROOM, message: { type: "error", total: 0 } });
  await assert.rejects(failed, /presence error/);

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const slow = room.presence.info({ timeout: 1000 });
  t.mock.timers.tick(1000);
  await assert.rejects(slow, /timed out/);

  const lost = room.presence.info();
  socket.drop();
  await assert.rejects(lost, /disconnected/);
});

test("unsubscribe() tells the server and stops the messages", () => {
  const { client, socket } = connected();
  const room = client.stream("room");
  const got: unknown[] = [];
  room.on("message", (data) => got.push(data));
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  socket.takeSent();
  room.unsubscribe();
  assert.equal(room.state, "closed");
  assert.deepEqual(socket.takeSent(), [`{"command":"unsubscribe","identifier":${JSON.stringify(ROOM)}}`]);
  socket.receive({ identifier: ROOM, message: "late" });
  assert.deepEqual(got, []);
  assert.notEqual(client.stream("room"), room);
});

test("ready() rejects after unsubscribe()", async () => {
  const { client } = connected();
  const room = client.stream("room");
  const ready = room.ready();
  room.unsubscribe();
  await assert.rejects(ready, /unsubscribed/);
  await assert.rejects(room.ready(), /unsubscribed/);
});

test("a disconnect puts subscriptions back to pending", () => {
  const { client, socket } = connected();
  const room = client.stream("room");
  socket.receive({ type: "confirm_subscription", identifier: ROOM });
  socket.drop();
  assert.equal(room.state, "pending");
  assert.equal(room.whisper("x"), false);
  void client;
});

test("the channel name wins over a channel key in the params and stays the first key", () => {
  const { client } = connected();
  const chat = client.channel("ChatChannel", { channel: "Other", room: 1 });
  assert.equal(chat.identifier, '{"channel":"ChatChannel","room":1}');
});
