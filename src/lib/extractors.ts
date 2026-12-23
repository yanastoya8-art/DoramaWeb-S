import { CHROME_UA, MOBILE_UA, netFetch } from "./http";
import { fetchHtml } from "./fetchHtml";
import { hostFromEmbed, DOOD_HOSTS_RE, STREAMWISH_HOSTS_RE } from "./hosts";
import { Env } from "./types";
import {
  mediaflowExtractorUrl,
  mediaflowFromEnv,
  mediaflowHostForEmbed,
  mediaflowStreamUrl,
} from "./mediaflow";

function unpackPacker(source: string): string | null {
  const m = source.match(
    /}\s*\(\s*'(.*?)'\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*'(.*?)'\.split\('\|'\)/s
  );
  if (!m) return null;
  const base = parseInt(m[2], 10);
  const count = parseInt(m[3], 10);
  const words = m[4].split("|");
  const payload = m[1].replace(/\\'/g, "'").replace(/\\\\/g, "\\");
  const encode = (n: number): string =>
    (n < base ? "" : encode(Math.floor(n / base))) +
    ((n = n % base) > 35 ? String.fromCharCode(n + 29) : n.toString(36));
  const dict: Record<string, string> = {};
  for (let i = count - 1; i >= 0; i--) {
    const k = encode(i);
    dict[k] = words[i] || k;
  }
  return payload.replace(/\b\w+\b/g, (w) => dict[w] || w);
}

export async function extractMp4upload(embedUrl: string) {
  // "embed-undef.html" es la página genérica de mp4upload para archivo
  // eliminado upstream: no trae video y da igual cuántas veces la pidamos.
  // Salir sin llamada de red (ahorra el GET y el ruido en el log).
  if (/\/embed-undef\.html/i.test(embedUrl)) {
    console.log(
      `[extractMp4upload] embed undef (archivo borrado upstream): ${embedUrl}`
    );
    return null;
  }
  try {
    const html = await fetchHtml(embedUrl);
    const m =
      html.match(/"file"\s*:\s*"(https?:\/\/[^"]+\.mp4[^"]*)"/) ||
      html.match(/src:\s*"(https?:\/\/[^"]+\.mp4[^"]*)"/) ||
      html.match(/file:\s*"(https?:\/\/[^"]+\.mp4[^"]*)"/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

async function extractHexload(embedUrl: string) {
  try {
    const fileId = embedUrl.split("embed-").pop()?.split(/[/?]/)[0];
    if (!fileId) return null;
    const embedR = await netFetch("direct", embedUrl, {
      headers: {
        "User-Agent": MOBILE_UA,
        Referer: "https://latanime.org/",
      },
      signal: AbortSignal.timeout(8000),
    });
    const cookies = embedR.headers.get("set-cookie") || "";
    const r = await netFetch("direct", "https://hexload.com/download", {
      method: "POST",
      headers: {
        "User-Agent": MOBILE_UA,
        Referer: embedUrl,
        Origin: "https://hexload.com",
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Requested-With": "XMLHttpRequest",
        Cookie: cookies,
      },
      body: new URLSearchParams({
        op: "download3",
        id: fileId,
        ajax: "1",
        method_free: "1",
      }).toString(),
      signal: AbortSignal.timeout(10000),
    });
    const data: any = await r.json();
    if (data.msg === "OK" && data.result?.url) return data.result.url;
    return null;
  } catch {
    return null;
  }
}

export async function extractSavefiles(embedUrl: string) {
  try {
    let fileCode: string | null = null;
    const sfMatch = embedUrl.match(/savefiles\.com\/(?:e\/)?([a-z0-9]+)/i);
    const shMatch = embedUrl.match(/streamhls\.to\/e\/([a-z0-9]+)/i);
    if (sfMatch) fileCode = sfMatch[1];
    else if (shMatch) fileCode = shMatch[1];
    if (!fileCode) return null;
    const embedPageUrl = `https://streamhls.to/e/${fileCode}`;
    const dlR = await netFetch("direct", `https://streamhls.to/dl`, {
      method: "POST",
      headers: {
        "User-Agent": MOBILE_UA,
        Referer: embedPageUrl,
        Origin: "https://streamhls.to",
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
      },
      body: `op=embed&file_code=${fileCode}&auto=1&referer=https://savefiles.com/${fileCode}`,
      redirect: "follow",
      signal: AbortSignal.timeout(12000),
    });
    const html = await dlR.text();
    const srcMatch = html.match(/sources:\s*\["([^"]+\.m3u8[^"]*)"\]/);
    if (srcMatch) return srcMatch[1];
    const m3u8Match = html.match(/https:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/);
    if (m3u8Match) return m3u8Match[0];
    return null;
  } catch {
    return null;
  }
}

/** Extractor de la família Dood (do7go/playmogo/dood.*): MP4 progresivo.
 *
 * El embed (/e/<code>) trae server-side — sin JS ni Turnstile — la llamada
 * `$.get('/pass_md5/<hash>/<code>', ...)` en texto claro. Ese GET devuelve
 * texto plano con la base del CDN (ej. "https://xx.cloudatacdn.com/path/foo~")
 * y el player le concatena 10 chars random + "?token=<code>&expiry=<ms>".
 * El MP4 final solo exige `Referer` del propio host del embed (NO es
 * IP-bound) — por eso relayarlo basta. */
export async function extractDood(
  embedUrl: string,
  env?: Env
): Promise<string | null> {
  try {
    const origin = (() => {
      try {
        return new URL(embedUrl).origin;
      } catch {
        return "https://playmogo.com";
      }
    })();
    // Sin env la página /e/ suele caer en challenge CF (403); fetchHtml se
    // encarga: directo → proxy Deno → Browser Rendering (si está seteado).
    const html = await fetchHtml(embedUrl, env);
    const m = html?.match(/\/pass_md5\/[A-Za-z0-9-]+\/[a-zA-Z0-9]+/);
    const code = m?.[0].split("/").pop() || "";
    if (!m || !code) return null;
    const r = await netFetch("direct", `${origin}${m[0]}`, {
      headers: {
        "User-Agent": CHROME_UA,
        Referer: `${origin}/`,
        Accept: "*/*",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) return null;
    const base = (await fetchHtml(`${origin}${m[0]}`, env)).trim();
    if (!base.startsWith("http") || base.length > 300) return null;
    // makePlay() del player: 10 chars alfanuméricos + ?token=&expiry=
    const chars =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let suffix = "";
    for (let i = 0; i < 10; i++)
      suffix += chars[Math.floor(Math.random() * chars.length)];
    return `${base}${suffix}?token=${encodeURIComponent(
      code
    )}&expiry=${Date.now()}`;
  } catch {
    return null;
  }
}

export async function extractMixdrop(embedUrl: string): Promise<string | null> {
  try {
    const r = await netFetch("direct", embedUrl, {
      headers: { "User-Agent": CHROME_UA, Referer: "https://latanime.org/" },
      redirect: "follow",
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) return null;
    const unpacked = unpackPacker(await r.text());
    if (!unpacked) return null;
    const m = unpacked.match(/MDCore\.wurl\s*=\s*"([^"]+)"/);
    if (!m) return null;
    return m[1].startsWith("//") ? `https:${m[1]}` : m[1];
  } catch {
    return null;
  }
}

export async function extractStreamwish(embedUrl: string): Promise<string | null> {
  try {
    const embed = embedUrl.replace(/\/(?:f|d|v)\/([a-z0-9]+)/i, "/e/$1");
    const origin = (() => {
      try {
        return new URL(embed).origin;
      } catch {
        return "https://streamwish.top";
      }
    })();
    const r = await netFetch("direct", embed, {
      headers: { "User-Agent": CHROME_UA, Referer: `${origin}/` },
      redirect: "follow",
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) {
      console.error("[streamwish] embed fetch failed", r.status, new URL(r.url || embed).hostname);
      return null;
    }
    const html = await r.text();
    const unpacked = unpackPacker(html) || html;
    const m =
      unpacked.match(/"hls\d*"\s*:\s*"(https?:\/\/[^"]+\.m3u8[^"]*)"/) ||
      unpacked.match(/file\s*:\s*"(https?:\/\/[^"]+\.m3u8[^"]*)"/) ||
      unpacked.match(/https?:\/\/[^"'\\ ]+\.m3u8[^"'\\ ]*/);
    if (!m) console.error("[streamwish] no HLS URL in embed HTML", new URL(embed).hostname, "packed=", unpacked !== html, html.slice(0, 360).replace(/\s+/g, " "));
    return m ? m[1] || m[0] : null;
  } catch (error) {
    console.error("[streamwish] embed extraction threw", String(error).slice(0, 240));
    return null;
  }
}

function decodeVoe(encoded: string): { url: string; isHls: boolean } | null {
  try {
    let v = encoded.replace(/[a-zA-Z]/g, (c) => {
      const base = c <= "Z" ? 65 : 97;
      return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
    });
    for (const p of ["@$", "^^", "~@", "%?", "*~", "!!", "#&"])
      v = v.split(p).join("_");
    v = v.replace(/_/g, "");
    v = atob(v);
    v = v
      .split("")
      .map((c) => String.fromCharCode(c.charCodeAt(0) - 3))
      .join("");
    v = atob(v.split("").reverse().join(""));
    const src = JSON.parse(v)?.source;
    if (typeof src === "string" && src.startsWith("http"))
      return { url: src, isHls: src.includes(".m3u8") };
  } catch {}
  return null;
}

const DECOY_RE =
  /big[_\-. ]?buck|test-videos\.co\.uk|sample-videos\.com|gtv-videos-bucket|commondatastorage\.googleapis\.com\/gtv|learningcontainer\.com|file-examples\.com|techslides\.com\/demos|download\.blender\.org\/peach|peach\.blender\.org/i;

/** URL de embed "protegida" con formato /e/<JWT>: decodifica el payload
 *  base64-urlsafe del token y devuelve el link real (la URL original si no
 *  matchea el formato o el parseo falla). Pura, sin red — como los links de
 *  este formato llegan de backends de video genéricos, vive aquí junto a
 *  los decodificadores de servidores (extractDood, extractStreamwish…). */
export function decodeEmbedUrl(url: string): string {
  if (!url || !url.includes("/e/")) return url;
  try {
    const jwtToken = url.split("/e/")[1];
    const payloadB64 = jwtToken.split(".")[1];
    if (!payloadB64) return url;
    // Replace URL-safe base64 characters if any
    const b64 = payloadB64.replace(/-/g, "+").replace(/_/g, "/");
    const payloadStr = atob(b64);
    const payload = JSON.parse(payloadStr);
    if (payload && payload.link) {
      const decodedLink = atob(payload.link);
      return decodedLink || url;
    }
  } catch {}
  return url;
}

export function isDecoyUrl(u: string): boolean {
  let d = u;
  try {
    d = decodeURIComponent(u);
  } catch {}
  return DECOY_RE.test(u) || DECOY_RE.test(d);
}

function firstRealMatch(html: string, re: RegExp): string | null {
  for (const m of html.matchAll(
    new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g")
  )) {
    if (!isDecoyUrl(m[0])) return m[0];
  }
  return null;
}

mport { CHROME_UA, MOBILE_UA, netFetch } from "./http";
import { fetchHtml } from "./fetchHtml";
import { hostFromEmbed, DOOD_HOSTS_RE, STREAMWISH_HOSTS_RE } from "./hosts";
import { Env } from "./types";
import {
  mediaflowExtractorUrl,
  mediaflowFromEnv,
  mediaflowHostForEmbed,
  mediaflowStreamUrl,
} from "./mediaflow";

function unpackPacker(source: string): string | null {
  const m = source.match(
    /}\s*\(\s*'(.*?)'\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*'(.*?)'\.split\('\|'\)/s
  );
  if (!m) return null;
  const base = parseInt(m[2], 10);
  const count = parseInt(m[3], 10);
  const words = m[4].split("|");
  const payload = m[1].replace(/\\'/g, "'").replace(/\\\\/g, "\\");
  const encode = (n: number): string =>
    (n < base ? "" : encode(Math.floor(n / base))) +
    ((n = n % base) > 35 ? String.fromCharCode(n + 29) : n.toString(36));
  const dict: Record<string, string> = {};
  for (let i = count - 1; i >= 0; i--) {
    const k = encode(i);
    dict[k] = words[i] || k;
  }
  return payload.replace(/\b\w+\b/g, (w) => dict[w] || w);
}

export async function extractMp4upload(embedUrl: string) {
  // "embed-undef.html" es la página genérica de mp4upload para archivo
  // eliminado upstream: no trae video y da igual cuántas veces la pidamos.
  // Salir sin llamada de red (ahorra el GET y el ruido en el log).
  if (/\/embed-undef\.html/i.test(embedUrl)) {
    console.log(
      `[extractMp4upload] embed undef (archivo borrado upstream): ${embedUrl}`
    );
    return null;
  }
  try {
    const html = await fetchHtml(embedUrl);
    const m =
      html.match(/"file"\s*:\s*"(https?:\/\/[^"]+\.mp4[^"]*)"/) ||
      html.match(/src:\s*"(https?:\/\/[^"]+\.mp4[^"]*)"/) ||
      html.match(/file:\s*"(https?:\/\/[^"]+\.mp4[^"]*)"/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

async function extractHexload(embedUrl: string) {
  try {
    const fileId = embedUrl.split("embed-").pop()?.split(/[/?]/)[0];
    if (!fileId) return null;
    const embedR = await netFetch("direct", embedUrl, {
      headers: {
        "User-Agent": MOBILE_UA,
        Referer: "https://latanime.org/",
      },
      signal: AbortSignal.timeout(8000),
    });
    const cookies = embedR.headers.get("set-cookie") || "";
    const r = await netFetch("direct", "https://hexload.com/download", {
      method: "POST",
      headers: {
        "User-Agent": MOBILE_UA,
        Referer: embedUrl,
        Origin: "https://hexload.com",
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Requested-With": "XMLHttpRequest",
        Cookie: cookies,
      },
      body: new URLSearchParams({
        op: "download3",
        id: fileId,
        ajax: "1",
        method_free: "1",
      }).toString(),
      signal: AbortSignal.timeout(10000),
    });
    const data: any = await r.json();
    if (data.msg === "OK" && data.result?.url) return data.result.url;
    return null;
  } catch {
    return null;
  }
}

export async function extractSavefiles(embedUrl: string) {
  try {
    let fileCode: string | null = null;
    const sfMatch = embedUrl.match(/savefiles\.com\/(?:e\/)?([a-z0-9]+)/i);
    const shMatch = embedUrl.match(/streamhls\.to\/e\/([a-z0-9]+)/i);
    if (sfMatch) fileCode = sfMatch[1];
    else if (shMatch) fileCode = shMatch[1];
    if (!fileCode) return null;
    const embedPageUrl = `https://streamhls.to/e/${fileCode}`;
    const dlR = await netFetch("direct", `https://streamhls.to/dl`, {
      method: "POST",
      headers: {
        "User-Agent": MOBILE_UA,
        Referer: embedPageUrl,
        Origin: "https://streamhls.to",
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
      },
      body: `op=embed&file_code=${fileCode}&auto=1&referer=https://savefiles.com/${fileCode}`,
      redirect: "follow",
      signal: AbortSignal.timeout(12000),
    });
    const html = await dlR.text();
    const srcMatch = html.match(/sources:\s*\["([^"]+\.m3u8[^"]*)"\]/);
    if (srcMatch) return srcMatch[1];
    const m3u8Match = html.match(/https:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/);
    if (m3u8Match) return m3u8Match[0];
    return null;
  } catch {
    return null;
  }
}

/** Extractor de la família Dood (do7go/playmogo/dood.*): MP4 progresivo.
 *
 * El embed (/e/<code>) trae server-side — sin JS ni Turnstile — la llamada
 * `$.get('/pass_md5/<hash>/<code>', ...)` en texto claro. Ese GET devuelve
 * texto plano con la base del CDN (ej. "https://xx.cloudatacdn.com/path/foo~")
 * y el player le concatena 10 chars random + "?token=<code>&expiry=<ms>".
 * El MP4 final solo exige `Referer` del propio host del embed (NO es
 * IP-bound) — por eso relayarlo basta. */
export async function extractDood(
  embedUrl: string,
  env?: Env
): Promise<string | null> {
  try {
    const origin = (() => {
      try {
        return new URL(embedUrl).origin;
      } catch {
        return "https://playmogo.com";
      }
    })();
    // Sin env la página /e/ suele caer en challenge CF (403); fetchHtml se
    // encarga: directo → proxy Deno → Browser Rendering (si está seteado).
    const html = await fetchHtml(embedUrl, env);
    const m = html?.match(/\/pass_md5\/[A-Za-z0-9-]+\/[a-zA-Z0-9]+/);
    const code = m?.[0].split("/").pop() || "";
    if (!m || !code) return null;
    const r = await netFetch("direct", `${origin}${m[0]}`, {
      headers: {
        "User-Agent": CHROME_UA,
        Referer: `${origin}/`,
        Accept: "*/*",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) return null;
    const base = (await fetchHtml(`${origin}${m[0]}`, env)).trim();
    if (!base.startsWith("http") || base.length > 300) return null;
    // makePlay() del player: 10 chars alfanuméricos + ?token=&expiry=
    const chars =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let suffix = "";
    for (let i = 0; i < 10; i++)
      suffix += chars[Math.floor(Math.random() * chars.length)];
    return `${base}${suffix}?token=${encodeURIComponent(
      code
    )}&expiry=${Date.now()}`;
  } catch {
    return null;
  }
}

export async function extractMixdrop(embedUrl: string): Promise<string | null> {
  try {
    const r = await netFetch("direct", embedUrl, {
      headers: { "User-Agent": CHROME_UA, Referer: "https://latanime.org/" },
      redirect: "follow",
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) return null;
    const unpacked = unpackPacker(await r.text());
    if (!unpacked) return null;
    const m = unpacked.match(/MDCore\.wurl\s*=\s*"([^"]+)"/);
    if (!m) return null;
    return m[1].startsWith("//") ? `https:${m[1]}` : m[1];
  } catch {
    return null;
  }
}

export async function extractStreamwish(embedUrl: string): Promise<string | null> {
  try {
    const embed = embedUrl.replace(/\/(?:f|d|v)\/([a-z0-9]+)/i, "/e/$1");
    const origin = (() => {
      try {
        return new URL(embed).origin;
      } catch {
        return "https://streamwish.top";
      }
    })();
    const r = await netFetch("direct", embed, {
      headers: { "User-Agent": CHROME_UA, Referer: `${origin}/` },
      redirect: "follow",
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) {
      console.error("[streamwish] embed fetch failed", r.status, new URL(r.url || embed).hostname);
      return null;
    }
    const html = await r.text();
    const unpacked = unpackPacker(html) || html;
    const m =
      unpacked.match(/"hls\d*"\s*:\s*"(https?:\/\/[^"]+\.m3u8[^"]*)"/) ||
      unpacked.match(/file\s*:\s*"(https?:\/\/[^"]+\.m3u8[^"]*)"/) ||
      unpacked.match(/https?:\/\/[^"'\\ ]+\.m3u8[^"'\\ ]*/);
    if (!m) console.error("[streamwish] no HLS URL in embed HTML", new URL(embed).hostname, "packed=", unpacked !== html, html.slice(0, 360).replace(/\s+/g, " "));
    return m ? m[1] || m[0] : null;
  } catch (error) {
    console.error("[streamwish] embed extraction threw", String(error).slice(0, 240));
    return null;
  }
}

function decodeVoe(encoded: string): { url: string; isHls: boolean } | null {
  try {
    let v = encoded.replace(/[a-zA-Z]/g, (c) => {
      const base = c <= "Z" ? 65 : 97;
      return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
    });
    for (const p of ["@$", "^^", "~@", "%?", "*~", "!!", "#&"])
      v = v.split(p).join("_");
    v = v.replace(/_/g, "");
    v = atob(v);
    v = v
      .split("")
      .map((c) => String.fromCharCode(c.charCodeAt(0) - 3))
      .join("");
    v = atob(v.split("").reverse().join(""));
    const src = JSON.parse(v)?.source;
    if (typeof src === "string" && src.startsWith("http"))
      return { url: src, isHls: src.includes(".m3u8") };
  } catch {}
  return null;
}

const DECOY_RE =
  /big[_\-. ]?buck|test-videos\.co\.uk|sample-videos\.com|gtv-videos-bucket|commondatastorage\.googleapis\.com\/gtv|learningcontainer\.com|file-examples\.com|techslides\.com\/demos|download\.blender\.org\/peach|peach\.blender\.org/i;

/** URL de embed "protegida" con formato /e/<JWT>: decodifica el payload
 *  base64-urlsafe del token y devuelve el link real (la URL original si no
 *  matchea el formato o el parseo falla). Pura, sin red — como los links de
 *  este formato llegan de backends de video genéricos, vive aquí junto a
 *  los decodificadores de servidores (extractDood, extractStreamwish…). */
export function decodeEmbedUrl(url: string): string {
  if (!url || !url.includes("/e/")) return url;
  try {
    const jwtToken = url.split("/e/")[1];
    const payloadB64 = jwtToken.split(".")[1];
    if (!payloadB64) return url;
    // Replace URL-safe base64 characters if any
    const b64 = payloadB64.replace(/-/g, "+").replace(/_/g, "/");
    const payloadStr = atob(b64);
    const payload = JSON.parse(payloadStr);
    if (payload && payload.link) {
      const decodedLink = atob(payload.link);
      return decodedLink || url;
    }
  } catch {}
  return url;
}

export function isDecoyUrl(u: string): boolean {
  let d = u;
  try {
    d = decodeURIComponent(u);
  } catch {}
  return DECOY_RE.test(u) || DECOY_RE.test(d);
}

function firstRealMatch(html: string, re: RegExp): string | null {
  for (const m of html.matchAll(
    new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g")
  )) {
    if (!isDecoyUrl(m[0])) return m[0];
  }
  return null;
}

function decodeHtmlEntitiesForMedia(value: string): string {
  return value
    .replace(/&quot;|&#34;|&#x22;/gi, '"')
    .replace(/&#39;|&apos;|&#x27;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/&#x2f;|&#47;/gi, "/")
    .replace(/&#x3a;|&#58;/gi, ":");
}

export function findMediaUrl(html: string): { url: string; isHls: boolean } | null {
  // Some providers (notably OK.ru) serialize player configuration as
  // HTML-escaped JSON. Decode entities before scanning so the URL match ends
  // at the actual closing quote instead of swallowing the next JSON fields.
  const source = decodeHtmlEntitiesForMedia(html);
  const jm = source.match(
    /<script\\s+type="application\\/json">([\\s\\S]*?)<\\/script>/
  );
  if (jm) {
    const voe = decodeVoe(jm[1].trim());
    if (voe && !isDecoyUrl(voe.url)) return voe;
  }
  const taggedMedia =
    source.match(/<(?:video|source)\\b[^>]*src="([^"]+)"/i)?.[1] ||
    source.match(/<meta\\b[^>]*(?:property|name)="og:video(?::url)?"[^>]*content="([^"]+)"/i)?.[1];
  if (taggedMedia && !isDecoyUrl(taggedMedia)) {
    return { url: taggedMedia, isHls: /\\.m3u8(?:$|\\?)/i.test(taggedMedia) };
  }

  const m3u8 = firstRealMatch(
    source,
    /https?:\\/\\/[^"'\\s\\\\<>]+\\.m3u8[^"'\\s\\\\<>]*/
  );
  if (m3u8) return { url: m3u8, isHls: true };
  const mf = firstRealMatch(
    source,
    /https:\\/\\/download\\d+\\.mediafire\\.com[^"'\\s\\\\<>]+/
  );
  if (mf) return { url: mf, isHls: false };
  const mp4 = firstRealMatch(
    source,
    /https?:\\/\\/[^"'\\s\\\\<>]+\\.mp4[^"'\\s\\\\<>]*/
  );
  if (mp4) return { url: mp4, isHls: false };
  return null;

// ─── clasificación de embeds compartida por las fuentes ─────────────────────

/** Clasifica un embed y añade el stream correspondiente al deduper compartido
 * (makeStreamDeduper en lib/streams.ts). Cubre las ramas idénticas que antes estaban
 * copiadas en el loop de get{Source}Streams de tudorama / kdramasplay /
 * doramasyt / doramas(doramaslat, doramedplay) / doramasflix: streamwish
 * (HLS por el relay Deno), savefiles/streamhls, mp4upload, hexload, pixeldrain
 * y el fallback externalUrl final.
 *
 * Devuelve true si el embed matcheó un host conocido y se añadió su stream;
 * false si cayó al fallback externalUrl (embed desconocido o extractor sin
 * URL). pandrama NO la usa: su loop trae HLS directo y titles por serverName
 * propios. */
export async function addEmbedStreams(args: {
  /** URL del embed a clasificar. */
  embed: string;
  /** Slug del episodio — filename de los behaviorHints (xxx.mp4 / xxx.m3u8). */
  epSlug: string;
  /** Nombre de la fuente ("KDramas Play") para name/title de los streams. */
  label: string;
  /** Prefijo de la fuente ("kplay") para los bingeGroups. */
  prefix: string;
  /** Base del relay Deno ("" deshabilita las ramas /streamwish y /savefiles). */
  denoBase: string;
  /** Deduper compartido de la llamada en curso. */
  add: (s: any) => void;
  /** Fallback del host en el título external (tudorama usa item.name). */
  hostFallback?: string;
  /** Env opcional: lo usa la ramas que pueden pasar por Browser Rendering. */
  env?: Env;
}): Promise<boolean> {
  const { embed, epSlug, label, prefix, denoBase, add, env } =
    args;
  // Do not return browser-only embed pages as if they were streams.
  // Unsupported or unresolved providers are omitted from Stremio's player list.
  const ext = () => {};

  // Família Dood (do7go/playmogo/dood*): MP4 progresivo vía pass_md5, gateado
  // por Referer — se relayan con Range passthrough: mediaflow /proxy/stream
  // (preferido si está configurado) o /mp4 del proxy Deno.
  if (DOOD_HOSTS_RE.test(embed)) {
    const u = await extractDood(embed, env);
    if (u) {
      const origin = (() => {
        try {
          return new URL(embed).origin;
        } catch {
          return "https://playmogo.com/";
        }
      })();
      const mf = mediaflowFromEnv(env);
    const workerBase = (env?.WORKER_BASE_URL || "https://stremio-doramas.yana-stoya8.workers.dev").trim().replace(/\/+$/, "");
      const relayUrl = mf
        ? mediaflowStreamUrl(mf, u, {
            referer: origin,
            origin,
            "user-agent": CHROME_UA,
          })
        : workerBase
          ? `${workerBase}/proxy/mp4?url=${encodeURIComponent(u)}&ref=${encodeURIComponent(embed)}`
          : denoBase
            ? `${denoBase}/mp4?url=${encodeURIComponent(u)}&r=${encodeURIComponent(origin)}`
            : "";
      if (relayUrl) {
        add({
          url: relayUrl,
          name: `${label} MP4`,
          title: `▶ dood — ${label}`,
          behaviorHints: {
            notWebReady: false,
            filename: `${epSlug}.mp4`,
            bingeGroup: `${prefix}-dood`,
          },
        });
      } else {
        // Sin proxy no hay Referer y Dood rechaza el directo: servir como
        // external (abrir en web) para no meter streams muertos en el player.
        ext();
      }
      return true;
    }
    ext();
    return false;
  }

  // Resolve StreamWish/Lulu embeds on the Worker and relay the resulting
  // playlist plus every variant, segment and key through the same origin.
  // Avoid returning the Deno playlist as a second competing stream: its
  // relative-URL and header behavior differed from the working Worker path.
  if (STREAMWISH_HOSTS_RE.test(embed)) {
    const workerBase = (env?.WORKER_BASE_URL || "https://stremio-doramas.yana-stoya8.workers.dev").trim().replace(/\/+$/, "");
    const isLulu = /lulustream|luluvdo|luluvido|lulu\.st/i.test(embed);
    const title = isLulu ? "lulu" : "streamwish";
    add({
      url: `${workerBase}/proxy/streamwish?url=${encodeURIComponent(embed)}&format=hls`,
      name: `${label} HLS`,
      title: `▶ ${title} — ${label}`,
      behaviorHints: {
        notWebReady: false,
        filename: `${epSlug}.m3u8`,
        bingeGroup: `${prefix}-streamwish-worker`,
      },
    });
    return true;
  }

  // savefiles/streamhls → HLS firmado al relay Deno. El strip de "embed-"/
  // ".html" lo necesita doramasyt; en los demás códigos es no-op.
  if (/savefiles\.com|streamhls\.to/i.test(embed)) {
    const code = embed
      .split(/savefiles\.com\/|streamhls\.to\//)
      .pop()
      ?.replace(/^e\//, "")
      .replace(/^embed-/, "")
      .replace(/\.html$/, "")
      .split(/[/?]/)[0]
      ?.trim();
    if (denoBase && code && code.length > 3) {
      add({
        url: `${denoBase}/savefiles?code=${encodeURIComponent(code)}`,
        name: `${label} HLS`,
        title: `▶ savefiles — ${label}`,
        behaviorHints: {
          notWebReady: false,
          filename: `${epSlug}.m3u8`,
          bingeGroup: `${prefix}-savefiles`,
        },
      });
    } else {
      ext();
    }
    return true;
  }

  // All direct progressive files must use the same Worker relay as KissKH.
  // Stremio does not consistently send the provider's Referer, and many
  // hosts reject direct playback or byte-range seeks without it.
    const workerBase = (env?.WORKER_BASE_URL || "https://stremio-doramas.yana-stoya8.workers.dev").trim().replace(/\/+$/, "");
  const relayDirectMp4 = (mediaUrl: string, group: string, hostLabel: string) => {
    const target = new URL("/proxy/mp4", workerBase);
    target.searchParams.set("url", mediaUrl);
    target.searchParams.set("ref", embed);
    add({
      url: target.toString(),
      name: `${label} MP4`,
      title: `▶ ${hostLabel} — ${label}`,
      behaviorHints: {
        notWebReady: false,
        filename: `${epSlug}.mp4`,
        bingeGroup: `${prefix}-${group}`,
      },
    });
  };

  if (embed.includes("mp4upload.com")) {
    const u = await extractMp4upload(embed);
    if (u) {
      relayDirectMp4(u, "mp4upload", "mp4upload");
      return true;
    }
    ext();
    return false;
  }

  if (embed.includes("hexload.com")) {
    const u = await extractHexload(embed);
    if (u) {
      relayDirectMp4(u, "hexload", "hexload");
      return true;
    }
    ext();
    return false;
  }

  // Directo conocido (solo kdramasplay lo tenía; inofensivo para las demás).
  if (embed.includes("pixeldrain.com")) {
    const idM = embed.match(/pixeldrain\.com\/(?:u|l)\/([a-zA-Z0-9]+)/);
    if (idM) {
      relayDirectMp4(`https://pixeldrain.com/api/file/${idM[1]}`, "pixeldrain", "pixeldrain");
      return true;
    }
    ext();
    return false;
  }

  // Hosts con extractor verificado en mediaflow-proxy-light (mixdrop…):
  // la URL apunta al /extractor/video.<ext> con redirect al proxy. Antes
  // estos embeds caían a BYSE_SHAPE_RE (/e/<code>) y el relay Deno tenía
  // que responder 502 "no compatible".
  if (mediaflowHostForEmbed(embed)) {
    const mf = mediaflowFromEnv(env);
    const target = mediaflowHostForEmbed(embed)!;
    if (mf) {
      add({
        url: mediaflowExtractorUrl(mf, target.host, embed, target.ext),
        name: `${label} ${target.ext === "m3u8" ? "HLS" : "MP4"}`,
        title: `▶ ${target.label} — ${label}`,
        behaviorHints: {
          notWebReady: false,
          filename: `${epSlug}.${target.ext}`,
          bingeGroup: `${prefix}-${target.binge}`,
        },
      });
      return true;
    }
  }

  // Uqload uses generic HLS metadata rather than the Byse API. Route it
  // through the Worker resolver so /e/<code> does not get misclassified.
  if (embed.toLowerCase().includes("uqload")) {
    const workerBase = (env?.WORKER_BASE_URL || "https://stremio-doramas.yana-stoya8.workers.dev").trim().replace(/\/+$/, "");
    add({
      url: `${workerBase}/proxy/streamwish?url=${encodeURIComponent(embed)}`,
      name: `${label} HLS`,
      title: `▶ uqload — ${label}`,
      behaviorHints: {
        notWebReady: false,
        filename: `${epSlug}.m3u8`,
        bingeGroup: `${prefix}-uqload`,
      },
    });
    return true;
  }

  // DoramaExpress tabs include Filemoon, Earnvid, Abyss and Ok.ru.
  // Resolve the page before exposing a stream. Never manufacture both HLS and
  // MP4 candidates from one embed: only advertise the format actually found.
  const genericHost = ["filemoon", "earnvid", "morencius", "abyss", "odnoklassniki", "ok.ru"].some((host) =>
    embed.toLowerCase().includes(host)
  );
  if (genericHost) {
    try {
      const html = await fetchHtml(embed, env);
      const media = findMediaUrl(html);
      if (media) {
    const workerBase = (env?.WORKER_BASE_URL || "https://stremio-doramas.yana-stoya8.workers.dev").trim().replace(/\/+$/, "");
        const route = media.isHls ? "/proxy/m3u8" : "/proxy/mp4";
        const target = new URL(route, workerBase);
        target.searchParams.set("url", media.url);
        target.searchParams.set("ref", embed);
        add({
          url: target.toString(),
          name: `${label} ${media.isHls ? "HLS" : "MP4"}`,
          title: `▶ ${hostFromEmbed(embed)} — ${label}`,
          behaviorHints: {
            notWebReady: false,
            filename: `${epSlug}.${media.isHls ? "m3u8" : "mp4"}`,
            bingeGroup: `${prefix}-generic-${media.isHls ? "hls" : "mp4"}`,
          },
        });
      }
    } catch { /* unresolved embed is deliberately omitted */ }
    return true;
  }



  ext();
  return false;
}
