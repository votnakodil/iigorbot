import { readFileSync } from "node:fs";
import { z } from "zod";
import { readBytes } from "./client.ts";
import { pageURL, readPage } from "./reader.ts";

export const calls = {
  web_search: z.strictObject({ kind: z.literal("web_search"), query: z.string().trim().min(2).max(140) }),
  read_page: z.strictObject({ kind: z.literal("read_page"), url: z.string().max(1024) }),
  deepl: z.strictObject({ kind: z.literal("deepl"), text: z.string().min(1).max(3000), target: z.string().regex(/^[A-Z]{2,3}(-[A-Z]{2,4})?$/) }),
};
export type Name = keyof typeof calls;
type Call = z.infer<(typeof calls)[Name]>;
export const names = Object.keys(calls) as Name[];
export const proposal = z.discriminatedUnion("kind", [calls.web_search, calls.read_page, calls.deepl]);
export const descriptions = {
  web_search: 'For current facts, releases, news or finding sources return {"kind":"web_search","query":"short public terms copied from this request"}.',
  read_page: 'For a supplied link return {"kind":"read_page","url":"exact URL"}.',
  deepl: 'For explicit translation return {"kind":"deepl","text":"exact excerpt","target":"DE"} with requested uppercase language code.',
};
export type Source = { url: string; title: string; text: string; date?: string };
const hit = z.object({ url: z.string(), title: z.string(), content: z.string().nullish(), publishedDate: z.string().nullish() });
export function results(data: unknown) {
  const found = new Map<string, Source>();
  for (const item of z
    .object({ results: z.array(z.unknown()) })
    .parse(data)
    .results.slice(0, 40)) {
    const entry = hit.safeParse(item).data;
    if (!entry) {
      continue;
    }
    try {
      const url = pageURL(entry.url).href;
      if (!found.has(url) && entry.title.trim()) {
        found.set(url, { url, title: entry.title.slice(0, 140), text: entry.content?.slice(0, 450) ?? "", date: entry.publishedDate?.slice(0, 32) ?? "" });
      }
    } catch {
      continue;
    }
    if (found.size === 5) {
      break;
    }
  }
  if (!found.size) {
    throw Error("empty");
  }
  return [...found.values()];
}
export function keyFile() {
  try {
    return readFileSync("/etc/iigorbot/deepl.key", "utf8").trim();
  } catch {
    return "";
  }
}
async function json(url: string, signal: AbortSignal, options: RequestInit) {
  signal.throwIfAborted();
  const response = await fetch(new URL(url), { ...options, redirect: "error", signal });
  if (!response.ok) {
    await response.body?.cancel();
    throw Error(response.status === 456 ? "quota" : "offline");
  }
  return JSON.parse((await readBytes(response, 524288)).toString());
}
async function deep(key: string, signal: AbortSignal, body?: object) {
  if (!key) {
    throw Error("key");
  }
  const host = key.endsWith(":fx") ? "api-free" : "api";
  return json(`https://${host}.deepl.com/v2/${body ? "translate" : "usage"}`, signal, {
    headers: { Authorization: `DeepL-Auth-Key ${key}`, "Content-Type": "application/json" },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
}
export async function quota(key: string, signal: AbortSignal) {
  const data = z.object({ character_count: z.int().nonnegative(), character_limit: z.int().nonnegative() }).parse(await deep(key, signal));
  return `Использовано ${data.character_count} · осталось ${Math.max(0, data.character_limit - data.character_count)}`;
}
export async function translate(key: string, input: string, target: string, signal: AbortSignal) {
  const parts = input.split(/(\x60\x60\x60[\s\S]*?\x60\x60\x60|\x60[^\x60\n]*\x60|https?:\/\/[^\s]+|\r?\n)/gu);
  const text = parts.filter((s, i) => i % 2 === 0 && s.trim());
  if (!text.length || text.length > 50) {
    throw Error("parts");
  }
  const { translations } = z
    .object({ translations: z.array(z.object({ text: z.string().min(1) })).length(text.length) })
    .parse(await deep(key, signal, { text, target_lang: target, preserve_formatting: true }));
  let n = 0;
  return parts.map((s, i) => (i % 2 === 0 && s.trim() ? translations[n++]?.text : s)).join("");
}
// Discuss API fields normally, but never pass identifier-bearing requests to an external tool.
export function containsIdentifiers(text: string) {
  return /\b(?:owner|conversation|chat|bot|business_connection|inline_message|message|user|file|update|job)_id\b/iu.test(text);
}

export function permitted(call: Call, input: string, visual: boolean) {
  const value = call.kind === "web_search" ? call.query : call.kind === "read_page" ? call.url : call.text;
  if (containsIdentifiers(input) || containsIdentifiers(value) || /@|(?:\d[\s()+-]*){7}|(?:password|пароль|secret|token|api[_-]?key|sk-or-|bearer)|[a-zA-Z\d_-]{32,}/iu.test(value)) {
    return false;
  }
  if (call.kind === "read_page") {
    return input.match(/https?:\/\/[^\s<>"']+/g)?.includes(value) === true;
  }
  if (call.kind === "deepl") {
    return input.includes(value) && !!value.trim();
  }
  if (!/^[\p{L}\d .+#_-]+$/u.test(value) || /\d+\.\d+\.\d+\.\d+/.test(value)) {
    return false;
  }
  const words = value.toLowerCase().split(/\s+/);
  return words.length <= 12 && words.every((word) => input.toLowerCase().includes(word) || (visual && /^[a-z0-9-]{1,20}$/.test(word)));
}
export async function execute(call: Call, key: string, signal: AbortSignal) {
  if (call.kind === "read_page") {
    return readPage(call.url, signal);
  }
  if (call.kind === "deepl") {
    return translate(key, call.text, call.target, signal);
  }
  const body = new URLSearchParams({ q: call.query, language: /[а-яё]/iu.test(call.query) ? "ru-RU" : "en-US", format: "json" });
  return results(await json("http://iigorbot-search:8080/search", signal, { method: "POST", body }));
}

export function citedAnswer(texts: string[], sources: Source[], input = "") {
  if (!sources.length) {
    return "Не удалось проверить информацию в интернете.";
  }
  const links = sources.slice(0, 2).map((s) => s.url);
  const hosts = new Set(links.map((url) => new URL(url).hostname));
  const clean = texts
    .filter((text) => !/^(?:reactions|texts|intent|kind|web_search|read_page|deepl)$/i.test(text.trim()))
    .join("\n")
    .replace(/^\s*[:\]},"[]+\s*/u, "")
    .replace(/(?:https?:\/\/|www\.)\S+|[\p{L}\d-]+(?:\.[\p{L}-]{2,})+(?:\/\S*)?/giu, (match) => {
      if (hosts.has(match)) {
        return match;
      }
      // Keep user-supplied API names readable without turning unverified domains into links.
      if (input.includes(match) && /^[a-zA-Z_]+\.[a-zA-Z_]+$/.test(match) && /[A-Z]/.test(match)) {
        return match.replace(".", ".\u200b");
      }
      if (/^[\w-]+\.js$/i.test(match)) {
        return match;
      }
      const url = match.replace(/[.,;:!?)\]]+$/, "");
      const index = links.findIndex((link) => {
        const expected = link.replace(/\/$/, "");
        const given = url.replace(/\/$/, "");
        return expected === given || expected === `https://${given}` || expected === `http://${given}`;
      });
      if (index < 0) {
        return "";
      }
      return links[index] + match.slice(url.length);
    })
    .trim();
  return [clean, links.filter((link) => !clean.includes(link)).join("\n")].filter(Boolean).join("\n\n");
}
