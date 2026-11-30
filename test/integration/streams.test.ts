import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";

import { createClient, type Client, type PresenceEvent } from "../../src/index.ts";
import { SKIP, startServer, signStream, waitFor, type Server } from "./server.ts";

const SECRET = "streams-secret";

describe("streams on a real server", { skip: SKIP }, () => {
  let server: Server;
  const clients: Client[] = [];
  const open = () => {
    const c = createClient(server.url);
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

  test("connects and gets a welcome with a session id", async () => {
    const c = open();
    await new Promise((resolve) => c.on("connect", resolve));
    assert.equal(c.state, "connected");
    assert.match(c.sessionId ?? "", /^.{8,}$/);
    assert.equal(c.restored, false);
  });

  test("a public stream receives a broadcast with its stream position", async () => {
    const c = open();
    const room = c.stream("public-room");
    const got: unknown[] = [];
    let meta: unknown;
    room.on("message", (data, m) => {
      got.push(data);
      meta = m;
    });
    await room.ready();
    await server.broadcast("public-room", { text: "hello" });
    await waitFor(() => got.length === 1, "the broadcast");
    assert.deepEqual(got, [{ text: "hello" }]);
    assert.deepEqual(Object.keys(meta as object).sort(), ["epoch", "offset", "stream"]);
    assert.equal((meta as { stream: string }).stream, "public-room");
  });

  test("sessionId is the id a broadcast's exclude_socket skips (what X-Socket-ID carries)", async () => {
    const [sender, other] = [open(), open()];
    const got = new Map<Client, unknown[]>([[sender, []], [other, []]]);
    for (const [c, list] of got) {
      const room = c.stream("others-room");
      room.on("message", (data) => list.push(data));
      await room.ready();
    }
    await server.broadcast("others-room", { text: "not to the sender" }, { exclude_socket: sender.sessionId });
    await server.broadcast("others-room", { text: "to all" });
    await waitFor(() => got.get(other)!.length === 2 && got.get(sender)!.length === 1, "the broadcasts");
    assert.deepEqual(got.get(other), [{ text: "not to the sender" }, { text: "to all" }]);
    assert.deepEqual(got.get(sender), [{ text: "to all" }]);
  });

  test("a signed stream is accepted and its broadcasts arrive", async () => {
    const c = open();
    const room = c.signedStream(signStream("signed-room", SECRET));
    const got: unknown[] = [];
    room.on("message", (data) => got.push(data));
    await room.ready();
    await server.broadcast("signed-room", "for signed");
    await waitFor(() => got.length === 1, "the broadcast");
    assert.deepEqual(got, ["for signed"]);
  });

  test("a stream signed with another key is rejected", async () => {
    const c = open();
    const room = c.signedStream(signStream("signed-room", "not-the-secret"));
    await assert.rejects(room.ready(), /rejected/);
    assert.equal(room.state, "rejected");
  });

  test("a Turbo signed stream name is accepted on Turbo::StreamsChannel", async () => {
    const c = open();
    const room = c.turboStream(signStream("turbo-room", SECRET));
    const got: unknown[] = [];
    room.on("message", (data) => got.push(data));
    await room.ready();
    await server.broadcast("turbo-room", "<turbo-stream></turbo-stream>");
    await waitFor(() => got.length === 1, "the broadcast");
    assert.deepEqual(got, ["<turbo-stream></turbo-stream>"]);
  });

  test("a whisper reaches the other clients of the stream, not the sender", async () => {
    const a = open();
    const b = open();
    const roomA = a.stream("whisper-room");
    const roomB = b.stream("whisper-room");
    const gotA: unknown[] = [];
    const gotB: unknown[] = [];
    roomA.on("message", (data) => gotA.push(data));
    roomB.on("message", (data) => gotB.push(data));
    await Promise.all([roomA.ready(), roomB.ready()]);
    assert.equal(roomA.whisper({ typing: "a" }), true);
    await waitFor(() => gotB.length === 1, "the whisper");
    assert.deepEqual(gotB, [{ typing: "a" }]);
    assert.deepEqual(gotA, []);
  });

  test("presence: join and leave events, and the presence info", async () => {
    const a = open();
    const b = open();
    const roomA = a.stream("presence-room");
    const roomB = b.stream("presence-room");
    const eventsA: PresenceEvent[] = [];
    roomA.on("presence", (e) => eventsA.push(e));
    await Promise.all([roomA.ready(), roomB.ready()]);

    roomA.presence.join("ann", { name: "Ann" });
    roomB.presence.join("bob", { name: "Bob" });
    await waitFor(() => eventsA.filter((e) => e.type === "join").length === 2, "two joins");
    assert.deepEqual(
      eventsA.map((e) => [e.type, e.id]).sort(),
      [
        ["join", "ann"],
        ["join", "bob"],
      ],
    );

    const info = await roomA.presence.info();
    assert.equal(info.total, 2);
    assert.deepEqual(
      info.records.map((r) => [r.id, r.info]).sort(),
      [
        ["ann", { name: "Ann" }],
        ["bob", { name: "Bob" }],
      ],
    );

    roomB.presence.leave();
    await waitFor(() => eventsA.some((e) => e.type === "leave"), "the leave");
    assert.deepEqual(eventsA.at(-1), { type: "leave", id: "bob", info: undefined });
    const after = await roomA.presence.info();
    assert.equal(after.total, 1);
    assert.equal(after.records[0]?.id, "ann");
  });
});
