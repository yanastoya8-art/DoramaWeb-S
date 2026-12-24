import { CHROME_UA, MOBILE_UA, netFetch } from "./http";
import { fetchHtml } from "./fetchHtml";
import { renderPageDiagnostic } from "./render";
import { hostFromEmbed, BYSE_SHAPE_RE, DOOD_HOSTS_RE, STREAMWISH_HOSTS_RE, normalizeLuluEmbedUrl } from "./hosts";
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
    let html = "";
    // First request the embed with DoramaExpress as the parent Referer. This
    // often exposes the player bootstrap directly and avoids spending the
    // limited Browser Rendering quota for a simple Dood page fetch.
    try {
      const response = await netFetch("direct", embedUrl, {
        headers: {
          "User-Agent": CHROME_UA,
          Referer: "https://doramaexpress.com/",
          Origin: "https://doramaexpress.com",
          Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
        },
        redirect: "follow",
        signal: AbortSignal.timeout(8000),
      });
      if (response.ok) html = await response.text();
    } catch (error) {
      console.log("[dood] direct embed fetch failed", String(error).slice(0, 160));
    }

    // If the raw page does not expose a source, wait for the player to inject
    // its signed MP4 in a real browser. Fall back to the shared fetch cascade
    // only when neither direct nor rendered HTML contains player bootstrap.
    const hasDoodSource = (value: string) =>
      /<(?:video|source)\b/i.test(value) || /\/pass_md5\//i.test(value);
    if (!hasDoodSource(html) && env) {
      try {
        const rendered = await renderPageDiagnostic(embedUrl, env, {
          referer: "https://doramaexpress.com/",
          wait: "load",
          waitForSelector: "video[src], video source[src], iframe[src]",
          clickText: ["Play", "Reproducir"],
          timeoutMs: 18000,
        });
        if (rendered.html) html = rendered.html;
        if (html) console.log("[dood] browser player HTML acquired", html.length, "bytes");
      } catch (error) {
        console.log("[dood] browser player render failed", String(error).slice(0, 180));
      }
    }
    if (!hasDoodSource(html)) html = await fetchHtml(embedUrl, env);
    // When Browser Rendering is rate-limited, try free public HTML relays for
    // the static Dood bootstrap. The pass_md5 path is enough to construct the
    // signed MP4 without executing the player JavaScript.
    if (!hasDoodSource(html)) {
      const encodedEmbed = encodeURIComponent(embedUrl);
      const relays = [
        `https://api.allorigins.win/raw?url=${encodedEmbed}`,
        `https://api.codetabs.com/v1/proxy?quest=${encodedEmbed}`,
        `https://corsproxy.io/?${encodedEmbed}`,
      ];
      for (const relayUrl of relays) {
        try {
          const relay = await netFetch("proxy", relayUrl, {
            headers: { "User-Agent": CHROME_UA },
            signal: AbortSignal.timeout(7000),
          });
          if (!relay.ok) continue;
          const candidate = (await relay.text()).replaceAll("\\/", "/");
          if (candidate.length > 200 && hasDoodSource(candidate)) {
            html = candidate;
            console.log("[dood] bootstrap recovered through public relay", new URL(relayUrl).hostname);
            break;
          }
        } catch {
          // Continue to the next free relay.
        }
      }
    }
    // Browser Rendering can execute the Dood player and expose its final
    // signed MP4 directly on the video element, without leaving /pass_md5
    // in the rendered DOM. Prefer that live URL when present.
    const renderedVideo = html.match(/<(?:video|source)\b[^>]*\bsrc=["']([^"']+)["']/i)?.[1];
    // Browser Rendering can capture the signed MP4 request even when the
    // player keeps its source only in JavaScript/currentSrc, not a DOM attr.
    const renderedCandidates = [
      renderedVideo || "",
      ...(html.match(/https?:\/\/[^\s"'<>\\]+/gi) || []),
    ];
    for (const candidate of renderedCandidates) {
      try {
        const media = new URL(candidate.replace(/&amp;/gi, "&").replace(/\\u0026/gi, "&"));
        if (
          media.protocol === "https:" &&
          /(^|\.)cloudatacdn\.com$/i.test(media.hostname) &&
          media.searchParams.has("token") &&
          media.searchParams.has("expiry")
        ) return media.toString();
      } catch { /* ignore non-media URLs and continue */ }
    }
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
    // The /pass_md5 endpoint returns the CDN base as plain text. Reuse this
    // response body; fetching the same URL again through fetchHtml could hit a
    // different edge/challenge and discard a valid one-time response.
    let base = (await r.text()).trim();
    if (!base.startsWith("http")) {
      try {
        base = (await fetchHtml(`${origin}${m[0]}`, env)).trim();
      } catch {
        return null;
      }
    }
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

/** Fast availability check for Lulu uploads. The provider can leave dead
 * embed codes in its episode page; the canonical /dl endpoint returns a short
 * HTML message ("File is no longer available as it ...") for those codes.
 * Cache only explicit dead/alive results so stream lists omit dead uploads
 * without invoking Browser Rendering or repeating failed player requests. */
async function isLuluUploadUnavailable(embedUrl: string, env?: Env): Promise<boolean> {
  if (!env?.STREAM_CACHE) {
    console.log("[streams] Lulu availability preflight has no STREAM_CACHE binding");
    return false;
  }
  try {
    const embed = normalizeLuluEmbedUrl(embedUrl).replace(/\/(?:f|d|v)\/([a-z0-9-]+)/i, "/e/$1");
    const parsed = new URL(embed);
    const fileCode = parsed.pathname.match(/^\/(?:e|d|f|v)\/([a-z0-9-]+)/i)?.[1];
    if (!fileCode) return false;
    const cacheKey = "lulu-health:v4:" + fileCode;
    const cached = await env.STREAM_CACHE.get(cacheKey);
    if (cached === "dead") {
      console.log("[streams] skipped cached expired Lulu upload " + fileCode);
      return true;
    }

    const deadFileMessage = /file\s+is\s+no\s+longer\s+available|no\s+longer\s+available|file\s+(?:has\s+been\s+)?(?:deleted|removed)|file\s+not\s+found/i;
    const playerConfig = /eval\s*\(|sources?\s*[:=]|file\s*[:=]|\.m3u8/i;
    const check = async (origin: string, referer: string): Promise<"dead" | "ok" | "unknown"> => {
      const response = await netFetch("direct", origin + "/dl", {
        method: "POST",
        headers: {
          "User-Agent": CHROME_UA,
          "Accept-Language": "es-MX,es;q=0.9,en-US;q=0.8,en;q=0.7",
          Referer: referer,
          Origin: origin,
          Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ op: "embed", file_code: fileCode, auto: "1" }).toString(),
        redirect: "follow",
        signal: AbortSignal.timeout(6000),
      });
      const body = await response.text();
      const normalizedBody = body.replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;/gi, " ").replace(/\s+/g, " ").trim();
      if (deadFileMessage.test(normalizedBody)) {
        console.log("[streams] Lulu upload explicitly unavailable " + fileCode + " via " + new URL(origin).hostname);
        return "dead";
      }
      if (response.ok && playerConfig.test(body)) return "ok";
      console.log("[streams] Lulu availability inconclusive " + fileCode + " HTTP " + response.status + " body=" + normalizedBody.slice(0, 100));
      return "unknown";
    };

    // Probe Lulu's canonical edge first. Alias hosts often answer HTTP 530
    // or serve a stale player shell even when the upload has been deleted;
    // the canonical /dl endpoint is the authoritative availability signal.
    const canonical = new URL(embed);
    canonical.hostname = "luplaylu.com";
    let status = await check(canonical.origin, canonical.toString());
    if (status === "unknown" && parsed.hostname !== canonical.hostname) {
      status = await check(parsed.origin, embed);
    }
    if (status === "dead") {
      await env.STREAM_CACHE.put(cacheKey, "dead", { expirationTtl: 6 * 60 * 60 });
      return true;
    }
    // Do not cache positive results: Lulu can delete/disable an upload while
    // its episode page still advertises the same embed code. Re-check each
    // newly requested stream list; only explicit dead results are cached.
    if (status === "ok") {
      console.log("[streams] Lulu upload currently available " + fileCode);
    }
  } catch (error) {
    console.log("[streams] Lulu availability preflight skipped: " + String(error).slice(0, 180));
  }
  return false;
}

export async function extractStreamwish(embedUrl: string, env?: Env, onDiagnostic?: (message: string) => void): Promise<string | null> {
  const diagnostic = (message: string) => { console.error("[streamwish]", message); onDiagnostic?.(message); };
  try {
    const embed = normalizeLuluEmbedUrl(embedUrl).replace(/\/(?:f|d|v)\/([a-z0-9-]+)/i, "/e/$1");
    const parsedEmbed = new URL(embed);
    const origin = parsedEmbed.origin;
    let html = "";

    // Lulu's public player also exposes its packed player configuration through
    // the legacy /dl form endpoint. This avoids loading the challenged embed
    // document (which can return 530 or reset connections from server egress).
    // The endpoint is same-origin and the file code comes only from the embed path.
    const fileCode = parsedEmbed.pathname.match(/^\/(?:e|d|f|v)\/([a-z0-9-]+)/i)?.[1];
    if (fileCode) {
      try {
        const form = new URLSearchParams({ op: "embed", file_code: fileCode, auto: "1" });
        const response = await netFetch("direct", origin + "/dl", {
          method: "POST",
          headers: {
            "User-Agent": CHROME_UA,
            "Accept-Language": "es-MX,es;q=0.9,en-US;q=0.8,en;q=0.7",
            Referer: embed,
            Origin: origin,
            Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: form.toString(),
          redirect: "follow",
          signal: AbortSignal.timeout(12000),
        });
        if (response.ok) {
          const body = await response.text();
          if (/eval\s*\(|sources?\s*[:=]|file\s*[:=]|\.m3u8/i.test(body)) {
            html = body;
            diagnostic("Lulu /dl endpoint returned player configuration (" + body.length + " bytes)");
          } else {
            diagnostic("Lulu /dl endpoint HTTP " + response.status + " without player configuration (" + body.length + " bytes): " + body.slice(0, 220).replace(/\\s+/g, " "));
          }
        } else {
          diagnostic("Lulu /dl endpoint HTTP " + response.status);
        }
      } catch (error) {
        diagnostic("Lulu /dl endpoint failed: " + String(error).slice(0, 220));
      }
    }

    // Some Lulu aliases reject /dl from Worker egress while the shared
    // luplaylu.com edge still serves the same file code. Try exactly one
    // canonical edge fallback (not a mirror fan-out) before the challenged
    // embed page, and keep the original embed URL for the final HLS Referer.
    if (!html && /(^|\.)(?:lulustream\.com|luluvid\.com|luluvdo\.com|luluvido\.com|lulu\.st)$/i.test(parsedEmbed.hostname) &&
        parsedEmbed.hostname.toLowerCase() !== "luplaylu.com") {
      try {
        const fallbackEmbed = new URL(embed);
        fallbackEmbed.hostname = "luplaylu.com";
        const fallbackOrigin = fallbackEmbed.origin;
        const form = new URLSearchParams({ op: "embed", file_code: fileCode || "", auto: "1" });
        const response = await netFetch("direct", fallbackOrigin + "/dl", {
          method: "POST",
          headers: {
            "User-Agent": CHROME_UA,
            "Accept-Language": "es-MX,es;q=0.9,en-US;q=0.8,en;q=0.7",
            Referer: fallbackEmbed.toString(),
            Origin: fallbackOrigin,
            Accept: "text/html,application/xhtml+xml,*/*;q=0.8",
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: form.toString(),
          redirect: "follow",
          signal: AbortSignal.timeout(10000),
        });
        if (response.ok) {
          const body = await response.text();
          if (/eval\s*\(|sources?\s*[:=]|file\s*[:=]|\.m3u8/i.test(body)) {
            html = body;
            diagnostic("Lulu canonical edge /dl resolved " + parsedEmbed.hostname + " via luplaylu.com (" + body.length + " bytes)");
          } else {
            diagnostic("Lulu canonical edge /dl HTTP " + response.status + " without player config (" + body.length + " bytes): " + body.slice(0, 220).replace(/\s+/g, " "));
          }
        } else {
          diagnostic("Lulu canonical edge /dl HTTP " + response.status + " via luplaylu.com");
        }
      } catch (error) {
        diagnostic("Lulu canonical edge /dl failed: " + String(error).slice(0, 220));
      }
    }

    // Fall back to the embed document only when the independent /dl endpoint
    // did not return player configuration.
    if (!html) {
      try {
        const acquired = await fetchHtml(embed, env, {
          allowShort: true,
          requireMatch: (page) =>
            /cdn-tnmr|tnmr\.org|premilkyway|acek-cdn|\.m3u8|jwplayer|player\s*[:=]|sources?\s*[:=]|eval\s*\(/i.test(page),
        });
        if (acquired && acquired.length > html.length) html = acquired;
        diagnostic("fetchHtml returned candidate HTML (" + acquired.length + " bytes)");
      } catch (error) {
        diagnostic("fetchHtml failed: " + String(error).slice(0, 360));
      }
    }

    // fetchHtml already performs the single controlled challenge-host
    // browser/direct attempt. Do not multiply that with three more embed
    // requests: Lulu rate-limits these retries and returns the same short shell.
    const headerVariants: Record<string, string>[] = [
      { "User-Agent": CHROME_UA, Referer: embed, Origin: origin, Accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
    ];
    if (!html) for (const headers of headerVariants) {
      try {
        const response = await netFetch("direct", embed, {
          headers,
          redirect: "follow",
          signal: AbortSignal.timeout(12000),
        });
        if (!response.ok) {
          diagnostic("direct embed response HTTP " + response.status);
          continue;
        }
        const body = await response.text();
        const isPlayerPage =
          /cdn-tnmr|premilkyway|acek-cdn|\.m3u8|jwplayer|player\s*[:=]|sources?\s*[:=]|eval\s*\(/i.test(body);
        diagnostic("direct embed HTTP " + response.status + ", " + body.length + " bytes, playerPattern=" + isPlayerPage);
        if (isPlayerPage) {
          if (body.length >= html.length) html = body;
          break;
        }
        // Do not overwrite a better browser/relay result with a larger
        // anti-bot challenge page.
        if (!html && body.length > 0) html = body;
      } catch (error) {
        diagnostic("direct embed fetch threw: " + String(error).slice(0, 140));
      }
    }
    if (!html) { diagnostic("no HTML acquired"); return null; }

    let decoded = html
      .replace(/&amp;/gi, "&")
      .replace(/&quot;|&#34;|&#x22;/gi, '"')
      .replace(/&#x2f;|&#47;/gi, "/")
      .replace(/\\u0026/gi, "&")
      .replace(/\\u003d/gi, "=")
      .replace(/\\u002f/gi, "/")
      .replace(/\\\//g, "/")
      .replace(/\\x3a/gi, ":")
      .replace(/\\x2f/gi, "/");
    try {
      decoded = decodeURIComponent(decoded.replace(/%(?![0-9a-f]{2})/gi, "%25"));
    } catch { /* keep partially decoded player source */ }

    const unpacked = unpackPacker(decoded) || decoded;
    const candidates: string[] = [];
    const add = (value: string | undefined) => {
      if (!value) return;
      let candidate = value.trim().replace(/\\\//g, "/").replace(/&amp;/gi, "&");
      if (candidate.startsWith("//")) candidate = "https:" + candidate;
      if (!/^https?:\/\//i.test(candidate)) return;
      try {
        const media = new URL(candidate);
        const host = media.hostname.toLowerCase();
        const allowed =
          /(^|\.)(premilkyway\.com|acek-cdn\.com|devcorp\.me|tnmr\.org)$/i.test(host) ||
          /cdn-tnmr/i.test(host);
        if (media.protocol !== "https:" || !allowed) return;
        if (/\.m3u8(?:$|[?#])/i.test(media.href) || /cdn-tnmr/i.test(host)) {
          candidates.push(media.href);
        }
      } catch { /* malformed player field */ }
    };

    for (const match of unpacked.matchAll(
      /["']?(?:file|src|url|hls\d*|sources?|playlist|hlsUrl)["']?\s*[:=]\s*["']([^"'<>]{8,4096})["']/gi
    )) add(match[1]);
    for (const match of unpacked.matchAll(/(?:https?:)?\/\/[^"'\s<>]+/gi)) add(match[0]);

    // The explicit player fields (file/src/url/hls/playlist/sources) are
    // collected before incidental script URLs above. Select a real playlist
    // from that ordered set; never mistake an arbitrary CDN URL for a stream.
    const unique = [...new Set(candidates)];
    if (!unique.length) {
      console.error(
        "[streamwish] no allowed CDN URL",
        parsedEmbed.hostname,
        "bytes=",
        html.length,
        "packed=",
        unpacked !== decoded,
        html.slice(0, 500).replace(/\s+/g, " ")
      );
      return null;
    }
    const master = unique.find((value) => /\.m3u8(?:$|[?#])/i.test(value));
    if (!master) {
      diagnostic("player configuration contained no explicit HLS master playlist");
      return null;
    }
    diagnostic("resolved " + unique.length + " CDN candidate(s); selected structured HLS master");
    return master;
  } catch (error) {
    diagnostic("extractor threw: " + String(error).slice(0, 160));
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
    .replace(/&#x3a;|&#58;/gi, ":")
    .replace(/\\u0026/gi, "&")
    .replace(/\\u003d/gi, "=")
    .replace(/\\u002f/gi, "/")
    .replace(/\\\//g, "/");
}

function mediaFromSourcesArray(source: string): { url: string; isHls: boolean; quality?: string; audioLanguage?: string } | null {
  const match = source.match(/["']?sources["']?\s*[:=]\s*(\[[\s\S]*?\])(?=\s*[,;)}]|$)/i);
  if (!match) return null;
  const block = match[1];
  const objects = [...block.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]);
  const candidates: { url: string; isHls: boolean; quality?: string; audioLanguage?: string }[] = [];
  for (const object of objects) {
    const url = object.match(/["']?(?:file|src|url)["']?\s*:\s*["']([^"']+)["']/i)?.[1];
    if (!url || !/^https?:\/\//i.test(url) || isDecoyUrl(url)) continue;
    const type = object.match(/["']?type["']?\s*:\s*["']([^"']+)["']/i)?.[1]?.toLowerCase() || "";
    const isHls = /\.m3u8(?:$|[?#])/i.test(url) || /mpegurl|m3u8|hls/.test(type);
    const isMp4 = /\.mp4(?:$|[?#])/i.test(url) || /video\/mp4/.test(type);
    if (isHls || isMp4) candidates.push({ url, isHls, ...streamMediaInfo(url, object) });
  }
  const hls = candidates.find((candidate) => candidate.isHls);
  if (hls) return hls;
  if (candidates.length) return candidates[0];
  // Older Uqload players use sources: ["https://..."].
  const strings = [...block.matchAll(/["'](https?:\/\/[^"'\s<>]+)["']/gi)].map((m) => m[1]);
  const selected = strings.find((url) => /\.m3u8(?:$|[?#])/i.test(url) && !isDecoyUrl(url))
    || strings.find((url) => /\.mp4(?:$|[?#])/i.test(url) && !isDecoyUrl(url));
  return selected ? { url: selected, isHls: /\.m3u8(?:$|[?#])/i.test(selected), ...streamMediaInfo(selected, block) } : null;
}

function normalizeQuality(value: unknown): string {
  const raw = String(value ?? "").trim().toLowerCase().replace(/[_-]+/g, " ");
  const numeric = raw.match(/(?:^|\D)(2160|1440|1080|720|576|480|360)p?(?:\D|$)/)?.[1];
  if (numeric) return numeric + "p";
  if (/\b(?:4k|uhd)\b/.test(raw)) return "2160p";
  if (/\b(?:full hd|fhd)\b/.test(raw)) return "1080p";
  if (/\bhd\b/.test(raw)) return "720p";
  if (/\bsd\b/.test(raw)) return "480p";
  return "";
}

function normalizeAudioLanguage(value: unknown): string {
  const raw = String(value ?? "").trim().toLowerCase().replace(/_/g, "-");
  const map: Record<string, string> = {
    es: "Spanish", spa: "Spanish", "es-es": "Spanish", "es-419": "Spanish",
    español: "Spanish", castellano: "Spanish", spanish: "Spanish",
    latino: "Spanish (Latino)", "spanish latino": "Spanish (Latino)", "español latino": "Spanish (Latino)",
    en: "English", eng: "English", english: "English",
    ja: "Japanese", jpn: "Japanese", japanese: "Japanese",
    ko: "Korean", kor: "Korean", korean: "Korean",
    zh: "Chinese", zho: "Chinese", chinese: "Chinese",
    pt: "Portuguese", por: "Portuguese", portuguese: "Portuguese",
    fr: "French", fra: "French", french: "French",
    de: "German", deu: "German", german: "German",
    it: "Italian", ita: "Italian", italian: "Italian",
    ru: "Russian", rus: "Russian", russian: "Russian",
  };
  return map[raw] || map[raw.split("-")[0]] || "";
}

/** Read only explicit provider fields. URL paths are not reliable evidence
 * for quality, and generic language fields can describe subtitle tracks. */
export function streamMediaInfo(_url: string, context = ""): { quality: string; audioLanguage: string } {
  let quality = "";
  const audioValues = new Set<string>();
  const explicitAudioKeys = new Set([
    "audiolanguage", "audio_language", "audiolang", "audio_lang",
    "languageaudio", "language_audio", "dublanguage", "dub_language",
    "audiotracklanguage", "audio_track_language", "audio_track", "audiotrack",
  ]);
  const qualityKeys = new Set([
    "quality", "resolution", "videoquality", "video_quality",
    "maxheight", "height", "video_resolution", "videoresolution", "res",
  ]);
  const addAudio = (value: unknown) => {
    if (typeof value !== "string" && typeof value !== "number") return;
    const language = normalizeAudioLanguage(String(value));
    if (language) audioValues.add(language);
  };
  // Provider APIs often return nested JSON: a top-level lang may describe
  // subtitles, while tracks[].language is audio only when kind/type says audio.
  // Parse structure first so subtitle metadata cannot leak into the audio label.
  try {
    const parsed: unknown = JSON.parse(context);
    const visit = (value: unknown, audioTrackContext = false, depth = 0): void => {
      if (depth > 8 || value == null) return;
      if (Array.isArray(value)) {
        for (const item of value) visit(item, audioTrackContext, depth + 1);
        return;
      }
      if (typeof value !== "object") return;
      const obj = value as Record<string, unknown>;
      const kind = String(obj.kind ?? obj.type ?? obj.trackType ?? obj.track_type ?? "").toLowerCase();
      const isSubtitle = /subtitle|caption|text/.test(kind);
      const isAudio = !isSubtitle && (/audio/.test(kind) || audioTrackContext);
      for (const [key, field] of Object.entries(obj)) {
        const normalizedKey = key.replace(/[-\s]/g, "_").toLowerCase();
        if (!quality && qualityKeys.has(normalizedKey)) quality = normalizeQuality(field);
        if (explicitAudioKeys.has(normalizedKey)) {
          if (Array.isArray(field)) field.forEach(addAudio);
          else if (typeof field === "object" && field) {
            const track = field as Record<string, unknown>;
            addAudio(track.language ?? track.lang ?? track.code ?? track.label);
          } else addAudio(field);
        } else if (isAudio && /^(?:lang|language|code|label)$/.test(normalizedKey)) {
          addAudio(field);
        }
        if (field && typeof field === "object") {
          const childIsTrackList = /^(?:tracks|tracklist|track_list|streams|audio_tracks)$/.test(normalizedKey);
          visit(field, isAudio || childIsTrackList, depth + 1);
        }
      }
      // A generic language field is accepted at the root only when no
      // subtitle/caption structure is present anywhere in this payload.
      if (depth === 0 && !/subtitle|subtitles|caption|captions/i.test(context)) {
        addAudio(obj.lang);
        addAudio(obj.language);
      }
    };
    visit(parsed);
  } catch {
    // Non-JSON player configs are handled by the conservative text fallback.
  }
  if (!quality) {
    const qualityField = context.match(/(?<![A-Za-z])["']?(?:quality|resolution|videoQuality|video_quality|maxHeight|height|video_resolution|videoResolution|res)["']?\s*[:=]\s*["']?([^"',}\]]{1,32})/i)?.[1];
    quality = normalizeQuality(qualityField);
  }
  const hasSubtitleContext = /subtitle|subtitles|caption|captions/i.test(context);
  const patterns = [
    /(?<![A-Za-z])["']?(?:audioLanguage|audio_language|audioLang|audio_lang|languageAudio|language_audio|dubLanguage|dub_language|audioTrackLanguage|audio_track_language|audio_track|audioTrack)["']?\s*[:=]\s*(?:["']([^"']+)["']|\[([^\]]+)\])/gi,
    ...(!hasSubtitleContext ? [/(?<![A-Za-z])["']?(?:lang|language)["']?\s*[:=]\s*(?:["']([^"']+)["']|\[([^\]]+)\])/gi] : []),
  ];
  for (const pattern of patterns) {
    for (const match of context.matchAll(pattern)) {
      const raw = match[1] || match[2] || "";
      for (const value of raw.split(/[,|]/)) addAudio(value.replace(/["']/g, "").trim());
    }
  }
  return { quality, audioLanguage: [...audioValues].join(" / ") };
}

/** Parse actual HLS master-playlist metadata. These values describe the
 * delivered stream, not the embed page or subtitle tracks. */
export function parseHlsMetadata(playlist: string): { quality: string; audioLanguage: string } {
  const resolutionHeights: number[] = [];
  const namedHeights: number[] = [];
  const providerHeights: number[] = [];
  for (const match of playlist.matchAll(/#EXT-X-STREAM-INF:([^\r\n]*)/gi)) {
    const attrs = match[1];
    // RESOLUTION is the authoritative encoded variant size. Do not let a
    // stale provider QUALITY/NAME label override the actual pixel dimensions.
    const resolution = attrs.match(/(?:^|,)RESOLUTION=(\d+)x(\d+)/i);
    if (resolution) resolutionHeights.push(Number(resolution[2]));
    const name = attrs.match(/(?:^|,)NAME="([^"]+)"/i)?.[1];
    const namedHeight = name?.match(/(?:^|[^0-9])(2160|1440|1080|720|576|480|360)p?(?:$|[^0-9])/i)?.[1];
    if (namedHeight) namedHeights.push(Number(namedHeight));
    const providerQuality = attrs.match(/(?:^|,)QUALITY=([^,]+)/i)?.[1]?.replace(/["']/g, "").toLowerCase();
    const qualityHeight: Record<string, number> = {
      "4k": 2160, uhd: 2160, "2160p": 2160, "1440p": 1440,
      "1080p": 1080, fhd: 1080, fullhd: 1080, "720p": 720,
      hd: 720, "576p": 576, "480p": 480, sd: 480, "360p": 360,
    };
    if (providerQuality && qualityHeight[providerQuality]) providerHeights.push(qualityHeight[providerQuality]);
  }
  // Prefer measured variant dimensions; use human-readable labels only when
  // the playlist omits RESOLUTION altogether. Always show the maximum.
  const heights = resolutionHeights.length ? resolutionHeights
    : namedHeights.length ? namedHeights : providerHeights;
  const maxHeight = heights.length ? Math.max(...heights.filter((height) => Number.isFinite(height) && height > 0)) : 0;
  const quality = maxHeight ? (maxHeight >= 2160 ? "2160p" : maxHeight >= 1440 ? "1440p" : maxHeight >= 1080 ? "1080p" : maxHeight >= 720 ? "720p" : maxHeight >= 576 ? "576p" : maxHeight >= 480 ? "480p" : "360p") : "";
  const languageNames: Record<string, string> = {
    es: "Spanish", spa: "Spanish", "es-es": "Spanish", "es-419": "Spanish",
    español: "Spanish", castellano: "Spanish", latino: "Spanish (Latino)", spanish: "Spanish",
    en: "English", eng: "English", english: "English",
    ja: "Japanese", jpn: "Japanese", japanese: "Japanese",
    ko: "Korean", kor: "Korean", korean: "Korean",
    zh: "Chinese", zho: "Chinese", chinese: "Chinese",
    pt: "Portuguese", por: "Portuguese", portuguese: "Portuguese",
    fr: "French", fra: "French", french: "French",
    de: "German", deu: "German", german: "German",
    it: "Italian", ita: "Italian", italian: "Italian",
    ru: "Russian", rus: "Russian", russian: "Russian"
  };
  const languages = new Set<string>();
  for (const match of playlist.matchAll(/#EXT-X-MEDIA:([^\r\n]*)/gi)) {
    const attrs = match[1];
    if (!/(?:^|,)TYPE=AUDIO(?:,|$)/i.test(attrs)) continue;
    const code = attrs.match(/(?:^|,)LANGUAGE="?([^",]+)"?/i)?.[1]?.trim().toLowerCase().replace(/_/g, "-");
    const name = attrs.match(/(?:^|,)NAME="([^"]+)"/i)?.[1]?.trim().toLowerCase();
    const language = (code && (languageNames[code] || languageNames[code.split("-")[0]]))
      || (name && languageNames[name]) || "";
    if (language) languages.add(language);
  }
  return { quality, audioLanguage: [...languages].join(" / ") };
}

/** Fetch metadata from the actual HLS URL with the same site Referer used
 * for playback. Failure is non-fatal: omit unknown labels rather than guess. */
export async function inspectHlsMetadata(url: string, referer: string): Promise<{ quality: string; audioLanguage: string }> {
  let origin = "";
  try { origin = new URL(referer).origin; } catch { return { quality: "", audioLanguage: "" }; }
  // CDNs such as OK.ru accept the player request with a root Referer even
  // when the nested embed Referer is rejected. Try both request shapes before
  // silently dropping metadata; playback itself remains independent.
  const attempts: Record<string, string>[] = [
    {
      "User-Agent": CHROME_UA,
      Referer: referer,
      Origin: origin,
      Accept: "application/vnd.apple.mpegurl, application/x-mpegURL, */*;q=0.8",
    },
    {
      "User-Agent": CHROME_UA,
      Referer: origin + "/",
      Accept: "application/vnd.apple.mpegurl, application/x-mpegURL, */*;q=0.8",
    },
    {
      "User-Agent": CHROME_UA,
      Accept: "application/vnd.apple.mpegurl, application/x-mpegURL, */*;q=0.8",
    },
  ];
  for (let i = 0; i < attempts.length; i++) {
    try {
      const response = await netFetch("hls-metadata-" + (i + 1), url, {
        headers: attempts[i],
        redirect: "follow",
        signal: AbortSignal.timeout(3500),
      });
      if (!response.ok) continue;
      const type = response.headers.get("content-type") || "";
      if (/text\/html/i.test(type)) continue;
      const body = await response.text();
      if (!body.trimStart().startsWith("#EXTM3U")) continue;
      const metadata = parseHlsMetadata(body);
      if (metadata.quality || metadata.audioLanguage) return metadata;
    } catch { /* try the alternate CDN Referer */ }
  }
  return { quality: "", audioLanguage: "" };
}


export function findMediaUrl(html: string): { url: string; isHls: boolean; quality?: string; audioLanguage?: string } | null {
  // OK.ru serializes player configuration as HTML-escaped JSON. Decode
  // entities before scanning so the URL match ends at its closing quote.
  const source = decodeHtmlEntitiesForMedia(html);
  // StreamWish mirrors often hide the JWPlayer file URL inside Dean Edwards
  // packed JavaScript. fetchHtml may reach these pages through a browser or
  // fallback proxy, so unpack here as well as in the direct StreamWish path.
  const unpacked = unpackPacker(source);
  if (unpacked && unpacked !== source) {
    const decoded = findMediaUrl(unpacked);
    if (decoded) return decoded;
  }
  const jm = source.match(
    /<script\s+type="application\/json">([\s\S]*?)<\/script>/
  );
  if (jm) {
    const voe = decodeVoe(jm[1].trim());
    if (voe && !isDecoyUrl(voe.url)) return voe;
  }
  const taggedMedia =
    source.match(/<(?:video|source)\b[^>]*src="([^"]+)"/i)?.[1] ||
    source.match(/<meta\b[^>]*(?:property|name)="og:video(?::url)?"[^>]*content="([^"]+)"/i)?.[1];
  if (taggedMedia && !isDecoyUrl(taggedMedia)) {
    return { url: taggedMedia, isHls: /\.m3u8(?:$|\?)/i.test(taggedMedia), ...streamMediaInfo(taggedMedia) };
  }
  // Uqload uses JWPlayer sources as either string arrays or objects.
  const sourceArray = mediaFromSourcesArray(source);
  if (sourceArray) return sourceArray;
  const m3u8 = firstRealMatch(
    source,
    /https?:\/\/[^"'\s\\<>]+\.m3u8[^"'\s\\<>]*/
  );
  if (m3u8) return { url: m3u8, isHls: true, ...streamMediaInfo(m3u8) };
  const mf = firstRealMatch(
    source,
    /https:\/\/download\d+\.mediafire\.com[^"'\s\\<>]+/
  );
  if (mf) return { url: mf, isHls: false, ...streamMediaInfo(mf) };
  const mp4 = firstRealMatch(
    source,
    /https?:\/\/[^"'\s\\<>]+\.mp4[^"'\s\\<>]*/
  );
  if (mp4) return { url: mp4, isHls: false, ...streamMediaInfo(mp4) };
  return null;
}

export function findMediaUrls(html: string): { url: string; isHls: boolean; quality?: string; audioLanguage?: string }[] {
  const source = decodeHtmlEntitiesForMedia(html);
  const results: { url: string; isHls: boolean; quality?: string; audioLanguage?: string }[] = [];
  const seen = new Set<string>();
  const push = (url: string, context: string) => {
    if (!/^https?:\/\//i.test(url) || isDecoyUrl(url) || seen.has(url)) return;
    const isHls = /\.m3u8(?:$|[?#])/i.test(url);
    const isMp4 = /\.mp4(?:$|[?#])/i.test(url);
    if (!isHls && !isMp4) return;
    seen.add(url);
    results.push({ url, isHls, ...streamMediaInfo(url, context) });
  };
  const sourcesMatch = source.match(/["']?sources["']?\s*[:=]\s*(\[[\s\S]*?\])(?=\s*[,;)}]|$)/i);
  if (sourcesMatch) {
    for (const object of sourcesMatch[1].matchAll(/\{([^{}]*)\}/g)) {
      const body = object[1];
      const url = body.match(/["']?(?:file|src|url)["']?\s*:\s*["']([^"']+)["']/i)?.[1];
      if (url) push(url, body);
    }
  }
  for (const match of source.matchAll(/https?:\/\/[^"'\s<>\\]+\.(?:m3u8|mp4)(?:\?[^"'\s<>\\]*)?/gi)) {
    const start = source.lastIndexOf("{", match.index);
    const end = source.indexOf("}", match.index);
    const context = start >= 0 && end > match.index && end - start < 1200 ? source.slice(start, end + 1) : "";
    push(match[0], context);
  }
  return results;
}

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
  /** Explicit metadata supplied by the source API for this exact stream. */
  providerMetadata?: string;
  /** Env opcional: lo usa la ramas que pueden pasar por Browser Rendering. */
  env?: Env;
}): Promise<boolean> {
  const { embed, epSlug, label, prefix, denoBase, add, env } =
    args;
  // Do not return browser-only embed pages as if they were streams.
  // Unsupported or unresolved providers are omitted from Stremio's player list.
  const ext = () => {};

  // Production fan-out is intentionally restricted to the three requested
  // providers. KissKH direct API media is handled by KisskhSource itself;
  // this shared embed resolver may only process OK.ru and Pixeldrain links.
  // This guard runs before any provider fetch/render/probe, so disabled
  // providers are never scraped or searched as a side effect of stream lookup.
  if (["dlat", "dplay", "yandi", "dflix", "tudorama", "dyt", "dsub", "kisskh", "korg", "kclub", "dexpress"].includes(prefix)) {
    let host = "";
    try { host = new URL(embed).hostname.toLowerCase(); } catch { return true; }
    const allowed =
      host === "ok.ru" || host.endsWith(".ok.ru") ||
      host === "odnoklassniki.ru" || host.endsWith(".odnoklassniki.ru") ||
      host === "pixeldrain.com" || host.endsWith(".pixeldrain.com");
    if (!allowed) {
      console.log("[streams] skipped disabled provider before extraction: " + host);
      return true;
    }
  }

  // Providers confirmed unplayable in live Stremio tests are deliberately
  // suppressed. Do not expose their browser-only embed pages as stream URLs.
  // This is a provider-level denylist, independent of the catalog source.
  if (/uqload|morencius|streamwish|embedwish|wishfast|sfastwish|swishsrv|streamaly|streamis|flaswish|loklok/i.test(embed)) {
    console.log("[streams] disabled unplayable provider: " + hostFromEmbed(embed));
    return true;
  }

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
      if (prefix === "dexpress") {
        try {
          const check = await netFetch("direct", u, {
            headers: {
              "User-Agent": CHROME_UA,
              "Referer": embed,
              "Origin": origin,
              "Range": "bytes=0-31",
              "Accept": "video/mp4, application/octet-stream, */*;q=0.8",
            },
            redirect: "follow",
            signal: AbortSignal.timeout(7000),
          });
          const type = (check.headers.get("content-type") || "").toLowerCase();
          const valid = check.ok && (type.includes("video/mp4") || type.includes("application/octet-stream"));
          await check.body?.cancel().catch(() => {});
          if (!valid) return true;
        } catch { return true; }
      }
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

  // Byse tabs (including rotating Byse hostnames) must be resolved and
  // played through the same Deno egress: their signed HLS token is ASN-bound.
  // Deno /byse performs the challenge/attest/PoW flow and rewrites every
  // playlist, key and segment through its /hls endpoint.
  if (BYSE_SHAPE_RE.test(embed)) {
    if (denoBase) {
      const target = new URL("/byse", denoBase);
      target.searchParams.set("url", embed);
      // DoramaExpress previously exposed Byse embeds even when the Deno
      // relay returned its usage/error page. Preflight the actual relay
      // playlist once; never put an HTML/JSON/error response in Stremio.
      if (prefix === "dexpress") {
        try {
          const probe = await fetch(target.toString(), {
            headers: { Accept: "application/vnd.apple.mpegurl, application/x-mpegURL, */*;q=0.8" },
            redirect: "follow",
            signal: AbortSignal.timeout(15000),
          });
          const playlist = probe.ok ? await probe.text() : "";
          if (!/^\s*#EXTM3U(?:\s|$)/i.test(playlist)) {
            console.log("[streams] omitted Byse relay without HLS playlist", probe.status, embed);
            return true;
          }
        } catch (error) {
          console.log("[streams] omitted unreachable Byse relay", String(error).slice(0, 160));
          return true;
        }
      }
      add({
        url: target.toString(),
        name: label + " HLS",
        title: "▶ byse — " + label,
        behaviorHints: {
          notWebReady: false,
          filename: epSlug + ".m3u8",
          bingeGroup: prefix + "-byse",
        },
      });
    }
    return true;
  }

  // Lulu's HLS resolver and every child request must use the same Worker
  // egress so the signed CDN token and AES key remain valid. The old Deno
  // endpoint still serves the embed shell (not an HLS playlist), so do not
  // expose it as a playable stream until that deployment is independently
  // verified. Keep the original embed as Referer on playlist, key and segments.
  if (/lulustream|luluvdo|luluvido|luluvid|lulu\.st|luplaylu/i.test(embed)) {
    if (await isLuluUploadUnavailable(embed, env)) return true;
    const workerBase = (env?.WORKER_BASE_URL || "https://stremio-doramas.yana-stoya8.workers.dev").trim().replace(/\/+$/, "");
    if (workerBase) {
      const workerUrl = new URL("/proxy/streamwish", workerBase);
      workerUrl.searchParams.set("url", embed);
      workerUrl.searchParams.set("format", "hls");
      add({
        url: workerUrl.toString(),
        name: label + " HLS",
        title: "▶ lulu — " + label,
        behaviorHints: {
          notWebReady: false,
          filename: epSlug + ".m3u8",
          bingeGroup: prefix + "-lulu-worker",
        },
      });
    }
    return true;
  }

  // StreamWish embeds are still disabled after live playback failures.
  if (STREAMWISH_HOSTS_RE.test(embed)) {
    console.log("[streams] disabled unplayable provider: " + hostFromEmbed(embed));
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
    try {
      let html = "";
      try { html = await fetchHtml(embed, env, { allowShort: true }); } catch { /* direct retry below */ }
      if (!html || !findMediaUrl(html)) {
        const origin = new URL(embed).origin;
        const response = await netFetch("direct", embed, {
          headers: {
            "User-Agent": CHROME_UA,
            "Referer": origin + "/",
            "Origin": origin,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          },
          redirect: "follow",
          signal: AbortSignal.timeout(10000),
        });
        if (response.ok) html = await response.text();
      }
      const media = findMediaUrl(html);
      if (media) {
        // Uqload commonly exposes only a generic master.m3u8 URL; its
        // quality/audio details live in the playlist, not the embed HTML.
    const workerBase = (env?.WORKER_BASE_URL || "https://stremio-doramas.yana-stoya8.workers.dev").trim().replace(/\/+$/, "");
        const ext = media.isHls ? "m3u8" : "mp4";
        const target = new URL(media.isHls ? "/proxy/m3u8" : "/proxy/mp4", workerBase);
        target.searchParams.set("url", media.url);
        target.searchParams.set("ref", embed);
        const infoSuffix = "";
        add({
          url: target.toString(),
          name: `${label} ${media.isHls ? "HLS" : "MP4"}${infoSuffix}`,
          title: `▶ uqload — ${label}${infoSuffix}`,
          behaviorHints: {
            notWebReady: false,
            filename: `${epSlug}.${ext}`,
            bingeGroup: `${prefix}-uqload-${ext}`,
          },
        });
      }
    } catch { /* unresolved embed is deliberately omitted */ }
    return true;
  }

  // DoramaExpress tabs include Filemoon, Earnvid, Abyss and Ok.ru.
  // Resolve the page before exposing a stream. Never manufacture both HLS and
  // MP4 candidates from one embed: only advertise the format actually found.
  // Morencius signs the CDN playlist during embed resolution. Keep extraction
  // and playlist/segment playback on the Deno relay's stable egress.
  if (/morencius/i.test(embed)) {
    let media: { url: string; isHls: boolean } | null = null;
    try {
      const html = await fetchHtml(embed, env, {
        allowShort: true,
        requireMatch: (page) => !!findMediaUrl(page),
      });
      media = findMediaUrl(html);
    } catch { /* do not publish an embed shell as a playable stream */ }
    if (media?.isHls) {
    const workerBase = (env?.WORKER_BASE_URL || "https://stremio-doramas.yana-stoya8.workers.dev").trim().replace(/\/+$/, "");
      const target = new URL("/proxy/streamwish", workerBase);
      target.searchParams.set("url", embed);
      target.searchParams.set("format", "hls");
      target.searchParams.set("media", media.url);
      add({
        url: target.toString(),
        name: label + " HLS",
        title: "▶ morencius — " + label + " [Worker]",
        behaviorHints: {
          notWebReady: false,
          filename: epSlug + ".m3u8",
          bingeGroup: prefix + "-morencius-worker",
        },
      });
    }
    return true;
  }

  const genericHost = ["filemoon", "earnvid", "morencius", "abyss", "odnoklassniki", "ok.ru", "loklok"].some((host) =>
    embed.toLowerCase().includes(host)
  );
  if (genericHost) {
    try {
      // Some player hosts reject the add-on's generic Google Referer. Fetch
      // first with the actual embed URL and browser UA, then use the shared
      // proxy/render cascade as a fallback.
      let html = "";
      try {
        const origin = new URL(embed).origin;
        const response = await netFetch("direct", embed, {
          headers: {
            "User-Agent": CHROME_UA,
            "Referer": /abyss/i.test(embed) ? "https://doramaexpress.com/" : embed,
            "Origin": /abyss/i.test(embed) ? "https://doramaexpress.com" : origin,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          },
          redirect: "follow",
          signal: AbortSignal.timeout(10000),
        });
        if (response.ok) html = await response.text();
      } catch { /* use shared fetch strategies below */ }
      if (!html || !findMediaUrl(html)) {
        try { html = await fetchHtml(embed, env, { allowShort: true }); }
        catch { /* keep direct response for final parse */ }
      }
      // Abyss embeds often initialize their actual source only after the
      // player iframe has loaded. Use the already-configured browser binding
      // as a free fallback; never publish the embed shell itself.
      if (/abyss/i.test(embed) && !findMediaUrl(html) && env) {
        try {
          const rendered = await renderPageDiagnostic(embed, env, {
            referer: "https://doramaexpress.com/",
            wait: "load",
            waitForSelector: "video[src], video source[src], iframe[src]",
            timeoutMs: 18000,
          });
          if (rendered.html && findMediaUrl(rendered.html)) html = rendered.html;
        } catch { /* unresolved Abyss player is omitted */ }
      }
      const mediaItems = findMediaUrls(html).slice(0, 8);
      // Some Abyss player versions expose a signed URL directly on a video
      // or source element without a .mp4/.m3u8 suffix. Keep that real media
      // element as a candidate instead of dropping the provider tab.
      if (!mediaItems.length) {
        const direct = findMediaUrl(html);
        if (direct) mediaItems.push(direct);
      }
      const inspectedItems = (await Promise.all(mediaItems.map(async (media) => {
        if (prefix !== "dexpress") return media;
        try {
          const origin = new URL(embed).origin;
          const response = await netFetch("direct", media.url, {
            headers: {
              "User-Agent": CHROME_UA,
              "Referer": embed,
              "Origin": origin,
              ...(media.isHls ? {} : { Range: "bytes=0-31" }),
              Accept: media.isHls
                ? "application/vnd.apple.mpegurl, application/x-mpegURL, */*;q=0.8"
                : "video/mp4, application/octet-stream, */*;q=0.8",
            },
            redirect: "follow",
            signal: AbortSignal.timeout(7000),
          });
          const type = (response.headers.get("content-type") || "").toLowerCase();
          if (!response.ok) { await response.body?.cancel().catch(() => {}); return null; }
          if (media.isHls) {
            const playlist = await response.text();
            return /^\s*#EXTM3U(?:\s|$)/i.test(playlist) ? media : null;
          }
          const valid = type.includes("video/mp4") || type.includes("application/octet-stream");
          await response.body?.cancel().catch(() => {});
          return valid ? media : null;
        } catch { return null; }
      }))).filter((media): media is { url: string; isHls: boolean } => media !== null);
    const workerBase = (env?.WORKER_BASE_URL || "https://stremio-doramas.yana-stoya8.workers.dev").trim().replace(/\/+$/, "");
      for (let index = 0; index < inspectedItems.length; index++) {
        const media = inspectedItems[index];
        const route = media.isHls ? "/proxy/m3u8" : "/proxy/mp4";
        const target = new URL(route, workerBase);
        target.searchParams.set("url", media.url);
        target.searchParams.set("ref", embed);
        add({
          url: target.toString(),
          name: label + " " + (media.isHls ? "HLS" : "MP4"),
          title: "▶ " + hostFromEmbed(embed) + " — " + label,
          behaviorHints: {
            notWebReady: false,
            filename: epSlug + "." + (media.isHls ? "m3u8" : "mp4"),
            bingeGroup: prefix + "-generic-" + (media.isHls ? "hls" : "mp4") + "-" + (index + 1),
          },
        });
      }
    } catch { /* unresolved embed is deliberately omitted */ }
    return true;
  }



  ext();
  return false;
}
