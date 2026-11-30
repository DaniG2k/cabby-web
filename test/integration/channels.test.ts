import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";

import { createClient, type Client } from "../../src/index.ts";
import { SKIP, nextSecond, startServer, waitFor, type Server } from "./server.ts";

type Call = { path: string; body: Record<string, any> };

// A stand-in for an application behind Cabby's HTTP RPC: it accepts every connection,
// confirms ChatChannel subscriptions (rejecting room 0), echoes performed actions, and fails
// the first subscribe to room "flaky" with a 503.
function application(calls: Call[]): Promise<HttpServer> {
  let failed = false;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      const path = req.url ?? "";
      calls.push({ path, body });
      const sid = String(req.headers["x-cabby-meta-sid"] ?? "");
      let answer: object;
      if (path.endsWith("/connect")) {
        answer = {
          status: 1,
          identifiers: JSON.stringify({ user: "1" }),
          transmissions: [JSON.stringify({ type: "welcome", sid })],
          error_msg: "",
        };
      } else if (path.endsWith("/command")) {
        const id = String(body.identifier);
        const params = JSON.parse(id);
        if (body.command === "subscribe" && params.room === "flaky" && !failed) {
          failed = true;
          res.writeHead(503);
          res.end();
          return;
        }
        if (body.command === "subscribe" && params.room === 0) {
          answer = { status: 2, transmissions: [JSON.stringify({ type: "reject_subscription", identifier: id })] };
        } else if (body.command === "subscribe") {
          answer = {
            status: 1,
            streams: [`chat_${params.room}`],
            transmissions: [JSON.stringify({ type: "confirm_subscription", identifier: id })],
          };
        } else if (body.command === "message") {
          answer = {
            status: 1,
            transmissions: [JSON.stringify({ identifier: id, message: { echo: JSON.parse(body.data) } })],
          };
        } else {
          answer = { status: 1, stop_streams: true };
        }
      } else {
        answer = { status: 1 };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(answer));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

describe("channels of an application (HTTP RPC)", { skip: SKIP }, () => {
  let server: Server;
  let app: HttpServer;
  const calls: Call[] = [];
  const clients: Client[] = [];

  before(async () => {
    app = await application(calls);
    const port = (app.address() as AddressInfo).port;
    server = await startServer([`--rpc_host=http://127.0.0.1:${port}/_rpc`, "--broker=memory"]);
  });
  after(async () => {
    for (const c of clients) c.close();
    await server?.stop();
    app?.close();
  });

  test("subscribes with params, performs an action and receives broadcasts", async () => {
    const c = createClient(server.url);
    clients.push(c);
    const chat = c.channel("ChatChannel", { room: 7 });
    const got: unknown[] = [];
    chat.on("message", (data) => got.push(data));
    await chat.ready();
    assert.ok(c.sessionId, "the application's welcome carried the session id");

    assert.equal(chat.perform("speak", { text: "hi" }), true);
    await waitFor(() => got.length === 1, "the echo");
    assert.deepEqual(got, [{ echo: { text: "hi", action: "speak" } }]);
    const message = calls.find((call) => call.body.command === "message");
    assert.equal(message?.body.identifier, '{"channel":"ChatChannel","room":7}');
    assert.equal(message?.body.data, '{"text":"hi","action":"speak"}');

    await server.broadcast("chat_7", { text: "from the app" });
    await waitFor(() => got.length === 2, "the broadcast");
    assert.deepEqual(got[1], { text: "from the app" });
  });

  test("a first subscribe with since gets the broadcasts to the channel's streams since then", async () => {
    await server.broadcast("chat_8", { text: "before" });
    const since = await nextSecond();
    await server.broadcast("chat_8", { text: "missed" });
    const c = createClient(server.url);
    clients.push(c);
    const chat = c.channel("ChatChannel", { room: 8 }, { since });
    const got: unknown[] = [];
    const history: unknown[] = [];
    chat.on("message", (data) => got.push(data));
    chat.on("history", (e) => history.push(e));
    await waitFor(() => history.length === 1, "the history answer");
    assert.deepEqual(history, [{ ok: true, initial: true }]);
    assert.deepEqual(got, [{ text: "missed" }]);
    const subscribe = calls.find((call) => call.body.command === "subscribe" && call.body.identifier.includes('"room":8'));
    assert.equal(subscribe?.body.identifier, '{"channel":"ChatChannel","room":8}', "since is not a param");
  });

  test("a subscribe the application fails to handle is sent again, and confirmed", async () => {
    const c = createClient(server.url);
    clients.push(c);
    const chat = c.channel("ChatChannel", { room: "flaky" });
    await chat.ready(); // the server answers nothing to the first subscribe; the second is confirmed
    const subscribes = calls.filter((call) => call.body.command === "subscribe" && call.body.identifier === chat.identifier);
    assert.equal(subscribes.length, 2);
  });

  test("a subscription the application rejects is rejected", async () => {
    const c = createClient(server.url);
    clients.push(c);
    const chat = c.channel("ChatChannel", { room: 0 });
    await assert.rejects(chat.ready(), /rejected/);
  });
});
