import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

import { installPage } from "../unit/fake-dom.ts";
import { SKIP, signStream, startServer, waitFor, type Server } from "./server.ts";

// The one-file builds that pages import from a URL or pin in an import map.
const FILE = new URL("../../dist/cabby-web.min.js", import.meta.url);
const TURBO_FILE = new URL("../../dist/cabby-web-turbo.min.js", import.meta.url);
const PACKAGE = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const SECRET = "single-file-secret";

describe("the single-file builds", { skip: SKIP }, () => {
  let server: Server;

  before(async () => {
    server = await startServer(["--public", "--turbo_streams", `--streams_secret=${SECRET}`]);
  });
  after(async () => {
    await server?.stop();
  });

  for (const [file, name, types] of [
    [FILE, "@cabby/web", "./dist/index.d.ts"],
    [TURBO_FILE, "@cabby/web/turbo", "./dist/turbo.d.ts"],
  ] as const) {
    const base = file.pathname.split("/").at(-1)!;

    test(`${base} is one self-contained module with a license banner`, () => {
      assert.ok(existsSync(file), `dist/${base} is missing: run npm run build`);
      const source = readFileSync(file, "utf8");
      const version = PACKAGE.version.replace(/\./g, "\\.");
      assert.match(source, new RegExp(`^/\\*! ${name} ${version} \\| MIT License`));
      assert.doesNotMatch(source, /\bfrom\s*["']|\bimport\s*\(/, "imports nothing");
    });

    test(`${base} is exported by the package next to the entry points`, () => {
      assert.deepEqual(PACKAGE.exports[`./${base}`], { types, import: `./dist/${base}` });
    });
  }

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

  test("the Turbo file runs Turbo stream sources on the client file", async () => {
    const [{ createClient }, { startTurboStreams }] = await Promise.all([import(FILE.href), import(TURBO_FILE.href)]);
    const page = installPage();
    const client = createClient(server.url);
    startTurboStreams(client);
    const turbo = page.loadTurbo();
    const el = page.add(page.source(signStream("single-file-turbo", SECRET)));
    await waitFor(() => el.hasAttribute("connected"), "connected");
    await server.broadcast("single-file-turbo", "<turbo-stream></turbo-stream>");
    await waitFor(() => turbo.from(el).length === 1, "the broadcast");
    assert.deepEqual(turbo.from(el), ["<turbo-stream></turbo-stream>"]);
    client.close();
  });
});
