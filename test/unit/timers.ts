// Mocked time for the unit tests. A test file calls useMockedTime() once: in each of its tests
// setTimeout and Date are mocked (the clock starts at T0) and the pending timers are counted;
// when the test ends, the clients it made with testClient() are closed and no timer may be left.
// No unit test runs on real timers, so a timer that is never stopped fails a test instead of
// keeping the run alive.

import { afterEach, beforeEach, type TestContext } from "node:test";
import assert from "node:assert/strict";

import { createClient, type Client, type ClientOptions } from "../../src/index.ts";
import { FakeSocket } from "./fake-socket.ts";

/** Where the mocked clock starts, in ms. */
export const T0 = 1_700_000_000_000;

const pending = new Set<unknown>();
const clients: Client[] = [];

export function useMockedTime(): void {
  // A hook at the top of a file runs with the context of each test.
  beforeEach((context) => {
    const { mock } = context as TestContext;
    FakeSocket.reset();
    pending.clear();
    clients.length = 0;
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
    const { setTimeout: set, clearTimeout: clear } = globalThis;
    mock.method(globalThis, "setTimeout", (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const timer = set(
        (...a: unknown[]) => {
          pending.delete(timer);
          callback(...a);
        },
        ms,
        ...args,
      );
      pending.add(timer);
      return timer;
    });
    mock.method(globalThis, "clearTimeout", (timer: unknown) => {
      pending.delete(timer);
      clear(timer as Parameters<typeof clear>[0]);
    });
  });

  afterEach(() => {
    for (const client of clients) client.close();
    assert.equal(pending.size, 0, `timers still pending once the test's clients are closed: ${pending.size}`);
  });
}

/** A client on the scripted socket (FakeSocket), closed when the test ends. */
export function testClient(options: ClientOptions = {}, url = "ws://cable.test/cable"): Client {
  const client = createClient(url, { WebSocket: FakeSocket, ...options });
  clients.push(client);
  return client;
}

/** How many timers are pending. */
export function pendingTimers(): number {
  return pending.size;
}
