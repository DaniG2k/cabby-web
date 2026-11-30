# @cabby/web

The browser client for [Cabby](https://github.com/DaniG2k/cabby), the real-time server. No
dependencies, about 3.8 KB minified and gzipped. Missed messages come back after a short
disconnect; signed streams, whispers and presence work out of the box, and so do Rails'
`turbo_stream_from` tags with [`@cabby/web/turbo`](#turbo-streams).

## Install

The package is not on the npm registry, so `npm install @cabby/web` will not find it. Install it
from GitHub, or from the file attached to a release; either way it is imported as `@cabby/web`.

```sh
npm install github:DaniG2k/cabby-web#v0.2.0
npm install https://github.com/DaniG2k/cabby-web/releases/download/v0.2.0/cabby-web-0.2.0.tgz
```

Installing from GitHub builds the package on your machine (npm fetches its build tools for that
step only); the release file is already built. Rails apps on
[cabby-rails](https://github.com/DaniG2k/cabby-rails) with import maps get the client from the
gem and need neither.

### Without a bundler

Each release also carries `cabby-web.min.js`, the whole client in one ES module (`dist/` after a
build). Serve it from your site and import it, directly or through an import map:

```html
<script type="importmap">
  { "imports": { "@cabby/web": "/js/cabby-web.min.js" } }
</script>
<script type="module">
  import { createClient } from "@cabby/web";
  const room = createClient("/cable").stream("room-1");
  room.on("message", (data) => console.log(data));
</script>
```

Copy the file to your own site rather than linking the release: GitHub serves release files as
downloads, not as JavaScript.

## Quick start

```js
import { createClient } from "@cabby/web";

const cabby = createClient("wss://cable.example.com/cable");
const room = cabby.stream("room-1");
room.on("message", (data) => console.log(data));
```

A channel of your app, an action, a whisper and presence:

```js
const chat = cabby.channel("ChatChannel", { room: 1 });
await chat.ready();
chat.perform("speak", { text: "hi" });

const room = cabby.signedStream(signedName); // from Cabby.sign_stream in cabby-rails
room.whisper({ typing: true });
room.presence.join(user.id, { name: user.name });
room.on("presence", ({ type, id }) => console.log(type, id)); // "join" or "leave"
const { total, records } = await room.presence.info();
```

## API

`createClient(url, options)` returns a client and connects it. A relative URL (`"/cable"`)
resolves against the page.

| Option | Default | |
|---|---|---|
| `token` | none | A JWT, or a function returning one (or a promise), called before each connection attempt |
| `refreshToken` | none | A function returning a new JWT (or a promise), called after the server answers `token_expired`; that token is used from then on |
| `reconnect` | `{ minDelay: 500, maxDelay: 10000 }` | Retry delays in ms, doubling with jitter; `false` to stay disconnected |
| `pingInterval` | `3000` | The server's `--ping_interval`, in ms |
| `missedPings` | `2` | Pings that may go missing before the connection counts as dead and is replaced |
| `historyTimeout` | `5000` | How long a subscription waits for the answer to a history request, in ms |
| `WebSocket` | the global one | A WebSocket implementation, for runtimes without a global |
| `autoConnect` | `true` | `false` waits for `connect()` |

Client:

- `stream(name)`, `signedStream(signedName)`, `turboStream(signedName)`,
  `channel(name, params)`: a subscription (the same identifier gives the same one).
- `connect()`, `close()`; `state` (`idle`, `connecting`, `connected`, `closed`), `sessionId`,
  `restored`.
- `on("connect", ({ restored, reconnected }) => ...)`,
  `on("disconnect", ({ reason, willReconnect }) => ...)`. `on` returns a function that removes
  the listener.

Subscription:

- `ready()`: resolves when the server confirms, rejects when it refuses.
- `perform(action, data)`, `whisper(data)`: `false` when not subscribed (nothing is sent).
- `presence.join(id, info)`, `presence.leave()`, `presence.info()`.
- `unsubscribe()`; `state` (`pending`, `subscribed`, `rejected`, `closed`), `identifier`.
- Events: `message` `(data, { stream, epoch, offset })`, `subscribe` `({ restored })`,
  `reject`, `presence` `({ type, id, info })`, `history` `({ ok })`.

Also exported: `tokenFromPage(options)`, a ready-made `refreshToken` (see [Tokens](#tokens)).
From `@cabby/web/turbo`: `startTurboStreams(client, options)` (see [Turbo Streams](#turbo-streams)).

## Tokens

The token goes to the server as the WebSocket subprotocol `cabby-token.<jwt>`; a token already in
the URL's query (`?jid=`) works too, and the subprotocol one wins when both are there. When the
server answers `token_expired`, a client with `refreshToken` (or a token function) reconnects with
a new token; any other `reconnect: false` from the server stops the client. A `refreshToken` that
fails is asked again after the reconnect delay; one that gives no token lets the client connect
without one (the server then asks the app, if it can).

`tokenFromPage()` loads the current page again in the background (with its cookies, and not from
the cache) and reads the new token from its `<meta name="cabby-token">`, else from the `jid`
query parameter of its `<meta name="action-cable-url">`, the tags `cabby_token_meta_tag` and
`action_cable_with_jwt_meta_tag` render in cabby-rails:

```js
import { createClient, tokenFromPage } from "@cabby/web";

const url = document.querySelector('meta[name="action-cable-url"]').content; // the token is in it
const cabby = createClient(url, { refreshToken: tokenFromPage() });

// or with the token in a meta tag of its own
const token = document.querySelector('meta[name="cabby-token"]').content;
createClient("wss://cable.example.com/cable", { token, refreshToken: tokenFromPage() });
```

Options: `url` (the page to load, default the current one) and `param` (the query parameter,
default `jid`, cabby-rails' `jwt_param`).

## Sending the session id with requests

`sessionId` is the id the server skips when a broadcast says `exclude_socket`. Send it as
`X-Socket-ID` with the app's own requests, and cabby-rails' `to_others: true` leaves this client
out of the broadcasts that request makes. It is set once the client is connected, and can change
after a reconnect, so read it for each request:

```js
fetch("/messages", { method: "POST", headers: { "X-Socket-ID": cabby.sessionId ?? "" }, body });
```

[`startTurboStreams`](#turbo-streams) adds it to Turbo's requests (links, forms). Without it:

```js
document.addEventListener("turbo:before-fetch-request", (event) => {
  if (cabby.sessionId) event.detail.fetchOptions.headers["X-Socket-ID"] = cabby.sessionId;
});
```

The id names this client's connection, so what is skipped is this client's own subscriptions:
its streams and channels, and the `turbo_stream_from` tags once `startTurboStreams` runs them on
this client. Without it, those tags subscribe through Turbo's own connection, which has no id to
send: a broadcast to them still reaches the page that made the request.

## Turbo Streams

`startTurboStreams(client, options)`, from `@cabby/web/turbo`, runs the
`<turbo-cable-stream-source>` elements that `turbo_stream_from` renders on the client, in place
of Turbo's own Action Cable connection: one connection for the page, Turbo Stream actions missed
during a disconnect applied after the reconnect, and the session id on Turbo's requests, so a
broadcast `to_others` leaves the page that made the request out. About 1.1 KB minified and
gzipped, on top of the client.

It must run before `@hotwired/turbo-rails` is evaluated, so call it in a module of its own and
import that module first: imports run before the code of the module that imports them, so a call
next to `import "@hotwired/turbo-rails"` comes too late. turbo-rails then keeps this element and
opens no connection; everything else it does stays.

```js
// cabby.js
import { createClient } from "@cabby/web";
import { startTurboStreams } from "@cabby/web/turbo";

export const cabby = createClient("/cable");
startTurboStreams(cabby);

// application.js
import "./cabby.js"; // first
import "@hotwired/turbo-rails";
```

With an import map, pin `@cabby/web/turbo` to `cabby-web-turbo.min.js` (attached to each release,
`dist/` after a build) next to `cabby-web.min.js`, and the setup module too:

```html
<script type="importmap">
  {
    "imports": {
      "@hotwired/turbo-rails": "/js/turbo.min.js",
      "@cabby/web": "/js/cabby-web.min.js",
      "@cabby/web/turbo": "/js/cabby-web-turbo.min.js",
      "cabby": "/js/cabby.js",
      "application": "/js/application.js"
    }
  }
</script>
<script type="module">import "application";</script>
```

with `import "cabby";` as the first line of `application.js`.

| Option | Default | |
|---|---|---|
| `closeDelay` | `300` | How long, in ms, a subscription stays open after its last element has gone; an element for the same stream on the next page (a Turbo Drive visit) keeps it. `0` or `false` closes it at once |
| `sessionHeader` | `"X-Socket-ID"` | The header that carries `sessionId` on Turbo's requests; `false` sends none |

The element takes what turbo-rails' does: `channel`, `signed-stream-name` (a change subscribes
again), and `data-*` attributes as snake_case params; it has `connected` while its subscription
is confirmed, and hands each message to Turbo as a `message` event. Elements for the same stream
share one subscription. Elements in a Turbo preview (a cached page shown while the fresh one
loads) do not subscribe, and a subscription waiting out its `closeDelay` stays open while a
preview is shown: the fresh page decides.

Called after turbo-rails has defined the element, `startTurboStreams` throws
`<turbo-cable-stream-source> is already defined, most likely by @hotwired/turbo-rails; call
startTurboStreams() in a module imported before @hotwired/turbo-rails`. Called again with the
same client it does nothing; with another client it throws.

## Recovery

The client remembers the session id from the server's welcome and the stream position
(`stream`, `epoch`, `offset`) of each message. On reconnect it sends the session id as `?sid=`:

- Session restored: the server keeps the subscriptions; the client asks each one for the
  messages after its last position.
- Not restored: the client subscribes again with the same history request.

A stream the client has a position for is asked from that position (its highest offset, but
see below for a request that got no answer); the server uses `since` (the time of the last
server ping, in seconds) only for streams the client has received nothing from, so a message is
not delivered twice. Being in whole seconds, `since` can also bring messages published up to a
second before the subscription began. Missed messages are delivered in stream order; `history`
reports `{ ok: false }` when the server could not send them, or did not answer within
`historyTimeout`. The held messages are then delivered as they arrived and, until an answer
comes, each reconnect asks again from the same point (the same `since` and stream positions),
as it does when the connection drops during the wait. The answer brings the missed messages and
those delivered meanwhile, which are dropped as repeats. An answer that comes after the timeout
is used the same way, without a second `history` event.

Each message is delivered once. Two broadcasts published at the same moment can reach a client
out of offset order: the later of the two to arrive is delivered when it arrives, and only a
real repeat is dropped. The client tells them apart by the offsets it delivered lately, up to
128 behind the stream's highest and, while a history request waits for its answer, by the
offsets it skipped (up to 128 runs of them per stream), so a missed message is delivered however
many newer ones came first.

Restored sessions and history need a broker on the server (`--broker=memory` or
`--presets=broker`, or the Redis, NATS, SQLite or PostgreSQL broker); without one the
subscriptions still come back.

## Server flags

| Feature | Cabby flags |
|---|---|
| `stream(name)` | `--public_streams` (or `--public`) |
| `signedStream(name)` | `--streams_secret` (or `--secret`) |
| `turboStream(name)`, `startTurboStreams` | `--turbo_streams`, with `--turbo_streams_secret`, `--streams_secret` or `--secret` |
| Whispers | on for public streams; `--streams_whisper` for signed ones |
| Presence, history, restored sessions | a broker, e.g. `--broker=memory` |
| JWT | `--jwt_secret` (`--enforce_jwt` to require it) |

## Not supported yet

- Durable Streams over HTTP
- the SSE fallback
- the Pusher protocol
- msgpack and protobuf encodings

## Compatibility

Cabby 0.5.5 or later (tested with 0.5.5); `@cabby/web/turbo` was tested with Cabby 0.5.9 and
turbo-rails 2.0.23 (Turbo 8.0.23). Current browsers. The package targets Node 22 or later
(global `WebSocket`) and was tested on Node 25.8.1; other runtimes work with the `WebSocket`
option. The server also works with `@rails/actioncable` and `@anycable/web`.

## Development

```sh
npm install
npm run typecheck
npm test                                        # unit tests, scripted socket
CABBY_BIN=/path/to/cabby npm run test:integration
npm run build && npm run size && npm run smoke
```

`npm run build` writes `dist/`: the ES modules with their type declarations, and
`dist/cabby-web.min.js` and `dist/cabby-web-turbo.min.js`. Releases are described in [RELEASING.md](RELEASING.md).

The integration tests start the `cabby` binary that `CABBY_BIN` names, or the one on the `PATH`,
and are skipped without one. The tests run the TypeScript sources directly through Node's type
stripping; they were run on Node 25.8.1.

## License

MIT
