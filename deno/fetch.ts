// Doramas helper service for Deno Deploy — a stable, non-Cloudflare egress.
//
// Two jobs:
//
//   GET /fetch?url=https://doramaslat.com/...
//       Relays dorama site HTML when needed. Allowlisted to dorama source domains.
//
//   GET /savefiles?code=<file_code>
//       Resolves a savefiles/streamhls episode to an HLS master playlist and
//       serves it rewritten so every variant/segment is re-fetched through
//       /hls below. savefiles mints signed URLs LOCKED to the IP that did the
//       extraction, so doing the extraction AND all playback fetches here — on
//       Deno's single stable IP — keeps the token valid.
//
//   GET /byse?url=https://<host>/e/<code>   (impl. en byse.ts)
//       Resuelve la cadena anti-bot de la familia byse (attest ECDSA P-256 +
//       PoW hash propio + payload AES-256-GCM) y sirve el master reescrito por
//       /hls. Detección POR FORMA de API (cualquier host público con /e/<code>,
//       sondeo embed/details incluido — 502 si el host no es compatible), NO
//       por nombre: los dominios/clones rotan libremente. El token del CDN es
//       ASN-bound y expira a 3 h: resolver Y servir en el mismo egress.
//
//   GET /hls?u=<abs-url>&r=<referer>
//       Fetches a variant playlist (rewriting it recursively) or a segment
//       (streaming the bytes) with the streamhls referer. Allowlisted to the
//       savefiles/streamhls CDNs.
//
// Deno Deploy runs always-warm isolates, so latency and egress IP stay stable.
// deno.json at the repo root pins the entrypoint to this file. Set the Worker's
// FETCH_PROXY_URL to https://<project>.deno.net/fetch — the Worker derives the
// /savefiles base from it.
//
// Every request is console-logged with a [tag] prefix ([req]/[fetch]/
// [savefiles]/[streamwish]/[hls]) — visible live in the Deno Deploy dashboard.

const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 " +
  "(KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";

const STREAMHLS_REFERER = "https://streamhls.to/";

// La familia byse vive en deno/byse.ts; los helpers compartidos de abajo se
// le inyectan con un objeto (ver ByseHelpers) para no duplicarlos ni extraer
// un módulo común todavía.
import { handleByse, type ByseHelpers } from "./byse.ts";

function cors(body: BodyInit | null, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  return new Response(body, { ...init, headers });
}

function jsonError(msg: string, status: number): Response {
  return cors(JSON.stringify({ error: msg }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// ─── logging helpers ────────────────────────────────────────────────────────
// Deno Deploy trims log messages at 2KB and keeps ~1000 entries/s per deploy,
// so every logged url/snippet is truncated and each request emits 1–3 lines.
const LOG_SNIPPET = 200;

function errText(e: unknown): string {
  return (e instanceof Error) ? e.message : String(e);
}

function trunc(s: string, max = LOG_SNIPPET): string {
  // collapse newlines/whitespace so snippets always stay single-line
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…(+${flat.length - max})`;
}

function ms(t0: number): string {
  return `${Math.round(performance.now() - t0)}ms`;
}

function log(tag: string, msg: string): void {
  console.log(`[${tag}] ${msg}`);
}

function logErr(tag: string, msg: string): void {
  console.error(`[${tag}] ${msg}`);
}

// ─── /fetch — dorama HTML relay ───────────────────────────────────────────
async function handleFetch(target: string): Promise<Response> {
  let u: URL;
  try {
    u = new URL(target);
  } catch {
    logErr("fetch", `url inválida: ${trunc(target, 120)}`);
    return jsonError("invalid url", 400);
  }
  // Allowlist: doramaslat.com, doramedplay.net, kdramasplay.com, doramasflix.in, doramasyt.com, tudorama.com, pandrama.vip, pandrama.tv, doramasub.com, yandispoiler.net, kisskh.co, onetouchtv.xyz, devcorp.me, kissasia.cam, kisskh.org, kisskh.club.
  // if (u.protocol !== "https:" || !/(^|\.)(doramaslat\.com|doramedplay\.net|kdramasplay\.com|doramasflix\.in|doramasyt\.com|tudorama\.com|pandrama\.vip|pandrama\.tv|doramasub\.com|yandispoiler\.net|kisskh\.co|onetouchtv\.xyz|devcorp\.me|kissasia\.cam|kisskh\.org|kisskh\.club)$/i.test(u.hostname)) {
  //   logErr("fetch", `host no permitido: ${u.protocol}//${u.hostname}`);
  //   return jsonError("host not allowed", 403);
  // }
  const t0 = performance.now();
  try {
    let upstream = await fetch(target, {
      headers: {
        "User-Agent": CHROME_UA,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "es-MX,es;q=0.9,en-US;q=0.8,en;q=0.7",
        "Referer": "https://www.google.com/",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(11000),
    });
    let body = await upstream.text();
    const mChal = body.match(/document\.cookie=['"](ypg_chal=[^;]+);/);
    if (mChal || upstream.status === 503) {
      const cookie = mChal ? mChal[1] : null;
      if (cookie) {
        log("fetch", `solving ypg_chal for ${u.hostname}`);
        const r2 = await fetch(target, {
          headers: {
            "User-Agent": CHROME_UA,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "es-MX,es;q=0.9,en-US;q=0.8,en;q=0.7",
            "Referer": "https://www.google.com/",
            "Cookie": cookie,
          },
          redirect: "follow",
          signal: AbortSignal.timeout(11000),
        });
        if (r2.ok) {
          upstream = r2;
          body = await r2.text();
        }
      }
    }
    if (upstream.ok) {
      log("fetch", `GET ${u.pathname + u.search} → ${upstream.status}, ${body.length}B (${ms(t0)})`);
    } else {
      logErr("fetch", `FAIL GET ${u.pathname + u.search} → ${upstream.status} (${ms(t0)}) html: ${trunc(body, 300)}`);
    }
    return cors(body, {
      status: upstream.status,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=300" },
    });
  } catch (e) {
    logErr("fetch", `THROW GET ${u.pathname + u.search} → ${errText(e)} (${ms(t0)})`);
    return jsonError(String(e), 502);
  }
}

// ─── savefiles / streamhls / streamwish HLS ─────────────────────────────────
// premilkyway.com is StreamWish's HLS CDN. Its playlist/segment tokens
// are IP-bound, so they must be fetched from this same Deno IP that resolved the embed.
function hlsHostAllowed(host: string): boolean {
  return /(^|\.)(savefiles\.com|streamhls\.to|premilkyway\.com|devcorp\.me|acek-cdn\.com)$/i.test(host) ||
    // CDN de la familia filelions (lulu): cdn-tnmr.org / .1x / .1y — TLDs raros que rotan.
    /cdn-tnmr/i.test(host) ||
    // CDN de la familia byse (el edge rota: edge*-sprintcdn.<dominio>.com)
    /(sprintcdn|owphbf24)/i.test(host) ||
    // sooplive.com sirve los m3u8 de las películas de kisskh.club
    // (verificado in-vivo: no exige Referer, responde 200 sin él).
    /(^|\.)sooplive\.com$/i.test(host);
}

// Dean Edwards p.a.c.k.e.r unpacker
function unpackPacker(source: string): string | null {
  const m = source.match(/}\s*\(\s*'(.*?)'\s*,\s*(\d+)\s*,\s*(\d+)\s*,'(.*?)'\.split\('\|'\)/s);
  if (!m) return null;
  const base = parseInt(m[2], 10);
  const count = parseInt(m[3], 10);
  const words = m[4].split("|");
  const payload = m[1].replace(/\\'/g, "'").replace(/\\\\/g, "\\");
  const encode = (n: number): string =>
    (n < base ? "" : encode(Math.floor(n / base))) +
    ((n = n % base) > 35 ? String.fromCharCode(n + 29) : n.toString(36));
  const dict: Record<string, string> = {};
  for (let i = count - 1; i >= 0; i--) dict[encode(i)] = words[i] || dict[encode(i)] || encode(i);
  return payload.replace(/\b\w+\b/g, (w) => dict[w] || w);
}

// Resolve a StreamWish /e/ embed to its HLS master (token bound to this Deno IP).
async function resolveStreamwish(embedUrl: string): Promise<{ url: string; embedUrl: string } | null> {
  const normalized = embedUrl
    .replace(/^https?:\/\/(?:www\.)?(?:luluvdo|luluvido|luluvid|lulustream)\.com(?=\/)/i, "https://luplaylu.com")
    .replace(/^https?:\/\/www\.lulu\.st(?=\/)/i, "https://luplaylu.com")
    .replace(/\/(?:f|d|v)\/([a-z0-9-]+)/i, "/e/$1");
  let parsed: URL;
  try { parsed = new URL(normalized); } catch { return null; }
  const isLulu = /(^|\.)(?:lulustream\.com|luluvid\.com|luluvdo\.com|luluvido\.com|lulu\.st|luplaylu\.com)$/i.test(parsed.hostname);
  // Keep the original normalized Lulu host. The Worker already
  // canonicalizes legacy Lulu aliases to luplaylu.com; probing every mirror
  // here multiplies /dl + embed requests (up to 12 per candidate), triggering
  // rate limits while all aliases commonly return the same short shell.
  const hosts = [parsed.hostname];
  const embeds = [...new Set(hosts.map((host) => {
    const candidate = new URL(normalized);
    candidate.hostname = host;
    candidate.protocol = "https:";
    return candidate.toString();
  }))];
  const t0 = performance.now();

  const extractMaster = (source: string): string | null => {
    let decoded = source
      .replace(/&amp;/gi, "&")
      .replace(/&quot;|&#34;|&#x22;/gi, '"')
      .replace(/&#x2f;|&#47;/gi, "/")
      .replace(/\\u0026/gi, "&")
      .replace(/\\u003d/gi, "=")
      .replace(/\\u002f/gi, "/")
      .replace(/\\\//g, "/")
      .replace(/\\x3a/gi, ":")
      .replace(/\\x2f/gi, "/");
    try { decoded = decodeURIComponent(decoded.replace(/%(?![0-9a-f]{2})/gi, "%25")); } catch { /* retain */ }
    decoded = unpackPacker(decoded) || decoded;
    const candidates: string[] = [];
    const add = (value: string | undefined) => {
      if (!value) return;
      let candidate = value.trim().replace(/\\\//g, "/").replace(/&amp;/gi, "&");
      if (candidate.startsWith("//")) candidate = "https:" + candidate;
      if (!/^https?:\/\//i.test(candidate)) return;
      try {
        const u = new URL(candidate);
        if (u.protocol === "https:" && hlsHostAllowed(u.hostname) &&
            (/\.m3u8(?:$|[?#])/i.test(u.href) || /cdn-tnmr/i.test(u.hostname))) candidates.push(u.href);
      } catch { /* malformed media URL */ }
    };
    for (const match of decoded.matchAll(/["']?(?:file|src|url|hls\d*|sources?|playlist|hlsUrl)["']?\s*[:=]\s*["']([^"'<>]{8,4096})["']/gi)) add(match[1]);
    for (const match of decoded.matchAll(/(?:https?:)?\/\/[^"'\\\s<>]+/gi)) add(match[0]);
    return [...new Set(candidates)][0] || null;
  };

  for (const embed of embeds) {
    const origin = new URL(embed).origin;
    // Lulu's /dl endpoint is a separate resolver API and often works when the
    // embed HTML is blocked or returns only a short expired-file shell.
    if (isLulu) {
      try {
        const fileCode = new URL(embed).pathname.match(/^\/(?:e|d|f|v)\/([a-z0-9-]+)/i)?.[1];
        if (fileCode) {
          const form = new URLSearchParams({ op: "embed", file_code: fileCode, auto: "1" });
          const response = await fetch(origin + "/dl", {
            method: "POST",
            headers: {
              "User-Agent": CHROME_UA,
              "Accept-Language": "es-MX,es;q=0.9,en-US;q=0.8,en;q=0.7",
              "Referer": embed,
              "Origin": origin,
              "Accept": "text/html,application/xhtml+xml,*/*;q=0.8",
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: form.toString(),
            redirect: "follow",
            signal: AbortSignal.timeout(10000),
          });
          const body = await response.text();
          if (response.ok && /cdn-tnmr|\.m3u8|sources?\s*[:=]|jwplayer|eval\s*\(/i.test(body)) {
            const master = extractMaster(body);
            if (master) {
              log("streamwish", "Lulu /dl resolved " + new URL(embed).hostname + " (" + ms(t0) + ")");
              return { url: master, embedUrl: embed };
            }
            logErr("streamwish", "Lulu /dl player response contained no allowed HLS URL (" + body.length + "B)");
          } else {
            logErr("streamwish", "Lulu /dl " + response.status + " without player config (" + body.length + "B) at " + new URL(embed).hostname);
          }
        }
      } catch (error) {
        const cause = (error as any)?.cause;
        logErr("streamwish", "Lulu /dl failed at " + new URL(embed).hostname + ": " + errText(error) +
          (cause ? " cause=" + String(cause.code || cause.name || "") + " " + String(cause.message || cause) : ""));
      }
    }

    const attempts: Record<string, string>[] = isLulu
      ? [
          { "User-Agent": CHROME_UA, "Accept-Language": "es-MX,es;q=0.9,en-US;q=0.8,en;q=0.7", "Referer": embed, "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
          { "User-Agent": CHROME_UA, "Accept-Language": "es-MX,es;q=0.9,en-US;q=0.8,en;q=0.7", "Referer": origin + "/", "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
        ]
      : [
          { "User-Agent": CHROME_UA, "Referer": embed, "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
          { "User-Agent": CHROME_UA, "Referer": origin + "/", "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
          { "User-Agent": MOBILE_UA, "Referer": origin + "/", "Accept": "text/html,application/xhtml+xml,*/*;q=0.8" },
        ];
    for (let i = 0; i < attempts.length; i++) {
      try {
        const response = await fetch(embed, {
          headers: attempts[i],
          redirect: "follow",
          signal: AbortSignal.timeout(10000),
        });
        if (response.ok) {
          const candidateHtml = await response.text();
          if (/cdn-tnmr|\.m3u8|sources?\s*[:=]|jwplayer|eval\s*\(/i.test(candidateHtml)) {
            const finalEmbed = response.url || embed;
            const master = extractMaster(candidateHtml);
            if (master) {
              log("streamwish", "Lulu host " + new URL(finalEmbed).hostname + " resolved HLS (" + ms(t0) + ")");
              return { url: master, embedUrl: finalEmbed };
            }
            logErr("streamwish", "player HTML had no allowed CDN URL at " + new URL(finalEmbed).hostname + " (" + ms(t0) + ")");
          } else {
            logErr("streamwish", "embed " + new URL(embed).hostname + " returned no player config (" + candidateHtml.length + "B)");
          }
        } else {
          logErr("streamwish", "embed " + new URL(embed).hostname + " attempt #" + (i + 1) + " -> " + response.status + " (" + ms(t0) + ")");
          try { await response.body?.cancel(); } catch { /* release response */ }
        }
      } catch (error) {
        const cause = (error as any)?.cause;
        logErr("streamwish", "embed " + new URL(embed).hostname + " attempt #" + (i + 1) + " THROW " + errText(error) +
          (cause ? " cause=" + String(cause.code || cause.name || "") + " " + String(cause.message || cause) : "") + " (" + ms(t0) + ")");
      }
    }
  }
  logErr("streamwish", "resolve FAIL: all Lulu /dl + embed hosts exhausted (" + embeds.map((u) => new URL(u).hostname).join(",") + ") (" + ms(t0) + ")");
  return null;
}
// GET /streamwish?url=<embed> → resolve + serve the rewritten master playlist,
// every variant/segment re-fetched through /hls on this same Deno IP.
async function handleStreamwish(embedUrl: string, selfBase: string, suppliedMaster = ""): Promise<Response> {
  let ok = false;
  let host = "(inválida)";
  try {
    host = new URL(embedUrl).hostname;
    ok = /streamwish|embedwish|wishfast|sfastwish|swishsrv|streamaly|streamis|flaswish|lulustream|luluvdo|luluvido|luluvid|lulu\.st|luplaylu/i.test(host);
  } catch { /* invalid */ }
  if (!ok) {
    logErr("streamwish", "host not permitted / invalid url: " + trunc(embedUrl, 160));
    return jsonError("host not allowed", 403);
  }
  let master = suppliedMaster;
  if (master) {
    try {
      const media = new URL(master);
      if (media.protocol !== "https:" || !hlsHostAllowed(media.hostname)) {
        return jsonError("media host not allowed", 403);
      }
    } catch { return jsonError("invalid media url", 400); }
  } else {
    const resolved = await resolveStreamwish(embedUrl);
    master = resolved?.url || "";
    if (resolved?.embedUrl) embedUrl = resolved.embedUrl;
  }
  if (!master) return jsonError("could not resolve streamwish embed", 502);
  // Never proxy an arbitrary URL extracted from an embed. Lulu's HLS edge
  // rotates, but its CDN family is constrained by hlsHostAllowed().
  try {
    const media = new URL(master);
    if (media.protocol !== "https:" || !hlsHostAllowed(media.hostname)) {
      logErr("streamwish", `resolved media host rejected: ${media.protocol}//${media.hostname}`);
      return jsonError("resolved media host not allowed", 403);
    }
  } catch {
    return jsonError("invalid resolved media url", 400);
  }
  const hlsReferer = embedUrl.replace(/^https?:\/\/(?:www\.)?(?:luluvdo|luluvido|luluvid|lulustream)\.com(?=\/)/i, "https://luplaylu.com").replace(/^https?:\/\/www\.lulu\.st(?=\/)/i, "https://luplaylu.com");
  const embedOrigin = new URL(hlsReferer).origin;
  const t0 = performance.now();
  try {
    // Preserve Lulu's exact embed Referer first. Some mirrors accept only
    // the origin-root or no Origin header, so retry those shapes on rejection.
    const attempts: Record<string, string>[] = [
      {
        "User-Agent": CHROME_UA,
        "Accept-Language": "es-MX,es;q=0.9,en-US;q=0.8,en;q=0.7",
        "Referer": hlsReferer,
        "Origin": embedOrigin,
        "Accept": "application/vnd.apple.mpegurl, application/x-mpegURL, */*;q=0.8",
      },
      {
        "User-Agent": CHROME_UA,
        "Accept-Language": "es-MX,es;q=0.9,en-US;q=0.8,en;q=0.7",
        "Referer": embedOrigin + "/",
        "Origin": embedOrigin,
        "Accept": "application/vnd.apple.mpegurl, application/x-mpegURL, */*;q=0.8",
      },
      {
        "User-Agent": CHROME_UA,
        "Accept-Language": "es-MX,es;q=0.9,en-US;q=0.8,en;q=0.7",
        "Referer": hlsReferer,
        "Accept": "application/vnd.apple.mpegurl, application/x-mpegURL, */*;q=0.8",
      },
    ];
    let masterRes: Response | null = null;
    for (let i = 0; i < attempts.length; i++) {
      const candidate = await fetch(master, {
        headers: attempts[i],
        redirect: "follow",
        signal: AbortSignal.timeout(12000),
      });
      if (candidate.ok) {
        masterRes = candidate;
        if (i > 0) log("streamwish", `master accepted fallback headers #${i + 1}`);
        break;
      }
      logErr("streamwish", `master attempt #${i + 1} -> ${candidate.status} (${ms(t0)})`);
      try { await candidate.body?.cancel(); } catch { /* release rejected response */ }
      if (candidate.status !== 401 && candidate.status !== 403 && candidate.status !== 429 && candidate.status < 500) {
        return jsonError("upstream " + candidate.status, 502);
      }
    }
    if (!masterRes) return jsonError("upstream rejected Lulu master", 502);
    const body = await masterRes.text();
    if (!body.trimStart().replace(/^\uFEFF/, "").startsWith("#EXTM3U")) {
      logErr("streamwish", `master response was not HLS: status=${masterRes.status}, type=${masterRes.headers.get("content-type") || "unknown"}, bytes=${body.length}, body=${trunc(body, 180)}`);
      return new Response("StreamWish master was not an HLS playlist", {
        status: 415, headers: { "Access-Control-Allow-Origin": "*" },
      });
    }
    const finalMaster = masterRes.url || master;
    log("streamwish", `master -> ${masterRes.status}, ${body.length}B, host=${new URL(finalMaster).hostname} (${ms(t0)})`);
    return cors(rewriteM3u8(body, finalMaster, selfBase, hlsReferer), {
      headers: {
        "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
        "Cache-Control": "no-cache",
      },
    });
  } catch (e) {
    logErr("streamwish", "master THROW -> " + errText(e) + " (" + ms(t0) + ")");
    return jsonError(String(e), 502);
  }
}

// ─── MP4 relay (Dood + zudrama) ─────────────────────────────────────────────
// Los MP4 progresivos de la familia Dood (do7go/playmogo/dood.*) y de
// zudrama.top (playlist de kisskh.org) están gateados por Referer — NO son
// IP-bound, pero el player de Stremio no envía Referer. Este relay lo añade y
// pasa Range para el seeking (respuesta 206 upstream).
function doodMp4HostAllowed(host: string): boolean {
  // CDN generoso: los MP4 de Dood viven en cloudatacdn.com y dominios
  // doodcdn/dscdn/dl-*; también acepta CNAMEs con "dood" en el host.
  // zudrama.* sirve los mp4 de kisskh.org (hlsz.zudrama.top) y exige
  // Referer https://kisskh.org/ (verificado: sin él → 403).
  // hlscdn.vip sirve los mp4 de kisskh.club y exige Referer: https://kisskh.club/.
  return /(?:cloudatacdn|doodcdn|dscdn|dood|zudrama\.|hlscdn\.vip)/i.test(host);
}

// GET /mp4?url=<mp4>&r=<referer> → re-sirve el MP4 con Referer y Range
// passthrough (seeking). Sin señal de timeout: el body se streamea y puede
// durar más que el fetch (cada Range del player es una petición aparte).
async function handleDoodMp4(
  mp4Url: string,
  refererParam: string,
  req: Request
): Promise<Response> {
  let host = "(inválida)";
  let ok = false;
  try { host = new URL(mp4Url).hostname; ok = doodMp4HostAllowed(host); } catch { /* invalid */ }
  if (!ok) {
    logErr("mp4", `host no permitido / url inválida: ${trunc(mp4Url, 160)}`);
    return jsonError("host not allowed", 403);
  }
  if (!refererParam) refererParam = "https://playmogo.com/";
  const referer = refererParam;
  const t0 = performance.now();
  try {
    const headers: Record<string, string> = {
      "User-Agent": CHROME_UA,
      "Referer": referer,
      "Origin": new URL(referer).origin,
      "Accept": "*/*",
    };
    const range = req.headers.get("range");
    if (range) headers["Range"] = range;
    const r = await fetch(mp4Url, { headers, redirect: "follow" });
    if (r.status !== 200 && r.status !== 206) {
      logErr("mp4", `upstream ${r.status} ${trunc(mp4Url, 140)} (${ms(t0)})`);
      return jsonError(`upstream ${r.status}`, 502);
    }
    const out = new Headers({
      "Content-Type": r.headers.get("content-type") || "video/mp4",
      "Accept-Ranges": r.headers.get("accept-ranges") || "bytes",
      "Cache-Control": "no-cache",
    });
    const cr = r.headers.get("content-range");
    if (cr) out.set("Content-Range", cr);
    const cl = r.headers.get("content-length");
    if (cl) out.set("Content-Length", cl);
    log("mp4", `${range ? "206" : r.status} ${host} ${ms(t0)} (range=${range !== null})`);
    return cors(r.body, { status: r.status, headers: out });
  } catch (e) {
    logErr("mp4", `THROW → ${errText(e)} (${ms(t0)})`);
    return jsonError(String(e), 502);
  }
}

// Extract the master m3u8 for a file code.
async function resolveSavefiles(code: string): Promise<string | null> {
  const t0 = performance.now();
  try {
    const r = await fetch("https://streamhls.to/dl", {
      method: "POST",
      headers: {
        "User-Agent": MOBILE_UA,
        "Referer": `https://streamhls.to/e/${code}`,
        "Origin": "https://streamhls.to",
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "text/html,application/xhtml+xml,*/*;q=0.8",
      },
      body: `op=embed&file_code=${code}&auto=1&referer=https://savefiles.com/${code}`,
      redirect: "follow",
      signal: AbortSignal.timeout(12000),
    });
    const html = await r.text();
    const src = html.match(/sources:\s*\["([^"]+\.m3u8[^"]*)"\]/);
    if (src) {
      log("savefiles", `resolve ${code}: POST /dl → ${r.status}, match "sources:" → ${trunc(src[1], 150)} (${ms(t0)})`);
      return src[1];
    }
    const any = html.match(/https:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/);
    if (any) {
      log("savefiles", `resolve ${code}: POST /dl → ${r.status}, match genérico → ${trunc(any[0], 150)} (${ms(t0)})`);
      return any[0];
    }
    logErr("savefiles", `resolve FAIL ${code}: POST /dl → ${r.status}, html sin m3u8: ${trunc(html, 300)}`);
    return null;
  } catch (e) {
    logErr("savefiles", `resolve THROW ${code}: POST /dl → ${errText(e)} (${ms(t0)})`);
    return null;
  }
}

function rewriteM3u8(text: string, sourceUrl: string, selfBase: string, referer: string): string {
  const proxied = (raw: string): string => {
    const absolute = new URL(raw, sourceUrl).toString();
    const target = new URL("/hls", selfBase);
    target.searchParams.set("u", absolute);
    target.searchParams.set("r", referer);
    return target.toString();
  };
  return text.replace(/\r?\n/g, "\n").split("\n").map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith("#")) {
      // HLS tags may contain multiple URI attributes (KEY, MAP, MEDIA,
      // I-FRAME-STREAM-INF, SESSION-KEY). Rewrite every one, including
      // relative paths, absolute paths and query-only references.
      return line.replace(/URI=("([^"]+)"|'([^']+)')/g, (_match, _quoted: string, double: string, single: string) => {
        const uri = double ?? single ?? "";
        return `URI="${proxied(uri)}"`;
      });
    }
    // Every non-comment URI can be either a variant playlist or a media
    // segment. /hls inspects the upstream response and recursively rewrites
    // nested playlists, so extensions and signed query strings are safe.
    return proxied(trimmed);
  }).join("\n");
}

// GET /morencius?url=<embed> → resolve and proxy HLS on the same Deno egress.
async function handleMorencius(embedUrl: string, selfBase: string, suppliedMaster = ""): Promise<Response> {
  let embed: URL;
  try { embed = new URL(embedUrl); }
  catch { return jsonError("invalid embed url", 400); }
  if (!/(^|\.)morencius\.com$/i.test(embed.hostname)) return jsonError("host not allowed", 403);
  const referer = embed.toString();
  const origin = embed.origin;
  const t0 = performance.now();
  try {
    let master = suppliedMaster;
    if (master) {
      let media: URL;
      try { media = new URL(master); }
      catch { return jsonError("invalid media url", 400); }
      if (media.protocol !== "https:" || !hlsHostAllowed(media.hostname)) {
        return jsonError("media host not allowed", 403);
      }
    } else {
      const page = await fetch(referer, {
        headers: {
          "User-Agent": CHROME_UA,
          "Referer": referer,
          "Origin": origin,
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
        redirect: "follow",
        signal: AbortSignal.timeout(12000),
      });
      if (!page.ok) {
        logErr("morencius", "embed " + page.status + " (" + ms(t0) + ")");
        return jsonError("embed upstream " + page.status, 502);
      }
      const html = (await page.text())
        .replace(/&amp;/gi, "&")
        .replace(/&quot;|&#34;|&#x22;/gi, '"')
        .replace(/&#x2f;|&#47;/gi, "/")
        .replace(/\\u0026/gi, "&")
        .replace(/\\u002f/gi, "/")
        .replace(/\\\//g, "/");
      const unpacked = unpackPacker(html) || html;
      const sourceArray = unpacked.match(/["']?sources["']?\s*[:=]\s*(\[[\s\S]*?\])/i)?.[1] || "";
      const fromArray = sourceArray.match(/["']?(?:file|src|url)["']?\s*:\s*["'](https?:\/\/[^"']+\.m3u8[^"']*)["']/i)?.[1];
      master = fromArray || unpacked.match(/https?:\/\/[^"'\\\s<>]+\.m3u8[^"'\\\s<>]*/i)?.[0] || "";
    }
    if (!master) {
      logErr("morencius", "no HLS URL in embed HTML (" + ms(t0) + ")");
      return jsonError("could not resolve Morencius HLS URL", 502);
    }
    const playlist = await fetch(master, {
      headers: {
        "User-Agent": CHROME_UA,
        "Referer": referer,
        "Origin": origin,
        "Accept": "application/vnd.apple.mpegurl, application/x-mpegURL, */*;q=0.8",
      },
      redirect: "follow",
      signal: AbortSignal.timeout(15000),
    });
    if (!playlist.ok) {
      logErr("morencius", "master " + playlist.status + " (" + ms(t0) + ")");
      return jsonError("master upstream " + playlist.status, 502);
    }
    const body = await playlist.text();
    if (!body.trimStart().startsWith("#EXTM3U")) {
      return new Response("Morencius master was not an HLS playlist", {
        status: 415, headers: { "Access-Control-Allow-Origin": "*" },
      });
    }
    log("morencius", "master resolved " + new URL(master).hostname + ", " + body.length + "B (" + ms(t0) + ")");
    return cors(rewriteM3u8(body, playlist.url || master, selfBase, referer), {
      headers: {
        "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
        "Cache-Control": "no-cache",
      },
    });
  } catch (e) {
    logErr("morencius", "THROW " + errText(e) + " (" + ms(t0) + ")");
    return jsonError(String(e), 502);
  }
}

// GET /savefiles?code=... → resolve + serve the rewritten master playlist.
async function handleSavefiles(code: string, selfBase: string): Promise<Response> {
  if (!/^[a-z0-9]{6,}$/i.test(code)) {
    logErr("savefiles", `bad code: "${trunc(code, 60)}"`);
    return jsonError("bad code", 400);
  }
  const master = await resolveSavefiles(code);
  if (!master) return jsonError("could not resolve savefiles code", 502);
  const t0 = performance.now();
  try {
    const r = await fetch(master, {
      headers: { "User-Agent": MOBILE_UA, "Referer": STREAMHLS_REFERER, "Origin": "https://streamhls.to" },
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) {
      logErr("savefiles", `master FAIL ${code}: → ${r.status} (${ms(t0)})`);
      return jsonError(`upstream ${r.status}`, 502);
    }
    const text = await r.text();
    log("savefiles", `master ${code}: → ${r.status}, ${text.length}B reescrito (${ms(t0)})`);
    return cors(rewriteM3u8(text, master, selfBase, STREAMHLS_REFERER), {
      headers: { "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-cache" },
    });
  } catch (e) {
    logErr("savefiles", `master THROW ${code}: → ${errText(e)} (${ms(t0)})`);
    return jsonError(String(e), 502);
  }
}

// GET /hls?u=<abs>&r=<referer> → proxy a variant playlist (rewritten) or a segment (streamed).
async function handleHls(rawUrl: string, referer: string, selfBase: string, gpFlag = false, req?: Request): Promise<Response> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    logErr("hls", `url inválida: ${trunc(rawUrl, 120)}`);
    return jsonError("invalid url", 400);
  }
  const gpAllowed = gpFlag && /(^|\.)goplay\.su/i.test(referer || "");
  if (!hlsHostAllowed(u.hostname) && !gpAllowed) {
    logErr("hls", `host no permitido: ${u.hostname}`);
    return jsonError("host not allowed", 403);
  }
  const t0 = performance.now();
  const method = req?.method === "HEAD" ? "HEAD" : "GET";
  const range = req?.headers.get("Range");
  const hlsReferer = referer || STREAMHLS_REFERER;
  const isLuluRequest = (() => {
    try {
      return /(^|\.)(?:luplaylu\.com|lulustream\.com|luluvid\.com|luluvdo\.com|luluvido\.com|lulu\.st)$/i.test(new URL(hlsReferer).hostname);
    } catch { return false; }
  })();
  const tryHeaders = (ua: string): Record<string, string> => {
    const headers: Record<string, string> = {
      // Do not change the browser identity halfway through a Lulu HLS session.
      "User-Agent": isLuluRequest ? CHROME_UA : ua,
      "Referer": hlsReferer,
      "Origin": new URL(hlsReferer).origin,
    };
    if (isLuluRequest) headers["Accept-Language"] = "es-MX,es;q=0.9,en-US;q=0.8,en;q=0.7";
    if (range) headers.Range = range;
    return headers;
  };
  try {
    let usedChrome = false;
    let r = await fetch(rawUrl, { method, headers: tryHeaders(MOBILE_UA), signal: AbortSignal.timeout(20000) });
    if (!r.ok && r.status !== 206) {
      logErr("hls", `UA móvil → ${r.status}, reintento con Chrome: ${u.hostname}`);
      r = await fetch(rawUrl, { method, headers: tryHeaders(CHROME_UA), signal: AbortSignal.timeout(20000) });
      usedChrome = true;
    }
    if (!r.ok && r.status !== 206) {
      logErr("hls", `FAIL ${u.pathname} → ${r.status} (${ms(t0)})`);
      return new Response(`upstream ${r.status}`, { status: r.status, headers: { "Access-Control-Allow-Origin": "*" } });
    }
    let ct = r.headers.get("Content-Type") || "";
    const path = u.pathname.toLowerCase();
    const isPlaylistHint = /\.m3u8$/i.test(path) || /mpegurl/i.test(ct);
    if (isPlaylistHint) {
      let body = await r.text();
      // Lulu/CDN edges sometimes return an HLS playlist from an extensionless
      // endpoint or with application/octet-stream. If a hinted playlist is
      // actually an anti-bot page, retry once with the desktop browser UA.
      if (!body.trimStart().replace(/^\uFEFF/, "").startsWith("#EXTM3U") && !usedChrome) {
        logErr("hls", `non-HLS response to mobile UA; retrying with Chrome: ${u.hostname}`);
        r = await fetch(rawUrl, { method, headers: tryHeaders(CHROME_UA), signal: AbortSignal.timeout(20000) });
        usedChrome = true;
        ct = r.headers.get("Content-Type") || "";
        if (r.ok || r.status === 206) body = await r.text();
      }
      if (!r.ok && r.status !== 206) {
        logErr("hls", `Chrome retry FAIL ${u.pathname} → ${r.status} (${ms(t0)})`);
        return new Response(`upstream ${r.status}`, { status: r.status, headers: { "Access-Control-Allow-Origin": "*" } });
      }
      if (!body.trimStart().replace(/^\uFEFF/, "").startsWith("#EXTM3U")) {
        logErr("hls", `non-HLS response from ${u.hostname}: ${body.slice(0, 100).replace(/\s+/g, " ")}`);
        return new Response("Upstream playlist URL returned non-HLS content", { status: 415, headers: { "Access-Control-Allow-Origin": "*" } });
      }
      log("hls", `playlist ${u.pathname} → ${r.status}, ${body.split("\n").length} líneas (${ms(t0)})`);
      return cors(rewriteM3u8(body, r.url || rawUrl, selfBase, referer || STREAMHLS_REFERER), {
        headers: { "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8", "Cache-Control": "no-cache" },
      });
    }

    // Do not assume every HLS playlist ends in .m3u8 or has an HLS MIME type.
    // Lulu commonly uses opaque/extensionless CDN URLs. Peek at the first
    // response chunk: if it begins with #EXTM3U, treat it as a playlist;
    // otherwise stream the bytes through unchanged without buffering a video.
    if (r.body) {
      const reader = r.body.getReader();
      const first = await reader.read();
      const decoder = new TextDecoder();
      const prefix = first.value ? decoder.decode(first.value, { stream: !first.done }) : "";
      if (prefix.trimStart().replace(/^\uFEFF/, "").startsWith("#EXTM3U")) {
        let body = prefix;
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          body += decoder.decode(part.value, { stream: true });
        }
        body += decoder.decode();
        log("hls", `playlist (content-sniffed) ${u.pathname} → ${r.status}, ${body.split("\n").length} líneas (${ms(t0)})`);
        return cors(rewriteM3u8(body, r.url || rawUrl, selfBase, referer || STREAMHLS_REFERER), {
          headers: { "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8", "Cache-Control": "no-cache" },
        });
      }
      const passthrough = new ReadableStream<Uint8Array>({
        async start(controller) {
          try {
            if (first.value) controller.enqueue(first.value);
            while (true) {
              const part = await reader.read();
              if (part.done) break;
              controller.enqueue(part.value);
            }
            controller.close();
          } catch (error) {
            controller.error(error);
          }
        },
        cancel(reason) { return reader.cancel(reason); },
      });
      const headers = new Headers({
        "Content-Type": ct || (/\.(?:key|bin)$/i.test(path) ? "application/octet-stream" : "video/mp2t"),
        "Cache-Control": "no-store",
        "Accept-Ranges": r.headers.get("Accept-Ranges") || "bytes",
        "Access-Control-Allow-Headers": "Range, Origin, Accept",
        "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
      });
      for (const name of ["Content-Length", "Content-Range", "Last-Modified", "ETag"]) {
        const value = r.headers.get(name);
        if (value) headers.set(name, value);
      }
      log("hls", `media ${u.pathname} → ${r.status} ${ct || "video/MP2T"} (${ms(t0)}, range=${!!range})`);
      return cors(method === "HEAD" ? null : passthrough, { status: r.status, headers });
    }
    const headers = new Headers({
      "Content-Type": ct || "video/mp2t",
      "Cache-Control": "no-store",
      "Accept-Ranges": r.headers.get("Accept-Ranges") || "bytes",
      "Access-Control-Allow-Headers": "Range, Origin, Accept",
      "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
    });
    for (const name of ["Content-Length", "Content-Range", "Last-Modified", "ETag"]) {
      const value = r.headers.get(name);
      if (value) headers.set(name, value);
    }
    return cors(null, { status: r.status, headers });
  } catch (e) {
    logErr("hls", `THROW ${u.pathname} → ${errText(e)} (${ms(t0)})`);
    return new Response(String(e), { status: 502, headers: { "Access-Control-Allow-Origin": "*" } });
  }
}

async function handler(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const selfBase = url.origin;

  const key = url.searchParams.get("u")
    || url.searchParams.get("code")
    || url.searchParams.get("url");
  log(
    "req",
    `${req.method} ${url.pathname}${key ? ` ${trunc(key, 140)}` : ""}`
  );

  if (req.method === "OPTIONS") return cors(null, { status: 204 });

  if (url.pathname === "/savefiles") {
    return handleSavefiles((url.searchParams.get("code") || "").trim(), selfBase);
  }
  if (url.pathname === "/streamwish") {
    return handleStreamwish((url.searchParams.get("url") || "").trim(), selfBase, (url.searchParams.get("media") || "").trim());
  }
  if (url.pathname === "/morencius") {
    return handleMorencius((url.searchParams.get("url") || "").trim(), selfBase, (url.searchParams.get("media") || "").trim());
  }
  if (url.pathname === "/byse") {
    const H: ByseHelpers = { cors, jsonError, rewriteM3u8, log, logErr, ms, errText, trunc };
    return handleByse((url.searchParams.get("url") || "").trim(), selfBase, H);
  }
  if (url.pathname === "/mp4") {
    return handleDoodMp4(
      (url.searchParams.get("url") || "").trim(),
      (url.searchParams.get("r") || "").trim(),
      req
    );
  }
  if (url.pathname === "/hls") {
    return handleHls(url.searchParams.get("u") || "", url.searchParams.get("r") || "", selfBase, url.searchParams.get("gp") === "1", req);
  }
  const target = url.searchParams.get("url");
  if (!target) {
    return cors(JSON.stringify({ ok: true, usage: "/fetch?url=… | /savefiles?code=… | /streamwish?url=… | /morencius?url=… | /byse?url=… | /hls?u=…&r=… | /mp4?url=…" }), {
      headers: { "Content-Type": "application/json" },
    });
  }
  return handleFetch(target);
}

Deno.serve(
  { port: Number(Deno.env.get("PORT")) || 8000 },
  handler
);