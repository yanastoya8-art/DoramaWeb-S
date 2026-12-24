import { extractStreamwish, findMediaUrl } from "../lib/extractors";
import { fetchHtml } from "../lib/fetchHtml";
import type { Env } from "../lib/types";
import { CHROME_UA, MOBILE_UA, netFetch } from "../lib/http";
import { normalizeLuluEmbedUrl } from "../lib/hosts";

const EMBED_HOST_RE =
  /streamwish|embedwish|wishfast|sfastwish|swishsrv|streamaly|streamis|flaswish|filemoon|earnvid|morencius|bysevepoin|abyss|odnoklassniki|ok\.ru|uqload|lulustream|luluvdo|luluvido|luluvid|lulu\.st|luplaylu|dood|do7go|playmogo|ds2play|dsvplay|mp4upload|hexload|savefiles|streamhls|pixeldrain|kisskh\.org|onetouchtv\.xyz|pandrama\.(?:vip|tv)|loklok/i;

function proxyHeaders(referer: string, desktop = false) {
  const isLulu = /(^|\.)(?:luplaylu\.com|lulustream\.com|luluvid\.com|luluvdo\.com|luluvido\.com|lulu\.st)$/i.test(new URL(referer).hostname);
  return {
    Referer: referer,
    Origin: new URL(referer).origin,
    "User-Agent": isLulu || desktop ? CHROME_UA : MOBILE_UA,
    ...(isLulu ? { "Accept-Language": "es-MX,es;q=0.9,en-US;q=0.8,en;q=0.7" } : {}),
  };
}

function resolvePlaylistUri(uri: string, playlistUrl: string): string {
  return new URL(uri, playlistUrl).toString();
}

// HLS tags may contain non-HTTP key/license/data URIs. Those are not
// fetchable media resources and must remain untouched instead of making the
// entire playlist request fail with a Worker-generated 502.
function rewriteHlsUri(uri: string, playlistUrl: string, proxied: (value: string) => string): string {
  try {
    const resolved = resolvePlaylistUri(uri, playlistUrl);
    const parsed = new URL(resolved);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? proxied(resolved) : uri;
  } catch {
    return uri;
  }
}

function isPlaylistUrl(value: string): boolean {
  try {
    return /\.m3u8$/i.test(new URL(value).pathname);
  } catch {
    return /\.m3u8(?:$|[?#])/i.test(value);
  }
}

/** Rewrites every URI-bearing HLS tag and every media/variant line.
 * Relative paths are resolved against the actual playlist URL (including
 * nested directories and query strings), not by string concatenation. */
export async function proxyM3u8(request: Request, url: URL): Promise<Response> {
  const m3u8Url = url.searchParams.get("url");
  const referer = url.searchParams.get("ref") || "https://doramasflix.in/";
  const desktop = url.searchParams.get("ua") === "chrome";
  if (!m3u8Url) return new Response("Missing url", { status: 400 });
  try {
    const source = new URL(m3u8Url);
    if (!/^https?:$/.test(source.protocol)) return new Response("Invalid playlist URL", { status: 400 });
    const workerBase = new URL(request.url).origin;
    const proxied = (absoluteUrl: string, forcePlaylist = false) => {
      const route = forcePlaylist || isPlaylistUrl(absoluteUrl) ? "m3u8" : "seg";
      const target = new URL(`/proxy/${route}`, workerBase);
      target.searchParams.set("url", absoluteUrl);
      target.searchParams.set("ref", referer);
      if (desktop) target.searchParams.set("ua", "chrome");
      return target.toString();
    };
    const requestHeaders = {
      ...proxyHeaders(referer, desktop),
      Accept: "application/vnd.apple.mpegurl, application/x-mpegURL, application/x-mpegurl, */*;q=0.8",
    };
    const transientStatuses = new Set([408, 425, 429, 500, 502, 503, 504, 520, 522, 524]);
    let r: Response | null = null;
    let lastError: unknown = null;
    const fetchPlaylist = (headers: Record<string, string>, timeoutMs: number) =>
      netFetch("direct", source.toString(), {
        headers,
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
      });
    try {
      r = await fetchPlaylist(requestHeaders, 10000);
    } catch (error) {
      lastError = error;
    }
    // Some embed CDNs reject the mobile player UA with HTTP 400 while
    // accepting a desktop browser request. Retry with Chrome; also retry a
    // transient CDN 5xx once more, within the Worker request time budget.
    const chromeHeaders = { ...requestHeaders, "User-Agent": CHROME_UA };
    if (!r || !r.ok) {
      try {
        r = await fetchPlaylist(chromeHeaders, 10000);
        lastError = null;
      } catch (error) {
        lastError = error;
      }
    }
    if ((!r || !r.ok) && (lastError || (r && transientStatuses.has(r.status)))) {
      await new Promise<void>((resolve) => setTimeout(resolve, 300));
      try {
        r = await fetchPlaylist(chromeHeaders, 8000);
        lastError = null;
      } catch (error) {
        lastError = error;
      }
    }
    if (!r) {
      throw lastError instanceof Error ? lastError : new Error("HLS upstream request failed");
    }
    // Some CDNs accept the site's root Referer but reject the nested embed
    // path. Retry 400/403 with the origin root while preserving Chrome UA.
    if (!r.ok && (r.status === 400 || r.status === 403)) {
      try {
        const rootReferer = new URL(referer).origin + "/";
        if (rootReferer !== referer) {
          r = await netFetch("direct", source.toString(), {
            headers: {
              ...proxyHeaders(rootReferer, desktop),
              Accept: requestHeaders.Accept,
              "User-Agent": CHROME_UA,
            },
            redirect: "follow",
            signal: AbortSignal.timeout(12000),
          });
        }
      } catch { /* retain the last upstream response */ }
    }
    if (!r.ok) return new Response(`Upstream ${r.status}`, { status: r.status });
    const playlist = await r.text();
    // Relative segment/variant URLs must be based on the final URL after redirects.
    const effectivePlaylistUrl = r.url || source.toString();
    // Reject HTML/error pages and image playlists masquerading as HLS.
    // Some hosts return an #EXTM3U document whose "segments" are PNG/JPEG
    // slides; Stremio accepts the filename hint but cannot decode them.
    const lines = playlist.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (!lines[0]?.startsWith("#EXTM3U")) {
      return new Response("Upstream did not return an HLS playlist", { status: 415 });
    }
    const isMaster = lines.some((line) => line.startsWith("#EXT-X-STREAM-INF"));
    const imageEntry = lines.some((line) =>
      !line.startsWith("#") && /\.(?:png|jpe?g|gif|webp|avif)(?:$|[?#])/i.test(line)
    ) || lines.some((line) =>
      line.startsWith("#EXT-X-MAP:") && /\.(?:png|jpe?g|gif|webp|avif)(?:$|[?#])/i.test(line)
    );
    if (imageEntry) {
      return new Response("Rejected image-only playlist; no playable video segments", { status: 415 });
    }
    const mediaEntries = lines.filter((line) => !line.startsWith("#"));
    if (isMaster && mediaEntries.length === 0) {
      return new Response("HLS master playlist contains no variants", { status: 415 });
    }
    if (!isMaster && (!lines.some((line) => line.startsWith("#EXTINF")) || mediaEntries.length === 0)) {
      return new Response("HLS media playlist contains no timed media segments", { status: 415 });
    }
    const rewritten = playlist.split(/\r?\n/).map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/g, (_match, uri: string) =>
          `URI="${rewriteHlsUri(uri, effectivePlaylistUrl, proxied)}"`
        );
      }
      try {
        const absolute = resolvePlaylistUri(trimmed, effectivePlaylistUrl);
        const parsed = new URL(absolute);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return line;
        return proxied(absolute, isMaster);
      } catch {
        // Keep malformed/opaque entries visible for diagnosis; never turn one
        // bad playlist line into a generic 502 for the whole playback request.
        console.error(`[proxy:m3u8] invalid playlist URI ${trimmed.slice(0, 180)}`);
        return line;
      }
    }).join("\n");
    return new Response(rewritten, {
      headers: {
        "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Range, Origin, Accept",
        "Cache-Control": "no-cache",
      },
    });
  } catch (e) {
    console.error(`[proxy:m3u8] failed url=${m3u8Url} ref=${referer}: ${e instanceof Error ? e.stack || e.message : String(e)}`);
    return new Response("HLS upstream request failed", {
      status: e instanceof Error && /timeout|aborted/i.test(e.message) ? 504 : 502,
      headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" },
    });
  }
}

/** HLS segment/key passthrough. */
export async function proxySeg(request: Request, url: URL): Promise<Response> {
  const segUrl = url.searchParams.get("url");
  const referer = url.searchParams.get("ref") || "https://doramasflix.in/";
  const desktop = url.searchParams.get("ua") === "chrome";
  if (!segUrl) return new Response("Missing url", { status: 400 });
  try {
    const target = new URL(segUrl);
    if (!/^https?:$/.test(target.protocol)) return new Response("Invalid segment URL", { status: 400 });
    const requestHeaders: Record<string, string> = { ...proxyHeaders(referer, desktop), Accept: "*/*" };
    const range = request.headers.get("Range");
    if (range) requestHeaders["Range"] = range;
    let r = await netFetch("direct", target.toString(), {
      headers: requestHeaders,
      redirect: "follow",
      signal: AbortSignal.timeout(20000),
    });
    // OK.ru and some CDN segment hosts advertise Chrome in the signed URL
    // and reject the default mobile UA with HTTP 400. Retry the segment with
    // the same desktop UA used by the successful playlist fallback.
    if (!r.ok && r.status !== 206) {
      const chromeHeaders: Record<string, string> = {
        ...requestHeaders,
        "User-Agent": CHROME_UA,
        Accept: "*/*",
      };
      if (range) chromeHeaders.Range = range;
      r = await netFetch("direct", target.toString(), {
        headers: chromeHeaders,
        redirect: "follow",
        signal: AbortSignal.timeout(20000),
      });
      if (!r.ok && r.status !== 206 && (r.status === 400 || r.status === 403)) {
        try {
          const rootReferer = new URL(referer).origin + "/";
          if (rootReferer !== referer) {
            const rootHeaders: Record<string, string> = {
              ...proxyHeaders(rootReferer, desktop),
              "User-Agent": CHROME_UA,
              Accept: "*/*",
            };
            if (range) rootHeaders.Range = range;
            r = await netFetch("direct", target.toString(), {
              headers: rootHeaders,
              redirect: "follow",
              signal: AbortSignal.timeout(12000),
            });
          }
        } catch { /* retain the last upstream response */ }
      }
    }
    // Signed Lulu CDN edges occasionally return transient 520/522/524
    // responses for individual segments while adjacent segments are healthy.
    // Retry those edge failures a couple of times before exposing the error to
    // Stremio; keep the same Referer, UA and Range for the signed media URL.
    const transientStatuses = new Set([408, 425, 429, 500, 502, 503, 504, 520, 522, 524]);
    if (!r.ok && r.status !== 206 && transientStatuses.has(r.status)) {
      const retryHeaders: Record<string, string> = {
        ...requestHeaders,
        "User-Agent": CHROME_UA,
        Accept: "*/*",
      };
      if (range) retryHeaders.Range = range;
      for (let attempt = 0; attempt < 2 && !r.ok && r.status !== 206 &&
          transientStatuses.has(r.status); attempt++) {
        await new Promise<void>((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
        try {
          r = await netFetch("direct", target.toString(), {
            headers: retryHeaders,
            redirect: "follow",
            signal: AbortSignal.timeout(20000),
          });
        } catch (error) {
          console.log("[proxy/seg] transient retry " + (attempt + 1) + " failed: " + String(error).slice(0, 180));
        }
      }
    }
    if (!r.ok && r.status !== 206) return new Response(`Upstream ${r.status}`, { status: r.status });
    const upstreamType = r.headers.get("Content-Type");
    const path = target.pathname.toLowerCase();
    const inferredType = /\.(?:key|bin)$/i.test(path)
      ? "application/octet-stream"
      : /\.(?:m4s|mp4|cmfv|cmfa)$/i.test(path)
        ? "video/mp4"
        : /\.(?:aac|m4a)$/i.test(path)
          ? "audio/mp4"
          : /\.(?:vtt|webvtt)$/i.test(path)
            ? "text/vtt"
            : "video/MP2T";
    const headers = new Headers({
      "Content-Type": upstreamType || inferredType,
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Range, Origin, Accept",
      "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
      "Cache-Control": "no-store",
      "Accept-Ranges": r.headers.get("Accept-Ranges") || "bytes",
    });
    for (const key of ["Content-Length", "Content-Range", "Last-Modified", "ETag"]) {
      const value = r.headers.get(key);
      if (value) headers.set(key, value);
    }
    return new Response(request.method === "HEAD" ? null : r.body, { status: r.status, headers });
  } catch (e) {
    console.error(`[proxy:seg] failed url=${segUrl} ref=${referer}: ${e instanceof Error ? e.stack || e.message : String(e)}`);
    return new Response("HLS segment upstream request failed", {
      status: e instanceof Error && /timeout|aborted/i.test(e.message) ? 504 : 502,
      headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" },
    });
  }
}

function validPublicMediaUrl(value: string): URL | null {
  try {
    const parsed = new URL(value);
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
    if (!host || host === "localhost" || host.endsWith(".localhost") ||
        host.endsWith(".local") || host.endsWith(".internal") ||
        host.endsWith(".test") || host.endsWith(".invalid") ||
        /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":")) return null;
    if (parsed.port && parsed.port !== "443") return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Fetch media with manually checked redirects so a public embed cannot turn
 * this endpoint into a redirect-based proxy to a private/local address. */
async function fetchMediaWithSafeRedirects(
  initialUrl: string,
  headers: Record<string, string>,
  range?: string | null
): Promise<Response> {
  let target = validPublicMediaUrl(initialUrl);
  if (!target) throw new Error("Media URL must be a public HTTPS URL");
  for (let hop = 0; hop <= 4; hop++) {
    const requestHeaders = { ...headers };
    if (range) requestHeaders.Range = range;
    const response = await netFetch("direct", target.toString(), {
      headers: requestHeaders,
      redirect: "manual",
      signal: AbortSignal.timeout(20000),
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("Location");
    if (!location || hop === 4) throw new Error("Media redirect limit exceeded");
    const next = validPublicMediaUrl(new URL(location, target).toString());
    if (!next) throw new Error("Media redirect target is not allowed");
    target = next;
  }
  throw new Error("Media redirect limit exceeded");
}

/** Range-aware MP4 passthrough. It never buffers or transcodes the video:
 * bytes are streamed directly, preserving seeking and the upstream codec. */
export async function proxyMp4(request: Request, url: URL): Promise<Response> {
  const mediaUrl = url.searchParams.get("url");
  const referer = url.searchParams.get("ref") || "";
  if (!mediaUrl || !referer) return new Response("Missing media URL or embed referer", { status: 400 });
  let embed: URL;
  try {
    embed = new URL(referer);
  } catch {
    return new Response("Invalid embed referer", { status: 400 });
  }
  if (!/^https?:$/.test(embed.protocol) || !EMBED_HOST_RE.test(embed.hostname)) {
    return new Response("Embed host not allowed", { status: 403 });
  }
  if (!validPublicMediaUrl(mediaUrl)) return new Response("Media host not allowed", { status: 403 });
  try {
    const r = await fetchMediaWithSafeRedirects(mediaUrl, proxyHeaders(embed.toString()), request.headers.get("Range"));
    if (!r.ok && r.status !== 206) return new Response(`Upstream ${r.status}`, { status: r.status });
    const contentType = (r.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
    const looksMp4 = /\.mp4$/i.test(new URL(r.url || mediaUrl).pathname) ||
      contentType === "video/mp4" || contentType === "application/octet-stream";
    if (!looksMp4) return new Response("Resolved URL did not return an MP4-compatible media response", { status: 415 });
    const out = new Headers();
    for (const key of ["Content-Type", "Content-Length", "Content-Range", "Last-Modified", "ETag"]) {
      const value = r.headers.get(key);
      if (value) out.set(key, value);
    }
    out.set("Content-Type", contentType || "video/mp4");
    out.set("Accept-Ranges", r.headers.get("Accept-Ranges") || "bytes");
    out.set("Access-Control-Allow-Origin", "*");
    out.set("Access-Control-Allow-Headers", "Range, Origin, Accept");
    out.set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");
    out.set("Cache-Control", "no-store");
    return new Response(request.method === "HEAD" ? null : r.body, { status: r.status, headers: out });
  } catch (e) {
    console.error(`[proxy:mp4] failed media=${mediaUrl} ref=${referer}: ${e instanceof Error ? e.stack || e.message : String(e)}`);
    return new Response("MP4 upstream request failed", {
      status: e instanceof Error && /timeout|aborted/i.test(e.message) ? 504 : 502,
      headers: { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" },
    });
  }
}

/** Resolve supported embed pages, preferring HLS and falling back to direct
 * MP4 passthrough when the extractor identifies a progressive MP4 URL. */
export async function proxyStreamwish(request: Request, url: URL, env?: Env): Promise<Response> {
  const embed = normalizeLuluEmbedUrl(url.searchParams.get("url") || "");
  let parsed: URL;
  try {
    parsed = new URL(embed);
  } catch {
    return new Response("Invalid embed URL", { status: 400 });
  }
  if (!/^https?:$/.test(parsed.protocol) || !EMBED_HOST_RE.test(parsed.hostname)) {
    return new Response("Embed host not allowed", { status: 403 });
  }
  let media: { url: string; isHls: boolean } | null = null;
  let resolutionDiagnostics = "";
  const suppliedMedia = url.searchParams.get("media");
  if (suppliedMedia && validPublicMediaUrl(suppliedMedia)) {
    media = { url: suppliedMedia, isHls: true };
  }
  // The packed-JS extractor is specific to StreamWish/Lulu mirrors. Running
  // it against unrelated hosts (OK.ru, Filemoon, Morencius, Abyss, Uqload)
  // can misread unrelated page scripts as a StreamWish playlist.
  const streamwishHost = /streamwish|embedwish|wishfast|sfastwish|swishsrv|streamaly|streamis|flaswish|lulustream|luluvdo|luluvido|luluvid|lulu\.st|luplaylu/i.test(parsed.hostname);
  // Inspect the complete player configuration before using the legacy
  // StreamWish-only HLS shortcut. Some mirrors expose both a preview HLS URL
  // and the actual progressive MP4; preferring the first .m3u8 match labels
  // the wrong asset as the episode and causes Stremio decoder failures.
  // Lulu/StreamWish signed playlists must come from the provider-specific
  // resolver. A generic first-match scan can select a preview playlist or a
  // stale URL from an unrelated player script and then return an unusable 502.
  if (streamwishHost) {
    const diagnostics: string[] = [];
    const master = await extractStreamwish(embed, env, (message) => {
      diagnostics.push(message.replace(/https?:\/\/[^\s]+/g, "[upstream-url]"));
    });
    if (master && validPublicMediaUrl(master)) media = { url: master, isHls: true };
    resolutionDiagnostics = diagnostics.join(" | ");
    if (!media && resolutionDiagnostics) {
      console.error("[proxy:streamwish] resolution diagnostics", parsed.hostname, resolutionDiagnostics);
    }
  }
  if (!media && !streamwishHost) {
    try {
      const html = await fetchHtml(embed, env, {
        allowShort: true,
        requireMatch: (page) => !!findMediaUrl(page),
      });
      media = findMediaUrl(html);
    } catch { /* no generic media URL found */ }
  }
  if (!media) {
    const suffix = streamwishHost && resolutionDiagnostics ? ": " + resolutionDiagnostics : "";
    return new Response("Could not resolve a direct media URL from this embed" + suffix, { status: 502 });
  }
  const resolvedFormat = media.isHls || isPlaylistUrl(media.url) ? "hls" : "mp4";
  const requestedFormat = url.searchParams.get("format");
  // Generic Stremio streams carry an explicit filename/format hint. Refuse
  // the wrong variant rather than serving an MP4 under an .m3u8 filename
  // (or vice versa), which causes player MIME/decoder failures.
  if (requestedFormat && requestedFormat !== resolvedFormat) {
    return new Response("Resolved media format does not match requested " + requestedFormat, { status: 415 });
  }
  if (resolvedFormat === "hls") {
    const playlistUrl = new URL("/proxy/m3u8", request.url);
    playlistUrl.searchParams.set("url", media.url);
    playlistUrl.searchParams.set("ref", embed);
    // Lulu's CDN expects a desktop browser identity across the complete HLS
    // request graph. proxyM3u8 propagates this profile to variants and segments.
    if (streamwishHost) playlistUrl.searchParams.set("ua", "chrome");
    return proxyM3u8(request, playlistUrl);
  }
  const mp4Url = new URL("/proxy/mp4", request.url);
  mp4Url.searchParams.set("url", media.url);
  mp4Url.searchParams.set("ref", embed);
  return proxyMp4(request, mp4Url);
}
