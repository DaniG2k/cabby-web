import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

import { SKIP, startServer, waitFor, type Server } from "./server.ts";

// The one-file build that pages import from a URL or pin in an import map.
const FILE = new URL("../../dist/cabby-web.min.js", import.meta.url);
const PACKAGE = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));

describe("the single-file build", { skip: SKIP }, () => {
  let server: Server;

  before(async () => {
    server = await startServer(["--public"]);
  });
  after(async () => {
    await server?.stop();
  });

  test("is one self-contained module with a license banner", () => {
    assert.ok(existsSync(FILE), "dist/cabby-web.min.js is missing: run npm run build");
    const source = readFileSync(FILE, "utf8");
    assert.match(source, new RegExp(`^/\\*! @cabby/web ${PACKAGE.version.replace(/\./g, "\\.")} \\| MIT License`));
    assert.doesNotMatch(source, /\bfrom\s*["']\.|\bimport\s*\(/, "imports nothing");
  });

  test("is exported by the package next to the main entry point", () => {
    assert.deepEqual(PACKAGE.exports["./cabby-web.min.js"], {
      types: "./dist/index.d.ts",
      import: "./dist/cabby-web.min.js",
    });
  });

  test("connects and receives a broadcast", async () => {
    const { createClient } = await import(FILE.href);
    const client = createClient(server.url);
    const room = client.stream("single-file");
    const got: unknown[] = [];
    room.on("message", (data: unknown) => got.push(data));
    await room.ready();
    await server.broadcast("single-file", { ok: true });
    await waitFor(() => got.length === 1, "the broadcast");
    assert.deepEqual(got, [{ ok: true }]);
    client.close();
  });
});
