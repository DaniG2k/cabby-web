import { test } from "node:test";
import assert from "node:assert/strict";

import { tokenFromPage } from "../../src/index.ts";

// A stand-in for the browser's DOMParser: enough to find <meta name content> in a page.
class FakeDOMParser {
  parseFromString(html: string) {
    return {
      querySelector(selector: string) {
        const name = /name="([^"]+)"/.exec(selector)?.[1];
        const tag = html.match(/<meta [^>]*>/g)?.find((m) => m.includes(`name="${name}"`));
        const content = tag && /content="([^"]*)"/.exec(tag)?.[1];
        return content === undefined ? null : { content: content.replaceAll("&amp;", "&") };
      },
    };
  }
}

function page(t: { after(fn: () => void): void }, html: string, status = 200) {
  const g = globalThis as Record<string, unknown>;
  const saved = { fetch: g.fetch, DOMParser: g.DOMParser, location: g.location };
  const requests: { url: string; init: RequestInit | undefined }[] = [];
  g.fetch = async (url: string, init?: RequestInit) => {
    requests.push({ url, init });
    return new Response(html, { status });
  };
  g.DOMParser = FakeDOMParser;
  g.location = { href: "https://app.test/rooms/1" };
  t.after(() => Object.assign(g, saved));
  return requests;
}

test("tokenFromPage loads the current page again and reads its cabby-token meta tag", async (t) => {
  const requests = page(t, '<head><meta name="cabby-token" content="t.from.meta"></head>');
  assert.equal(await tokenFromPage()(), "t.from.meta");
  assert.equal(requests[0]?.url, "https://app.test/rooms/1");
  assert.equal(requests[0]?.init?.credentials, "same-origin");
  assert.equal(requests[0]?.init?.cache, "no-store", "a cached page would hold the old token");
});

test("tokenFromPage reads the token from the action-cable-url meta tag's query", async (t) => {
  page(t, '<meta name="action-cable-url" content="/cable?tenant=acme&amp;jid=t.in.url">');
  assert.equal(await tokenFromPage()(), "t.in.url");
  page(t, '<meta name="action-cable-url" content="wss://cable.test/cable?token=t.renamed">');
  assert.equal(await tokenFromPage({ param: "token" })(), "t.renamed");
});

test("tokenFromPage loads the page it is given, and fails on an error status", async (t) => {
  const requests = page(t, "gone", 500);
  await assert.rejects(tokenFromPage({ url: "/token-page" })(), /500/);
  assert.equal(requests[0]?.url, "/token-page");
});

test("tokenFromPage gives no token for a page without one", async (t) => {
  page(t, "<head></head>");
  assert.equal(await tokenFromPage()(), undefined);
});
