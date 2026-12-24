import { Env } from "../lib/types";
import { json, safeDecode } from "../lib/http";
import { TTL, cacheGet, cacheSet } from "../lib/cache";
import { getCatalog } from "../services/catalog";
import { getMeta } from "../services/meta";
import { getStreams } from "../services/streams";
import { indexMetaSeries } from "../lib/identity/seriesIdentity";

// ---------------------------------------------------------------------------
// Endpoints de Stremio: catálogo, meta y streams. Cada handler hace su propio
// match del path y devuelve null si la URL no es suya; el router de index.ts
// solo los encadena. Comparten caché KV y fail-soft (respuesta parcial de
// error en vez de HTTP 5xx).
// ---------------------------------------------------------------------------

const CATALOG_RE = /^\/catalog\/([^/]+)\/([^/]+?)(?:\/([^/]+))?\.json$/;
const META_RE = /^\/meta\/([^/]+)\/(.+)\.json$/;
const STREAM_RE = /^\/stream\/([^/]+)\/(.+)\.json$/;

/** /catalog/{type}/{catalogId}/{extra}.json — listado de series.
 *  Caché: alldoramas cuesta ~15 requests/página → 1h; el resto → TTL.catalog. */
export async function catalogRoute(
  url: URL,
  env: Env
): Promise<Response | null> {
  const catM = url.pathname.match(CATALOG_RE);
  if (!catM) return null;
  const catalogId = catM[2];
  const extraStr = catM[3] ?? "";
  const query = url.searchParams;
  const extra: Record<string, string> = {};
  if (extraStr)
    extraStr.split("&").forEach((p) => {
      const [k, v] = p.split("=");
      if (k && v) extra[k] = safeDecode(v);
    });
  if (query.get("search")) extra.search = query.get("search")!;
  if (query.get("genre")) extra.genre = query.get("genre")!;
  const cacheKey = `catalog:${catalogId}:${extra.search || ""}:${
    extra.genre || ""
  }:${extra.skip || ""}`;
  const cached = await cacheGet(cacheKey, env.STREAM_CACHE);
  if (cached) return json(cached);
  try {
    const result = await getCatalog(catalogId, extra, env);
    // Solo cachea si hay contenido: un resultado vacío (búsqueda sin hits o
    // catalogId desconocido) no debe escribir claves KV que un cliente mal
    // intencionado puede multiplicar a mano.
    if (result?.metas?.length > 0)
      await cacheSet(
        cacheKey,
        result,
        // Consolidado y TMDB cuestan ~15 requests/página (el TMDB además
        // mapea hasta 40 títulos a TMDB): 1 h en vez de los 10 min estándar.
        catalogId.startsWith("alldoramas") || catalogId === "tmdb-doramas"
          ? 60 * 60
          : TTL.catalog,
        env.STREAM_CACHE
      );
    return json(result);
  } catch (e) {
    return json({ metas: [], error: String(e) });
  }
}

/** /meta/{type}/{id}.json — ficha de la serie con su lista de episodios.
 *  Clave v3: las metas de fuentes API enriquecidas (kissasia) traen géneros y
 *  año que el scraper no tenía — bump para no servir metas cacheados viejos. */
export async function metaRoute(
  url: URL,
  tmdbKey: string,
  env: Env
): Promise<Response | null> {
  const metaM = url.pathname.match(META_RE);
  if (!metaM) return null;
  const id = safeDecode(metaM[2]);
  const cached = await cacheGet(`meta:v3:${id}`, env.STREAM_CACHE);
  if (cached) return json(cached);
  try {
    const result = await getMeta(id, tmdbKey, env);
    // Ficha con contenido → TTL estándar (2 h). Vacía ({meta: null}: API
    // caída, id desconocido) → castigo corto (10 min), para que un fallo
    // puntual no deje la ficha muerta hasta su TTL completo.
    await cacheSet(
      `meta:v3:${id}`,
      result,
      result?.meta ? TTL.meta : TTL.metaNeg,
      env.STREAM_CACHE
    );
    // Índice id-de-video → ficha de la serie: es lo que permite al fan-out
    // de streams buscar en cada sitio con el título real de la serie (y con
    // su tt/tmdb) en vez de deducirlo del slug del episodio.
    if (result?.meta) await indexMetaSeries(result.meta, env);
    return json(result);
  } catch (e) {
    return json({ meta: null, error: String(e) });
  }
}

/** Probe the actual relay before advertising a stream. HLS must return an #EXTM3U
 * playlist and MP4 must return a media response, not an HTML player shell.
 * The bounded Range request avoids downloading video bytes during validation. */
export async function probeStreamPlayable(stream: any): Promise<{ playable: boolean; reason: string }> {
  const target = typeof stream?.url === "string" ? stream.url : "";
  const filename = String(stream?.behaviorHints?.filename || "");
  if (!/^https:\/\//i.test(target)) return { playable: false, reason: "invalid URL" };
  const hls = /\.m3u8(?:$|[?#])/i.test(target) || /\.m3u8$/i.test(filename) || /\/byse(?:\?|$)/i.test(target);
  const mp4 = /\.mp4(?:$|[?#])/i.test(target) || /\.mp4$/i.test(filename) || /\/proxy\/mp4(?:\?|$)|\/mp4\?/i.test(target);
  if (!hls && !mp4) return { playable: false, reason: "unknown media format" };

  const probePlaylist = async (playlistUrl: string, depth = 0): Promise<{ playable: boolean; reason: string }> => {
    if (depth > 2) return { playable: false, reason: "playlist nesting limit" };
    const response = await fetch(playlistUrl, {
      headers: { Accept: "application/vnd.apple.mpegurl, application/x-mpegURL, */*;q=0.8" },
      redirect: "follow",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) { await response.body?.cancel().catch(() => {}); return { playable: false, reason: "playlist HTTP " + response.status }; }
    const contentType = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (contentType === "text/html" || contentType.includes("json")) { await response.body?.cancel().catch(() => {}); return { playable: false, reason: "playlist returned " + contentType }; }
    const body = await response.text();
    if (!/^\s*#EXTM3U(?:\s|$)/i.test(body)) return { playable: false, reason: "response is not an HLS playlist: " + body.slice(0, 100).replace(/\s+/g, " ") };
    const lines = body.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const variantIndex = lines.findIndex((line) => line.startsWith("#EXT-X-STREAM-INF"));
    if (variantIndex >= 0) {
      const variant = lines.slice(variantIndex + 1).find((line) => !line.startsWith("#"));
      return variant ? probePlaylist(new URL(variant, playlistUrl).toString(), depth + 1) : { playable: false, reason: "master playlist has no variant" };
    }
    const segment = lines.find((line) => !line.startsWith("#"));
    if (!segment) return { playable: false, reason: "media playlist has no segment URI" };
    const segmentUrl = new URL(segment, playlistUrl).toString();
    const segmentResponse = await fetch(segmentUrl, {
      headers: { Range: "bytes=0-0", Accept: "*/*" },
      redirect: "follow",
      signal: AbortSignal.timeout(5000),
    });
    if (!segmentResponse.ok && segmentResponse.status !== 206) { await segmentResponse.body?.cancel().catch(() => {}); return { playable: false, reason: "first segment HTTP " + segmentResponse.status }; }
    const segmentType = (segmentResponse.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    const playable = segmentType !== "text/html" && !segmentType.includes("json");
    await segmentResponse.body?.cancel().catch(() => {});
    return { playable, reason: playable ? "playlist and first segment respond" : "first segment returned " + segmentType };
  };

  try {
    if (hls) return await probePlaylist(target);
    const response = await fetch(target, {
      method: "GET",
      headers: { Range: "bytes=0-31", Accept: "video/mp4, application/octet-stream, */*;q=0.8" },
      redirect: "follow",
      signal: AbortSignal.timeout(6500),
    });
    if (!response.ok && response.status !== 206) { await response.body?.cancel().catch(() => {}); return { playable: false, reason: "MP4 HTTP " + response.status }; }
    const contentType = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    const playable = contentType === "video/mp4" || contentType === "application/octet-stream";
    await response.body?.cancel().catch(() => {});
    return { playable, reason: playable ? "MP4 media response" : "MP4 returned " + contentType };
  } catch (error) {
    return { playable: false, reason: String(error).slice(0, 180) };
  }
}

export async function isPlayableStream(stream: any): Promise<boolean> {
  return (await probeStreamPlayable(stream)).playable;
}

/** /stream/{type}/{id}.json — validate actual media and omit unresolved providers. */
export async function streamRoute(
  url: URL,
  env: Env
): Promise<Response | null> {
  const streamM = url.pathname.match(STREAM_RE);
  if (!streamM) return null;
  const id = safeDecode(streamM[2]);
  const cached = await cacheGet(`stream:v57:${id}`, env.STREAM_CACHE);
  if (cached) return json(cached);
  try {
    const { isDecoyUrl } = await import("../lib/extractors");
    const result = await getStreams(id, env);
    const candidates = result.streams.filter(
      (st: { url?: string; externalUrl?: string }) =>
        typeof st.url === "string" && /^https?:\/\//i.test(st.url) &&
        !isDecoyUrl(st.url)
    );
    const checks = await Promise.all(candidates.map(async (stream: any) => ({
      stream,
      probe: await probeStreamPlayable(stream),
    })));
    result.streams = checks.filter((entry) => entry.probe.playable).map((entry) => entry.stream);
    // Strip provider-supplied quality/audio-language decorations from
    // both visible Stremio fields. Keep the actual provider/source names.
    const stripStreamLabels = (value: unknown): string =>
      String(value || "")
        .replace(/\s*\[[^\]]*(?:\b(?:2160|1440|1080|720|576|480|360)p\b|Audio\s*:|Language\s*:)[^\]]*\]/gi, "")
        .replace(/\s*(?:·|\||,)\s*(?:\b(?:2160|1440|1080|720|576|480|360)p\b|Audio\s*:\s*[^|,\]]+|Language\s*:\s*[^|,\]]+)/gi, "")
        .replace(/\s{2,}/g, " ")
        .trim();
    result.streams = result.streams.map((st: { name?: string; title?: string }) => ({
      ...st,
      ...(st.name ? { name: stripStreamLabels(st.name) } : {}),
      ...(st.title ? { title: stripStreamLabels(st.title) } : {}),
    }));
    // Only playable streams are exposed. Empty providers and upstream
    // failures are intentionally silent in Stremio's stream list.
    const payload = { streams: result.streams };
    // Caché solo con streams reales: un episodio que falló en todas las
    // fuentes no debe quedar 30 min "vacío" por un fallo transitorio.
    if (result.streams.length > 0)
      await cacheSet(`stream:v57:${id}`, payload, 120, env.STREAM_CACHE);
    return json(payload);
  } catch (e) {
    return json({ streams: [] });
  }
}
