import { test, beforeEach, type TestContext } from "node:test";
import assert from "node:assert/strict";

import { createClient } from "../../src/index.ts";
import { startTurboStreams, type TurboStreamsOptions } from "../../src/turbo.ts";
import { FakeSocket } from "./fake-socket.ts";
import { FakeElement, installPage } from "./fake-dom.ts";

beforeEach(() => FakeSocket.reset());

const id = (signedName: string, params: object = {}) =>
  JSON.stringify({ channel: "Turbo::StreamsChannel", signed_stream_name: signedName, ...params });
const sent = () => FakeSocket.last.takeSent().map((frame) => JSON.parse(frame));
const subscribe = (identifier: string) => ({ command: "subscribe", identifier });
const unsubscribe = (identifier: string) => ({ command: "unsubscribe", identifier });
const confirm = (identifier: string) => FakeSocket.last.receive({ type: "confirm_subscription", identifier });
const message = (identifier: string, data: unknown) => FakeSocket.last.receive({ identifier, message: data });

// A page with Turbo Streams on a connected client; Turbo itself is loaded afterwards, as in an app.
function started(t: TestContext, options?: TurboStreamsOptions) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(Math, "random", () => 0.5);
  const page = installPage();
  const client = createClient("ws://cable.test/cable", { WebSocket: FakeSocket, reconnect: { minDelay: 100 } });
  startTurboStreams(client, options);
  const turbo = page.loadTurbo();
  FakeSocket.last.welcome("sid-1");
  return { page, client, turbo };
}

test("an element subscribes with its channel, signed stream name and data-* params in snake_case", (t) => {
  const { page } = started(t);
  page.add(page.source("abc--1", { data: { roomId: "7", fooBAR: "x" } }));
  assert.deepEqual(sent(), [subscribe(id("abc--1", { room_id: "7", foo_bar: "x" }))]);
  page.add(page.source("abc--2", { channel: "RoomChannel" }));
  assert.deepEqual(sent(), [subscribe('{"channel":"RoomChannel","signed_stream_name":"abc--2"}')]);
});

test("each message is dispatched on the element as a MessageEvent, through Turbo", (t) => {
  const { page, turbo } = started(t);
  const el = page.add(page.source("room"));
  confirm(id("room"));
  message(id("room"), "<turbo-stream>1</turbo-stream>");
  assert.deepEqual(turbo.from(el), ["<turbo-stream>1</turbo-stream>"]);
  assert.ok(turbo.sources.has(el), "the element is a Turbo stream source");
  page.remove(el);
  assert.ok(!turbo.sources.has(el), "a removed element is no longer one");
});

test("elements already in the page subscribe before Turbo is loaded, and get messages once it is", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = installPage();
  const client = createClient("ws://cable.test/cable", { WebSocket: FakeSocket });
  startTurboStreams(client);
  const el = page.add(page.source("room"));
  const turbo = page.loadTurbo();
  FakeSocket.last.welcome();
  assert.deepEqual(sent(), [subscribe(id("room"))]);
  confirm(id("room"));
  message(id("room"), "first");
  assert.deepEqual(turbo.from(el), ["first"]);
});

test("a message without Turbo loaded is reported in a clear error", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = installPage();
  startTurboStreams(createClient("ws://cable.test/cable", { WebSocket: FakeSocket }));
  page.add(page.source("room"));
  FakeSocket.last.welcome();
  confirm(id("room"));
  message(id("room"), "lost");
  assert.throws(() => t.mock.timers.tick(0), /Turbo is not loaded \(window\.Turbo\): import @hotwired\/turbo-rails/);
});

test("connected is set while the subscription is confirmed, and comes back after a reconnect", (t) => {
  const { page } = started(t);
  const el = page.add(page.source("room"));
  assert.equal(el.hasAttribute("connected"), false, "not before the confirmation");
  confirm(id("room"));
  assert.equal(el.hasAttribute("connected"), true);

  FakeSocket.last.drop();
  assert.equal(el.hasAttribute("connected"), false, "off while the connection is down");
  t.mock.timers.tick(100);
  FakeSocket.last.welcome("sid-2");
  assert.equal(el.hasAttribute("connected"), false, "off until the subscription is confirmed again");
  confirm(id("room"));
  assert.equal(el.hasAttribute("connected"), true);

  FakeSocket.last.drop();
  t.mock.timers.tick(100);
  FakeSocket.last.welcome("sid-3", { restored: true, restored_ids: [id("room")] });
  assert.equal(el.hasAttribute("connected"), true, "back at once when the session is restored");
});

test("a refused subscription leaves its element without connected, and the others work", (t) => {
  const { page, turbo } = started(t);
  const bad = page.add(page.source("bad--sig"));
  const good = page.add(page.source("room"));
  FakeSocket.last.receive({ type: "reject_subscription", identifier: id("bad--sig") });
  confirm(id("room"));
  message(id("room"), "hi");
  assert.equal(bad.hasAttribute("connected"), false);
  assert.equal(good.hasAttribute("connected"), true);
  assert.deepEqual(turbo.from(good), ["hi"]);
  page.remove(bad);
  t.mock.timers.tick(300);
  assert.deepEqual(sent(), [subscribe(id("bad--sig")), subscribe(id("room"))], "nothing to unsubscribe");
  page.add(page.source("bad--sig"));
  assert.deepEqual(sent(), [subscribe(id("bad--sig"))], "a new element tries again");
});

test("two elements on one stream share its subscription; each gets each message", (t) => {
  const { page, turbo } = started(t);
  const a = page.add(page.source("room"));
  const b = page.add(page.source("room"));
  assert.deepEqual(sent(), [subscribe(id("room"))]);
  confirm(id("room"));
  assert.ok(a.hasAttribute("connected") && b.hasAttribute("connected"));
  message(id("room"), "1");
  assert.deepEqual([turbo.from(a), turbo.from(b)], [["1"], ["1"]]);

  page.remove(a);
  assert.equal(a.hasAttribute("connected"), false);
  message(id("room"), "2");
  assert.deepEqual([turbo.from(a), turbo.from(b)], [["1"], ["1", "2"]], "a removed element stops receiving at once");
  t.mock.timers.tick(1000);
  assert.deepEqual(sent(), [], "the stream stays open for the other element");

  page.remove(b);
  t.mock.timers.tick(300);
  assert.deepEqual(sent(), [unsubscribe(id("room"))], "closed when its last element has gone");
});

test("an element removed while a message is handed out does not get it", (t) => {
  const { page, turbo } = started(t);
  const a = page.add(page.source("room"));
  const b = page.add(page.source("room"));
  confirm(id("room"));
  a.addEventListener("message", () => page.remove(b));
  message(id("room"), "1");
  assert.deepEqual([turbo.from(a), turbo.from(b)], [["1"], []]);
});

test("a subscription without elements is closed after 300 ms, and kept by an element that comes back", (t) => {
  const { page, turbo } = started(t);
  page.remove(page.add(page.source("room")));
  confirm(id("room"));
  sent();
  t.mock.timers.tick(299);
  const next = page.add(page.source("room"));
  assert.equal(next.hasAttribute("connected"), true, "connected at once: the subscription is confirmed");
  t.mock.timers.tick(1000);
  assert.deepEqual(sent(), [], "no unsubscribe, no second subscribe");
  message(id("room"), "still here");
  assert.deepEqual(turbo.from(next), ["still here"]);

  page.remove(next);
  t.mock.timers.tick(299);
  assert.deepEqual(sent(), []);
  t.mock.timers.tick(1);
  assert.deepEqual(sent(), [unsubscribe(id("room"))]);
  page.add(page.source("room"));
  assert.deepEqual(sent(), [subscribe(id("room"))], "after the close, a new subscription");
});

test("closeDelay sets the wait; 0 or false closes at once", (t) => {
  for (const [closeDelay, wait] of [
    [1000, 1000],
    [0, 0],
    [false, 0],
  ] as const) {
    FakeSocket.reset();
    t.mock.timers.reset();
    const { page } = started(t, { closeDelay });
    page.remove(page.add(page.source("room")));
    assert.deepEqual(sent().slice(1), wait ? [] : [unsubscribe(id("room"))], `closeDelay: ${closeDelay}`);
    if (!wait) continue;
    t.mock.timers.tick(wait - 1);
    assert.deepEqual(sent(), []);
    t.mock.timers.tick(1);
    assert.deepEqual(sent(), [unsubscribe(id("room"))]);
  }
});

test("elements in a Turbo preview do not subscribe, and a subscription waits for the page the preview stands for", (t) => {
  const { page, turbo } = started(t);
  const old = page.add(page.source("room"));
  confirm(id("room"));
  sent();

  // A visit: the preview replaces the page, and is shown longer than the close delay.
  page.preview(true);
  page.remove(old);
  const shown = page.add(page.source("room"));
  page.add(page.source("other"));
  t.mock.timers.tick(1000);
  assert.deepEqual(sent(), [], "neither subscribed nor closed while the preview is shown");
  assert.equal(shown.hasAttribute("connected"), false);

  // The fresh page replaces the preview.
  page.preview(false);
  page.remove(shown);
  const fresh = page.add(page.source("room"));
  assert.equal(fresh.hasAttribute("connected"), true);
  message(id("room"), "fresh");
  assert.deepEqual([turbo.from(shown), turbo.from(fresh)], [[], ["fresh"]]);
  t.mock.timers.tick(1000);
  assert.deepEqual(sent(), []);
});

test("a subscription the next page does not have closes once the preview has ended", (t) => {
  const { page } = started(t);
  const old = page.add(page.source("room"));
  sent();
  page.preview(true);
  page.remove(old);
  t.mock.timers.tick(900);
  page.preview(false);
  assert.deepEqual(sent(), []);
  t.mock.timers.tick(300);
  assert.deepEqual(sent(), [unsubscribe(id("room"))]);
});

test("a change of signed-stream-name or channel subscribes again", (t) => {
  const { page, turbo } = started(t, { closeDelay: false });
  const el = page.add(page.source("one"));
  confirm(id("one"));
  sent();

  el.setAttribute("signed-stream-name", "one");
  assert.deepEqual(sent(), [], "the same value changes nothing");

  el.setAttribute("signed-stream-name", "two");
  assert.deepEqual(sent(), [subscribe(id("two")), unsubscribe(id("one"))]);
  assert.equal(el.hasAttribute("connected"), false, "not connected until the new subscription is");
  message(id("one"), "old");
  confirm(id("two"));
  message(id("two"), "new");
  assert.equal(el.hasAttribute("connected"), true);
  assert.deepEqual(turbo.from(el), ["new"]);

  el.setAttribute("channel", "RoomChannel");
  const room = '{"channel":"RoomChannel","signed_stream_name":"two"}';
  assert.deepEqual(sent(), [subscribe(room), unsubscribe(id("two"))]);
});

test("attributes set before the element is in the page do not subscribe it", (t) => {
  const { page } = started(t);
  const el = page.source("room");
  el.setAttribute("signed-stream-name", "other");
  assert.deepEqual(sent(), []);
  page.add(el);
  assert.deepEqual(sent(), [subscribe(id("other"))]);
  page.remove(el);
  el.setAttribute("signed-stream-name", "third");
  t.mock.timers.tick(300);
  assert.deepEqual(sent(), [unsubscribe(id("other"))], "nor once it has left");
});

test("Turbo's requests carry the session id as X-Socket-ID, read at each request", (t) => {
  const { page } = started(t);
  assert.deepEqual(page.turboRequest({ Accept: "text/html" }), { Accept: "text/html", "X-Socket-ID": "sid-1" });
  FakeSocket.last.drop();
  t.mock.timers.tick(100);
  FakeSocket.last.welcome("sid-2");
  assert.deepEqual(page.turboRequest(), { "X-Socket-ID": "sid-2" });
});

test("no session id header while the client has no session id", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = installPage();
  startTurboStreams(createClient("ws://cable.test/cable", { WebSocket: FakeSocket }));
  assert.deepEqual(page.turboRequest(), {});
});

test("sessionHeader names another header, or false sends none", (t) => {
  const { page } = started(t, { sessionHeader: "X-Cable-Session" });
  assert.deepEqual(page.turboRequest(), { "X-Cable-Session": "sid-1" });
  FakeSocket.reset();
  t.mock.timers.reset();
  const off = started(t, { sessionHeader: false });
  assert.deepEqual(off.page.turboRequest(), {});
});

test("set up after turbo-rails defined the element: a clear error", () => {
  installPage();
  customElements.define("turbo-cable-stream-source", class extends FakeElement {} as any);
  const client = createClient("ws://cable.test/cable", { WebSocket: FakeSocket, autoConnect: false });
  assert.throws(
    () => startTurboStreams(client),
    (error: Error) =>
      error.message ===
      "startTurboStreams: <turbo-cable-stream-source> is already defined, most likely by @hotwired/turbo-rails; " +
        "call startTurboStreams() in a module imported before @hotwired/turbo-rails",
  );
});

test("set up twice: harmless with the same client, an error with another", (t) => {
  const { page, client } = started(t);
  startTurboStreams(client);
  assert.deepEqual(page.turboRequest(), { "X-Socket-ID": "sid-1" });
  page.add(page.source("room"));
  assert.deepEqual(sent(), [subscribe(id("room"))]);
  const other = createClient("ws://cable.test/cable", { WebSocket: FakeSocket, autoConnect: false });
  assert.throws(() => startTurboStreams(other), /Turbo Streams already run on another client/);
});
