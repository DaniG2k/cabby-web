import { describe, test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { createClient, type Client } from "../../src/index.ts";
import { startTurboStreams } from "../../src/turbo.ts";
import { installPage, type FakeTurbo, type Page } from "../unit/fake-dom.ts";
import { SKIP, gate, signStream, startServer, waitFor, type Server } from "./server.ts";

const SECRET = "turbo-secret";
const quick = { minDelay: 50, maxDelay: 200 };
const action = (text: string) => `<turbo-stream action="append" target="log"><template>${text}</template></turbo-stream>`;

describe("Turbo stream sources on a real server", { skip: SKIP }, () => {
  let server: Server;
  let client: Client | undefined;
  const others: Client[] = [];
  let page: Page;
  let turbo: FakeTurbo;
  let net: ReturnType<typeof gate>;

  before(async () => {
    server = await startServer([
      "--noauth",
      "--norpc",
      "--turbo_streams",
      `--streams_secret=${SECRET}`,
      "--broker=memory",
      "--broadcast_adapter=http",
    ]);
  });
  beforeEach(() => {
    client?.close();
    page = installPage();
    net = gate();
    client = createClient(server.url, { WebSocket: net.WebSocket, reconnect: quick });
    startTurboStreams(client);
    turbo = page.loadTurbo();
  });
  after(async () => {
    client?.close();
    for (const c of others) c.close();
    await server?.stop();
  });

  const source = (stream: string) => page.add(page.source(signStream(stream, SECRET)));
  const connected = (el: { hasAttribute(name: string): boolean }) => el.hasAttribute("connected");

  test("an element is connected and hands each broadcast to Turbo", async () => {
    const el = source("turbo-room");
    await waitFor(() => connected(el), "connected");
    await server.broadcast("turbo-room", action("one"));
    await waitFor(() => turbo.from(el).length === 1, "the broadcast");
    assert.deepEqual(turbo.from(el), [action("one")]);
  });

  test("two elements on one stream each get each broadcast; a removed one stops", async () => {
    const [a, b] = [source("shared-room"), source("shared-room")];
    await waitFor(() => connected(a) && connected(b), "both connected");
    await server.broadcast("shared-room", action("both"));
    await waitFor(() => turbo.from(b).length === 1, "the broadcast");
    page.remove(a);
    await server.broadcast("shared-room", action("b only"));
    await waitFor(() => turbo.from(b).length === 2, "the second broadcast");
    assert.deepEqual(turbo.from(a), [action("both")]);
    assert.deepEqual(turbo.from(b), [action("both"), action("b only")]);
  });

  test("a stream signed with another key is refused; the element is not connected, the others work", async () => {
    const bad = page.add(page.source(signStream("turbo-room", "not-the-secret")));
    const good = source("turbo-room");
    await waitFor(() => connected(good), "the good element connected");
    await server.broadcast("turbo-room", action("good"));
    await waitFor(() => turbo.from(good).length === 1, "the broadcast");
    assert.equal(connected(bad), false);
    assert.deepEqual(turbo.from(bad), []);
  });

  test("a broadcast made while the connection was down reaches the element once, after the reconnect", async () => {
    const el = source("recovery-room");
    await waitFor(() => connected(el), "connected");
    await server.broadcast("recovery-room", action("before"));
    await waitFor(() => turbo.from(el).length === 1, "the first broadcast");

    net.cut();
    await waitFor(() => !connected(el), "connected removed");
    await server.broadcast("recovery-room", action("while down"));
    net.restore();
    await waitFor(() => connected(el), "connected again");
    await waitFor(() => turbo.from(el).length === 2, "the missed broadcast");
    await server.broadcast("recovery-room", action("after"));
    await waitFor(() => turbo.from(el).length === 3, "a live broadcast");
    assert.deepEqual(turbo.from(el), [action("before"), action("while down"), action("after")]);
  });

  test("the X-Socket-ID of Turbo's requests is the id a broadcast's exclude_socket skips", async () => {
    const el = source("others-room");
    const other = createClient(server.url);
    others.push(other);
    const otherRoom = other.turboStream(signStream("others-room", SECRET));
    const otherGot: unknown[] = [];
    otherRoom.on("message", (data) => otherGot.push(data));
    await Promise.all([waitFor(() => connected(el), "connected"), otherRoom.ready()]);

    const { "X-Socket-ID": socketId } = page.turboRequest();
    assert.equal(socketId, client!.sessionId);
    await server.broadcast("others-room", action("to others"), { exclude_socket: socketId });
    await server.broadcast("others-room", action("to all"));
    await waitFor(() => otherGot.length === 2 && turbo.from(el).length === 1, "the broadcasts");
    assert.deepEqual(turbo.from(el), [action("to all")]);
  });
});
