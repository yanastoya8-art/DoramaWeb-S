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

/** /stream/{type}/{id}.json — fan-out de streams de las fuentes.
 * Cache v32: invalidates stale provider results and media-format hints after direct HLS/MP4 output changes.
 *  Solo cachea si encontró ≥1 stream (un resultado vacío se re-prueba la
 *  próxima vez en vez de quedar castigado hasta el TTL). */
export async function streamRoute(
  url: URL,
  env: Env
): Promise<Response | null> {
  const streamM = url.pathname.match(STREAM_RE);
  if (!streamM) return null;
  const id = safeDecode(streamM[2]);
  const cached = await cacheGet(`stream:v41:${id}`, env.STREAM_CACHE);
  if (cached) return json(cached);
  try {
    const { isDecoyUrl } = await import("../lib/extractors");
    const result = await getStreams(id, env);
    result.streams = result.streams.filter(
      (st: { url?: string; externalUrl?: string }) =>
        typeof st.url === "string" && /^https?:\/\//i.test(st.url) &&
        !isDecoyUrl(st.url)
    );
    // Stremio prominently displays the stream "name"; title is often hidden
    // behind a secondary row. Promote extracted metadata into name so quality
    // and audio remain visible in clients that do not render title consistently.
    result.streams = result.streams.map((st: { name?: string; title?: string }) => {
      const title = String(st.title || "");
      const quality = title.match(/\[(2160|1440|1080|720|576|480|360)p\]/i)?.[1];
      const audio = title.match(/\[Audio:\s*([^\]]+)\]/i)?.[1];
      const metadata = [quality ? quality + "p" : "", audio ? "Audio: " + audio.trim() : ""].filter(Boolean).join(" · ");
      if (!metadata) return st;
      const name = String(st.name || "Stream");
      if (name.toLowerCase().includes(metadata.toLowerCase())) return st;
      return { ...st, name: name + " · " + metadata };
    });
    // Only playable streams are exposed. Empty providers and upstream
    // failures are intentionally silent in Stremio's stream list.
    const payload = { streams: result.streams };
    // Caché solo con streams reales: un episodio que falló en todas las
    // fuentes no debe quedar 30 min "vacío" por un fallo transitorio.
    if (result.streams.length > 0)
      await cacheSet(`stream:v41:${id}`, payload, TTL.stream, env.STREAM_CACHE);
    return json(payload);
  } catch (e) {
    return json({ streams: [] });
  }
}
