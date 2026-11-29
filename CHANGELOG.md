# Changelog

## 0.1.0 (2026-11-29)

The first release: a browser connects to Cabby and keeps its messages across short disconnects.

- `createClient(url, options)`, on Action Cable's extended JSON protocol
  (`actioncable-v1-ext-json`).
- Reconnection with exponential backoff and jitter; a server `disconnect` with
  `reconnect: false` is honored; a connection that misses pings is replaced.
- Session recovery: the previous session id goes as `?sid=`; a restored session asks for the
  missed messages with `history`, one that is not restored subscribes again with them. Messages
  are delivered once and in stream order; `restored` and the `history` event say what happened.
  A history request that gets no answer within `historyTimeout` (5 s) stops holding messages and
  is asked again on the next reconnect.
- Public streams, signed streams and Turbo signed stream names; channels with params and
  `perform`.
- Whispers, and presence: `join`, `leave`, `info` and join/leave events, joined again after a
  reconnect.
- JWT as the `cabby-token.<jwt>` subprotocol; a token function gives a new token for each
  connection and after `token_expired`.
- ES modules with type declarations, no runtime dependencies; the `WebSocket` option for
  runtimes without a global one.
