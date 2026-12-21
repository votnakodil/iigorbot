import { lookup } from "node:dns/promises";
import { get as http, type IncomingMessage } from "node:http";
import { get as https } from "node:https";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { Parser } from "htmlparser2";
import ip from "ipaddr.js";

const hostAddresses = new Set(Object.values(networkInterfaces()).flatMap((group) => group?.map((n) => n.address) ?? []));
export function publicAddress(address: string) {
  if (hostAddresses.has(address)) {
    return false;
  }
  const parsed = ip.parse(address);
  if (parsed.range() !== "unicast") {
    return false;
  }
  if (parsed.kind() === "ipv6") {
    return parsed.match(ip.parse("2000::"), 3) && !parsed.match(ip.parse("2001::"), 23) && !parsed.match(ip.parse("3fff::"), 20);
  }
  return !parsed.match(ip.parse("168.63.129.16"), 32) && !parsed.match(ip.parse("192.88.99.0"), 24);
}
export function pageURL(raw: string) {
  const url = new URL(raw);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (
    raw.length > 1024 ||
    !/^https?:$/.test(url.protocol) ||
    url.port ||
    url.username ||
    url.password ||
    (isIP(host) ? !publicAddress(host) : !host.includes(".") || /\.(localhost|local|internal|lan|home|invalid|test)\.?$/i.test(host))
  ) {
    throw Error("address");
  }
  url.hash = "";
  for (const k of [...url.searchParams.keys()]) {
    if (/token|password|secret|signature|key|auth|session/i.test(k)) {
      throw Error("private");
    }
    if (/^utm_|^fbclid$/i.test(k)) {
      url.searchParams.delete(k);
    }
  }
  return url;
}
export function privateLink(text: string) {
  for (const [raw] of text.matchAll(/https?:\/\/[^\s"'<>]+/giu)) {
    try {
      pageURL(raw);
    } catch {
      return true;
    }
  }
  return false;
}

function decode(data: Buffer, encoding = "identity") {
  const options = { maxOutputLength: 1048576 };
  switch (encoding.toLowerCase()) {
    case "identity":
      return data;
    case "gzip":
      return gunzipSync(data, options);
    case "deflate":
      return inflateSync(data, options);
    case "br":
      return brotliDecompressSync(data, options);
    default:
      throw Error("encoding");
  }
}
export function extract(html: string) {
  const skip = new Set(["script", "style", "nav", "header", "footer", "form", "aside", "noscript", "svg", "template", "iframe"]);
  const block = new Set(["p", "div", "br", "li", "tr", "pre", "h1", "h2", "h3", "section"]);
  let hidden = 0,
    main = 0,
    pre = 0;
  const all: string[] = [],
    article: string[] = [];
  function push(s: string) {
    if (!hidden) {
      all.push(s);
      if (main) {
        article.push(s);
      }
    }
  }
  new Parser({
    onopentag(tag, attrs) {
      if (
        hidden ||
        skip.has(tag) ||
        attrs.hidden !== undefined ||
        attrs["aria-hidden"] === "true" ||
        /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(attrs.style ?? "") ||
        /(^|\s)(ad|advertisement|ads|sponsored)(\s|$)/i.test(attrs.class ?? "")
      ) {
        hidden++;
      }
      if (tag === "article" || tag === "main") {
        main++;
      }
      if (tag === "pre") {
        pre++;
      }
      if (block.has(tag)) {
        push("\n");
      }
    },
    ontext(t) {
      push(pre ? t : t.replace(/\s+/g, " "));
    },
    onclosetag(tag) {
      if (block.has(tag)) {
        push("\n");
      }
      if (tag === "td" || tag === "th") {
        push("\t");
      }
      if (tag === "article" || tag === "main") {
        main--;
      }
      if (tag === "pre") {
        pre--;
      }
      if (hidden) {
        hidden--;
      }
    },
  }).end(html);
  return (article.join("").trim() || all.join("").trim()).replace(/\n\s*\n+/g, "\n\n").slice(0, 6000);
}
async function request(url: URL, signal: AbortSignal) {
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  const addresses = await Promise.race([lookup(url.hostname.replace(/^\[|\]$/g, ""), { all: true }), cancelled.promise]).finally(() => signal.removeEventListener("abort", abort));
  const first = addresses[0];
  if (!first || !addresses.every((a) => publicAddress(a.address))) {
    throw Error("dns");
  }
  signal.throwIfAborted();
  return new Promise<IncomingMessage>((resolve, reject) => {
    const get = url.protocol === "https:" ? https : http;
    get(
      url,
      {
        signal,
        agent: false,
        family: first.family,
        lookup: (_host, _options, callback) => callback(null, first.address, first.family),
        headers: { Accept: "text/html, text/plain", "Accept-Encoding": "gzip, deflate, br", "User-Agent": "iigorbot/1.0" },
      },
      resolve,
    ).on("error", reject);
  });
}
let active = 0;
export async function readPage(raw: string, signal: AbortSignal, load = request) {
  if (active >= 2) {
    throw Error("busy");
  }
  active++;
  try {
    let url = pageURL(raw);
    for (let i = 0; i <= 3; i++) {
      signal.throwIfAborted();
      const res = await load(url, signal);
      try {
        const status = res.statusCode;
        if (status && [301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          url = pageURL(new URL(res.headers.location, url).href);
          continue;
        }
        const type = res.headers["content-type"]?.split(";")[0]?.toLowerCase().trim();
        if (status !== 200 || (type !== "text/html" && type !== "text/plain")) {
          throw Error("format");
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of res) {
          signal.throwIfAborted();
          bytes += chunk.length;
          if (bytes > 1048576) {
            throw Error("size");
          }
          chunks.push(chunk);
        }
        const body = decode(Buffer.concat(chunks), res.headers["content-encoding"]).toString();
        const text = type === "text/html" ? extract(body) : body.trim().slice(0, 6000);
        if (!text) {
          throw Error("empty");
        }
        return [{ url: url.href, title: url.hostname, text }];
      } finally {
        res.destroy();
      }
    }
    throw Error("redirect");
  } finally {
    active--;
  }
}
