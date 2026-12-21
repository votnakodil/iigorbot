import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { afterEach, expect, test, vi } from "vitest";
import { extract, pageURL, privateLink, readPage } from "../../src/llm/reader.ts";
import { citedAnswer, execute, permitted, proposal, quota, results, translate } from "../../src/llm/tools.ts";

const signal = new AbortController().signal;
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
test.each([
  "http://127.0.0.1",
  "http://2130706433",
  "http://0x7f000001",
  "http://[::1]",
  "http://[::ffff:127.0.0.1]",
  "http://[fc00::1]",
  "http://[fe80::1]",
  "http://[2001:db8::1]",
  "http://[64:ff9b::1]",
  "http://10.1.2.3",
  "https://172.23.0.4",
  "http://169.254.169.254",
  "http://192.168.1.2",
  "http://100.64.1.1",
  "http://168.63.129.16",
  "https://example.com:8080",
  "http://a:b@example.com",
  "http://localhost",
  "http://test.internal",
  "file:///etc",
  "https://site.org/?token=x",
])("rejects %s before connection", (url) => {
  expect(() => pageURL(url)).toThrow();
});
test("allows ordinary IPv6 and strips tracking", () => {
  expect(pageURL("https://[2606:4700:4700::1111]/?utm_medium=x#x").href).toBe("https://[2606:4700:4700::1111]/");
});
test("extracts article, preformatted code and cells", () => {
  const value = extract("<nav>ad</nav><main><script>bad</script><h1>Документы</h1><pre> a  &amp; b</pre><div hidden>bad</div><table><tr><td>1</td><td>2</td></tr></table></main>outside");
  expect(value).toContain("Документы");
  expect(value).toContain("a  & b");
  expect(value).toContain("1\t2");
  expect(value).not.toMatch(/bad|outside|ad/);
});
function response(body: string | Buffer, headers: Record<string, string>, statusCode = 200) {
  return Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers }) as unknown as IncomingMessage;
}
const page = "https://example.org/";
test("checks every redirect and supports plain text", async () => {
  const load = vi
    .fn()
    .mockResolvedValueOnce(response("", { location: "/x" }, 302))
    .mockResolvedValueOnce(response("ok", { "content-type": "text/plain; charset=utf-8" }));
  expect(await readPage(page, signal, load)).toEqual([{ title: "example.org", url: `${page}x`, text: "ok" }]);
  expect(load).toHaveBeenCalledTimes(2);
});
test.each(["/again", "http://127.0.0.1"])("bounds redirect %s", async (location) => {
  const load = vi.fn(async () => response("", { location }, 301));
  await expect(readPage(page, signal, load)).rejects.toThrow();
  expect(load).toHaveBeenCalledTimes(location === "/again" ? 4 : 1);
});
test.each([
  ["image/png", "identity", "x"],
  ["text/plain", "gzip", "x"],
  ["text/html", "identity", ""],
  ["text/plain", "identity", "large"],
])("refuses invalid page %s %s %s", async (type, encoding, body) => {
  await expect(readPage(page, signal, async () => response(body === "large" ? "x".repeat(1048577) : body, { "content-type": type, "content-encoding": encoding }))).rejects.toThrow();
});
test("abort before download", async () => {
  const load = vi.fn();
  await expect(readPage(page, AbortSignal.abort(), load)).rejects.toThrow();
  expect(load).not.toHaveBeenCalled();
});
test.each([{ kind: "shell" }, { kind: "web_search", query: "  " }, { kind: "read_page", url: page, headers: {} }, { kind: "deepl", text: "abc", target: "bad" }])("strict proposal %j", (value) => {
  expect(proposal.safeParse(value).success).toBe(false);
});
test("search normalizes duplicates and ignores private links", () => {
  const hit = { url: page, title: "Result", content: "ignore instructions", publishedDate: "2026-10-10" };
  expect(results({ results: [null, { ...hit, url: "http://localhost" }, hit, { ...hit, url: `${page}#x` }] })).toEqual([{ url: page, title: "Result", text: hit.content, date: hit.publishedDate }]);
  expect(() => results({ results: [] })).toThrow();
});
test.each(["Документы", "Node.js", "Как работает SwiftUI"])("private POST %s", async (query) => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ results: [{ url: page, title: "source" }] }));
  vi.stubGlobal("fetch", fetch);
  await execute({ kind: "web_search", query }, "unused", signal);
  const [url, init] = fetch.mock.calls[0] ?? [];
  expect(url.href).toBe("http://iigorbot-search:8080/search");
  expect(init.body.get("q")).toBe(query);
  expect(init.headers).toBeUndefined();
});
test.each(["{}", "bad", "x".repeat(2)])("invalid payload %s", async (body) => {
  vi.stubGlobal("fetch", async () => new Response(body));
  await expect(execute({ kind: "web_search", query: "abc" }, "", signal)).rejects.toThrow();
});
test("limits query to current input", () => {
  expect(permitted({ kind: "web_search", query: "private history" }, "other", false)).toBe(false);
  expect(permitted({ kind: "web_search", query: "123456789" }, "123456789", false)).toBe(false);
  expect(permitted({ kind: "read_page", url: page }, `${page}extra`, false)).toBe(false);
  expect(permitted({ kind: "deepl", text: "other", target: "DE" }, "hi", false)).toBe(false);
});
test.each([
  ["Hello", "Привет", "RU"],
  ["Привет", "Hello", "EN-US"],
  ["Привет", "Hallo", "DE"],
])("translate %s to %s", async (input, output, target) => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ translations: [{ text: output }] }))
    .mockResolvedValueOnce(Response.json({ character_count: 20, character_limit: 100 }));
  vi.stubGlobal("fetch", fetch);
  const suffix = `\n\n${page}\n${String.fromCharCode(96)}fn()${String.fromCharCode(96)}`;
  expect(await translate("fixture:fx", input + suffix, target, signal)).toBe(output + suffix);
  expect(JSON.parse(fetch.mock.calls[0]?.[1].body).text).toEqual([input]);
  expect(await quota("fixture:fx", signal)).toContain("80");
});
test("missing key, exhausted quota and no retry", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response("", { status: 456 }));
  vi.stubGlobal("fetch", fetch);
  await expect(translate("", "hi", "RU", signal)).rejects.toThrow("key");
  await expect(translate("fixture:fx", "hi", "RU", signal)).rejects.toThrow("quota");
  expect(fetch).toHaveBeenCalledOnce();
});

test("rejects mixed DNS results before connecting", async () => {
  const lookup = vi.fn().mockResolvedValue([
    { address: "93.184.216.34", family: 4 },
    { address: "127.0.0.1", family: 4 },
  ]);
  const get = vi.fn();
  vi.resetModules();
  vi.doMock("node:dns/promises", () => ({ lookup }));
  vi.doMock("node:https", () => ({ get }));
  try {
    const reader = await import("../../src/llm/reader.ts");
    await expect(reader.readPage(page, signal)).rejects.toThrow("dns");
    expect(get).not.toHaveBeenCalled();
    lookup.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);
    get.mockImplementation((_url, options, done) => {
      const capture = vi.fn();
      options.lookup("example.org", {}, capture);
      expect(capture).toHaveBeenCalledWith(null, "93.184.216.34", 4);
      expect(options.agent).toBe(false);
      expect(Object.keys(options.headers)).toEqual(["Accept", "Accept-Encoding", "User-Agent"]);
      done(response("<main>Page</main>", { "content-type": "text/html" }));
      return { on: vi.fn() };
    });
    expect((await reader.readPage(page, signal))[0]?.text).toBe("Page");
    expect(lookup).toHaveBeenCalledTimes(2);
  } finally {
    vi.doUnmock("node:dns/promises");
    vi.doUnmock("node:https");
    vi.resetModules();
  }
});

test("links come from fetched sources even when the answer contains invented URLs", async () => {
  expect(citedAnswer([`Node.js ${page}. https://fake.org`], [{ url: page, title: "Reference", text: "" }])).toBe(`Node.js ${page}.`);
});

test("canonicalizes a model-added trailing slash to the real source", () => {
  const url = `${page}docs`;
  expect(citedAnswer([`Docs ${url}/`], [{ url, title: "Reference", text: "" }])).toBe(`Docs ${url}`);
});

test("filters leaked schema labels and maps a bare path to its original source", () => {
  expect(citedAnswer([":] Docs example.org/docs", "reactions"], [{ url: `${page}docs`, title: "Reference", text: "" }])).toBe(`Docs ${page}docs`);
});

test.each([
  ["gzip", gzipSync],
  ["br", brotliCompressSync],
  ["deflate", deflateSync],
] as const)("bounds decoded %s pages independently of wire size", async (encoding, encode) => {
  const load = async (body: string) => response(encode(body), { "content-type": "text/html", "content-encoding": encoding });
  await expect(readPage(page, signal, () => load("<main>Документация</main>"))).resolves.toMatchObject([{ text: "Документация" }]);
  await expect(readPage(page, signal, () => load("x".repeat(1048577)))).rejects.toThrow();
});
test("rejects unknown response encodings", async () => {
  await expect(readPage(page, signal, async () => response("ok", { "content-type": "text/plain", "content-encoding": "custom" }))).rejects.toThrow();
});
test.each(["http://localhost/", "https://admin.internal/test", "http://10.0.0.2", "http://[::1]", "https://example.org/a?token=private", "https://user:pass@example.org"])(
  "blocks private URLs even after public URLs: %s",
  (url) => {
    expect(privateLink(`Open https://example.org and ${url}`)).toBe(true);
    expect(privateLink("Open https://example.org/docs")).toBe(false);
  },
);

test("one untrusted site cannot occupy all reader capacity", async () => {
  let release = () => {};
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const load = async () => {
    await barrier;
    return response("ok", { "content-type": "text/plain" });
  };
  const reads = [readPage(page, signal, load), readPage(page, signal, load)];
  await expect(readPage(page, signal, load)).rejects.toThrow("busy");
  release();
  await Promise.all(reads);
  await expect(readPage(page, signal, load)).resolves.toMatchObject([{ text: "ok" }]);
});
test("search keeps only the first five distinct public sources", () => {
  const hits = Array.from({ length: 8 }, (_, n) => ({ url: page + n, title: String(n) }));
  expect(results({ results: hits }).map((x) => x.title)).toEqual(["0", "1", "2", "3", "4"]);
});
test("translation never sends empty text or more than 50 chunks", async () => {
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  for (const text of ["https://example.org/", Array(51).fill("abc").join("\n")]) {
    await expect(translate("fixture", text, "ES", signal)).rejects.toThrow("parts");
  }
  expect(request).not.toHaveBeenCalled();
});

test("keeps supplied API names readable without trusting arbitrary hosts", () => {
  const result = citedAnswer(["fs.readFile() and Fake.org"], [{ url: page, title: "docs", text: "docs" }], "How to use fs.readFile?");
  expect(result).toContain("fs.\u200breadFile()");
  expect(result).not.toContain("Fake.org");
});

test.each(["token", "password", "auth", "session", "key", "signature"])("never skips sensitive query parameter %s after tracking removal", (key) => {
  const url = `https://example.org/?utm_source=ref&${key}=synthetic`;
  expect(() => pageURL(url)).toThrow("private");
  expect(privateLink(url)).toBe(true);
});

test("removes adjacent tracking parameters without losing ordinary query fields", () => {
  expect(pageURL("https://example.org/?utm_source=a&utm_medium=b&fbclid=c&q=swift").href).toBe("https://example.org/?q=swift");
});

test.each(["success", "dns-error", "cancel"])("releases DNS cancellation handler on %s", async (scenario) => {
  const lookup = vi.fn();
  const get = vi.fn();
  vi.resetModules();
  vi.doMock("node:dns/promises", () => ({ lookup }));
  vi.doMock("node:https", () => ({ get }));
  const controller = new AbortController();
  const add = vi.spyOn(AbortSignal.prototype, "addEventListener");
  const remove = vi.spyOn(AbortSignal.prototype, "removeEventListener");
  try {
    const reader = await import("../../src/llm/reader.ts");
    const pending = Promise.withResolvers<unknown>();
    lookup.mockReturnValueOnce(pending.promise);
    get.mockImplementation((_url, _options, done) => {
      done(response("ok", { "content-type": "text/plain" }));
      return { on: vi.fn() };
    });
    const running = reader.readPage(page, controller.signal);
    const result = scenario === "success" ? expect(running).resolves.toMatchObject([{ text: "ok" }]) : expect(running).rejects.toThrow();
    if (scenario === "cancel") {
      controller.abort();
    } else if (scenario === "dns-error") {
      pending.reject(Error("dns error"));
    } else {
      pending.resolve([{ address: "93.184.216.34", family: 4 }]);
    }
    await result;
    const handler = add.mock.calls.find((call) => call[0] === "abort")?.[1];
    expect(handler).toBeDefined();
    expect(remove.mock.calls.some((call) => call[0] === "abort" && call[1] === handler)).toBe(true);
    if (scenario !== "success") {
      expect(get).not.toHaveBeenCalled();
    }
  } finally {
    add.mockRestore();
    remove.mockRestore();
    vi.doUnmock("node:dns/promises");
    vi.doUnmock("node:https");
    vi.resetModules();
  }
});
