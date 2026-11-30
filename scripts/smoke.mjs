// Loads the published entry points by the package name, as an application would,
// and, when a cabby server is available (CABBY_BIN), receives one broadcast with the client.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import * as web from "@cabby/web";
import * as turbo from "@cabby/web/turbo";

for (const [name, module, expected] of [
  ["@cabby/web", web, "createClient"],
  ["@cabby/web/turbo", turbo, "startTurboStreams"],
]) {
  console.log(`${name} exports: ${Object.keys(module).sort().join(", ")}`);
  if (typeof module[expected] !== "function") throw new Error(`${expected} is missing`);
}

const bin = process.env.CABBY_BIN;
if (!bin) {
  console.log("CABBY_BIN is not set: skipping the round trip");
  process.exit(0);
}

const freePort = () =>
  new Promise((resolve) => {
    const srv = createServer().listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
const [port, broadcastPort] = [await freePort(), await freePort()];
const server = spawn(bin, [
  `--port=${port}`,
  "--host=127.0.0.1",
  `--http_broadcast_port=${broadcastPort}`,
  "--public",
  "--ignore-config-path",
  "--log_level=warn",
]);
try {
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break;
    } catch {}
    if (i > 100) throw new Error("cabby did not start");
    await new Promise((r) => setTimeout(r, 50));
  }

  const client = web.createClient(`ws://127.0.0.1:${port}/cable`);
  const room = client.stream("smoke");
  const received = new Promise((resolve) => room.on("message", resolve));
  await room.ready();
  await fetch(`http://127.0.0.1:${broadcastPort}/_broadcast`, {
    method: "POST",
    body: JSON.stringify({ stream: "smoke", data: JSON.stringify({ ok: true }) }),
  });
  console.log("received:", JSON.stringify(await received), "session:", client.sessionId);
  client.close();
} finally {
  server.kill();
}
