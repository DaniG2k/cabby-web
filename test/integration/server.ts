// Starts a real Cabby server for the integration tests. The binary comes from
// CABBY_BIN or from a `cabby` on the PATH; without one the tests are skipped.

import { spawn, type ChildProcess } from "node:child_process";
import { createHmac } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { createServer } from "node:net";
import { delimiter, join } from "node:path";

export function findServer(): string | undefined {
  const fromEnv = process.env.CABBY_BIN;
  if (fromEnv) return fromEnv;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const candidate = join(dir, "cabby");
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // not here
    }
  }
  return undefined;
}

export const SERVER = findServer();
export const SKIP = SERVER ? false : "no cabby server: set CABBY_BIN or put cabby on the PATH";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      const port = typeof address === "object" && address ? address.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

export interface Server {
  url: string;
  broadcast(stream: string, data: unknown, meta?: object): Promise<void>;
  command(command: string, payload: unknown): Promise<void>;
  stop(): Promise<void>;
  log(): string;
}

export async function startServer(args: string[]): Promise<Server> {
  if (!SERVER) throw new Error("no cabby server");
  const port = await freePort();
  const broadcastPort = await freePort();
  const child: ChildProcess = spawn(
    SERVER,
    [
      `--port=${port}`,
      "--host=127.0.0.1",
      `--http_broadcast_port=${broadcastPort}`,
      "--ignore-config-path",
      "--log_level=warn",
      ...args,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  child.stdout?.on("data", (d) => (output += d));
  child.stderr?.on("data", (d) => (output += d));

  const deadline = Date.now() + 10_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`cabby exited early:\n${output}`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) throw new Error(`cabby did not start:\n${output}`);
    await sleep(50);
  }

  const post = async (body: unknown) => {
    const res = await fetch(`http://127.0.0.1:${broadcastPort}/_broadcast`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.status !== 201) throw new Error(`broadcast answered ${res.status}`);
  };

  return {
    url: `ws://127.0.0.1:${port}/cable`,
    broadcast: (stream, data, meta) => post({ stream, data: JSON.stringify(data), meta }),
    command: (command, payload) => post({ command, payload }),
    log: () => output,
    stop: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once("exit", () => resolve());
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 3000).unref();
      }),
  };
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Waits for the next second of the clock and returns it, in unix seconds (the unit of since). */
export async function nextSecond(): Promise<number> {
  await sleep(1020 - (Date.now() % 1000));
  return Math.floor(Date.now() / 1000);
}

export async function waitFor(check: () => boolean, what: string, timeout = 5000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

// A WebSocket the tests can cut and keep offline, to stand in for a lost network.
export function gate() {
  const sockets: WebSocket[] = [];
  let offline = false;
  let losing: (() => void) | undefined;
  class GatedWebSocket extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(offline ? "ws://127.0.0.1:1/cable" : url, protocols);
      sockets.push(this);
    }

    override get onmessage() {
      return super.onmessage;
    }

    override set onmessage(handler) {
      super.onmessage =
        handler &&
        ((event: MessageEvent) => {
          const frame = JSON.parse(String(event.data));
          const answer = frame.type === "confirm_history" || (frame.type === undefined && "message" in frame);
          if (!losing || !answer) return handler.call(this, event);
          if (frame.type === "confirm_history") {
            losing();
            losing = undefined;
          }
        });
    }
  }
  return {
    WebSocket: GatedWebSocket,
    sockets,
    cut() {
      offline = true;
      sockets.at(-1)?.close();
    },
    restore() {
      offline = false;
    },
    /**
     * Loses the next answer to a history request: its messages and its confirm_history never
     * reach the client, as when a connection fails before they arrive. Resolves once it is lost.
     */
    loseHistoryAnswer(): Promise<void> {
      return new Promise((resolve) => (losing = resolve));
    },
  };
}

export function signStream(name: string, secret: string): string {
  const data = Buffer.from(JSON.stringify(name)).toString("base64");
  return `${data}--${createHmac("sha256", secret).update(data).digest("hex")}`;
}

export function jwt(claims: object, secret: string): string {
  const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const head = `${part({ alg: "HS256", typ: "JWT" })}.${part(claims)}`;
  return `${head}.${createHmac("sha256", secret).update(head).digest("base64url")}`;
}
