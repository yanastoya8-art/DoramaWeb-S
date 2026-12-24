import { Env, MetaPreview, MetaResult } from "../lib/types";
import { genreLabelForMeta, genreSlug } from "../genres";
import { CHROME_UA, racerFetch } from "../lib/http";
import { cacheGet, cacheSet } from "../lib/cache";
import { fetchTmdb } from "../lib/tmdb/legacy";
import { decodeEntities, toMetaPreview } from "../lib/html";
import { denoBaseFromEnv, DOOD_HOSTS_RE, STREAMWISH_HOSTS_RE } from "../lib/hosts";
import { makeStreamDeduper } from "../lib/streams";
import { inspectHlsMetadata } from "../lib/extractors";
import { extractDood, extractMp4upload } from "../lib/extractors";
import {
  mediaflowExtractorUrl,
  mediaflowFromEnv,
  mediaflowHostForEmbed,
  mediaflowStreamUrl,
} from "../lib/mediaflow";
import { SourceBase } from "./base";
const PANDRAMA_BASE = "https://pandrama.vip";

// /explorar acepta filters=<encodeURIComponent(btoa(JSON))>. mainTypes id 2
// es "Drama" (el tipo principal del sitio — todos los dramas asiáticos);
// los géneros son IDS numéricos (value-lists API, src/genres.ts) con
// operator hasAll. Excluye server-side "Shorts" (mainType 4) y películas
// (mainType 1). Pagina con &page=N (Laravel: per_page=48, total).
//
// Formato confirmado in-vivo (oct. 2026): el propio SPA compone
// encodeURIComponent(btoa(JSON.stringify(filters))) y el filtro de género
// devuelve catálogos propios (romance/boys-love/animación verificados).
function pandramaExplorePath(genres?: number[]): string {
  const filters: { key: string; value: number[]; operator: "hasAll" }[] = [
    { key: "mainTypes", value: [2], operator: "hasAll" },
  ];
  if (genres?.length) {
    filters.push({ key: "genres", value: genres, operator: "hasAll" });
  }
  const b64 = encodeURIComponent(btoa(JSON.stringify(filters)));
  return `${PANDRAMA_BASE}/explorar?filters=${b64}&order=views_day:desc`;
}

const PANDRAMA_PAGE_SIZE = 48;

// El fan-out de src/services/streams.ts consulta las demás fuentes con un slug canónico
// "titulo-NxM", pero los IDs pandrama son videos (`pandrama:{titleId}:ep:{videoId}`).
// Resuelve el video a episodio vía /ver/{videoId} (que trae
// episodePage.title.slug y episode.season_number/episode_number) y cachea el
// resultado en KV: acierto 24h, fallo 15 min (para no martillar /ver en bucle).
const PANDRAMA_FANOUT_TTL = 24 * 60 * 60;
const PANDRAMA_FANOUT_MISS_TTL = 15 * 60;

async function fetchPandramaData(path: string, env?: Env): Promise<any | null> {
  const url = path.startsWith("http") ? path : `${PANDRAMA_BASE}${path.startsWith("/") ? "" : "/"}${path}`;

  try {
    const html = await racerFetch(url, env, {
      headers: {
        "User-Agent": CHROME_UA,
        Referer: `${PANDRAMA_BASE}/`,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
      proxyTimeoutMs: 11000,
    });
    const m = html.match(/window\.bootstrapData\s*=\s*(\{[\s\S]*?\});\s*<\/script>/);
    if (!m) return null;
    return JSON.parse(m[1]);
  } catch (e) {
    console.log(`[pandrama] fetchPandramaData failed for ${path}: ${e}`);
    return null;
  }
}

function normalizePoster(rawPoster?: string): string {
  if (!rawPoster) return "";
  if (rawPoster.startsWith("http")) return rawPoster;
  return `${PANDRAMA_BASE}/${rawPoster.replace(/^\//, "")}`;
}

// Defensa por si la fuente vuelve a mezclar shorts: main_type llega como
// "Shorts" (catálogo) o "shorts" (búsqueda), así que se compara en minúsculas.
function isPandramaShort(item: any): boolean {
  const types = Array.isArray(item?.main_types) ? item.main_types : [];
  if (types.some((t: any) => String(t?.name || "").toLowerCase() === "shorts")) return true;
  return String(item?.main_type || "").toLowerCase() === "shorts";
}

/** Pandrama: SPA Laravel con `window.bootstrapData` — NO es scraping de
 * grilla ni usa el esqueleto HTML de la base: los tres templates son
 * override completo. La clase aporta identidad + los overrides delegando el
 * desarmado de bootstrapData (fetchPandramaData). */
class PandramaSource extends SourceBase {
  readonly prefix = "pandrama";
  readonly label = "Pandrama";
  readonly catalogId = "pandrama";
  readonly siteUrl = PANDRAMA_BASE;

  // Episodio = "pandrama:{titleId}:ep:{videoId}" (getMeta). Los ids de
  // catálogo ("pandrama:{titleId}:{slug}") no llevan el marcador ":ep:" y
  // cuentan como serie.
  readonly epIdPattern = "\\d+:ep:\\d+";

  // Conversión pura id↔slug: el side effect (fetch + cache KV) vive en
  // resolveVideoSlug. Los ids de catálogo no llevan ":ep:" y devuelven el
  // content tal cual (el slice dejaría "{titleId}:{slug}").
  override async toEpSlug(rawId: string, env?: Env): Promise<string> {
    const content = rawId.slice(this.prefix.length + 1);
    if (!content.includes(":ep:")) return content;
    return this.resolveVideoSlug(content.split(":ep:")[1] || "", env!);
  }

  // El video no da slug comparable: se resuelve a "titulo-NxM" para el
  // fan-out vía /ver/{videoId} (trae episodePage.title.slug y
  // episode.season_number/episode_number), cacheado en KV: acierto 24h,
  // fallo 15 min (para no martillar /ver en bucle).
  private async resolveVideoSlug(videoId: string, env: Env): Promise<string> {
    const key = `pandrama:fanout:v1:${videoId}`;
    const cached = (await cacheGet(key, env.STREAM_CACHE)) as
      | { slug?: string }
      | null;
    if (cached) return cached.slug || "";

    let slug = "";
    try {
      const data = await fetchPandramaData(`/ver/${videoId}`, env);
      const page = data?.loaders?.episodePage;
      const titleSlug = String(page?.title?.slug || "").toLowerCase();
      const s = Number(page?.episode?.season_number || 1);
      const e = Number(page?.episode?.episode_number || 1);
      if (titleSlug) slug = `${titleSlug}-${s}x${e}`;
    } catch {
      slug = "";
    }
    await cacheSet(
      key,
      { slug },
      slug ? PANDRAMA_FANOUT_TTL : PANDRAMA_FANOUT_MISS_TTL,
      env.STREAM_CACHE
    );
    return slug;
  }

  // No aplican: esta fuente no baja páginas HTML de episodio ni extrae
  // embeds del player (los streams vienen de bootstrapData).
  protected buildPageUrl(slug: string): string {
    return slug;
  }

  protected extractEmbeds(): Promise<string[]> {
    return Promise.resolve([]);
  }

  // ── Catálogo (override: search / genre-channel / directorio bootstrapData) ──
  override async getCatalog(
    extra: Record<string, string>,
    env?: Env
  ): Promise<{ metas: MetaPreview[] }> {
    const q = (extra.search || "").trim();
    if (q) {
      const data = await fetchPandramaData(`/search/${encodeURIComponent(q)}`, env);
      const results = data?.loaders?.searchPage?.results || [];
      return this.toMetas(results.filter((item: any) => !isPandramaShort(item)));
    }
    // Género (label ES → id pandrama vía la lista maestra, src/genres.ts):
    // el filtro genres=[id] hasAll devuelve el catálogo propio del género
    // (validado in-vivo); paginado y shape idénticos al directorio.
    const g = (extra.genre || "").trim();
    if (g) {
      const genreId = genreSlug("pandrama", g);
      if (!genreId) return { metas: [] };
      const gpage = Math.floor(Number(extra.skip || 0) / PANDRAMA_PAGE_SIZE) + 1;
      const data = await fetchPandramaData(
        `${pandramaExplorePath([Number(genreId)])}&page=${gpage}`,
        env
      );
      return this.toMetas(
        (data?.loaders?.channelPage?.channel?.content?.data || []).filter(
          (item: any) => !isPandramaShort(item)
        )
      );
    }
    const page = Math.floor(Number(extra.skip || 0) / PANDRAMA_PAGE_SIZE) + 1;
    const data = await fetchPandramaData(
      `${pandramaExplorePath()}&page=${page}`,
      env
    );
    return this.toMetas(
      (data?.loaders?.channelPage?.channel?.content?.data || []).filter(
        (item: any) => !isPandramaShort(item)
      )
    );
  }

  private toMetas(items: any[]) {
    return {
      metas: items.map((item: any) =>
        toMetaPreview({
          id: `pandrama:${item.id}:${item.slug || "dorama"}`,
          name: decodeEntities(item.name || "Dorama"),
          poster: normalizePoster(item.poster),
        })
      ),
    };
  }

  // ── Meta (override: bootstrapData — titlePage.title + episodes.map) ──
  override async getMeta(
    id: string,
    tmdbKey: string,
    env?: Env
  ): Promise<MetaResult> {
    // id format: pandrama:{titleId}:{slug} or pandrama:{titleId}
    const raw = id.slice("pandrama:".length);
    const parts = raw.split(":");
    const titleId = parts[0];
    const slug = parts[1] || "dorama";

    const data = await fetchPandramaData(`/titulo/${titleId}/${slug}`, env);
    const titlePage = data?.loaders?.titlePage;
    if (!titlePage || !titlePage.title) {
      return { meta: null };
    }

    const titleObj = titlePage.title;
    const name = decodeEntities(titleObj.name || "Dorama");
    const poster = normalizePoster(titleObj.poster);
    const description = decodeEntities(titleObj.description || "");
    const episodesData = titlePage.episodes?.data || [];

    // Géneros de la ficha: titlePage.title.genres llega inline en el propio
    // bootstrapData con {id, name, display_name}. La lista maestra registra
    // los slugs pandrama como IDs numéricos (src/genres.ts), así que id=12 →
    // "Acción y aventura" canónica; los no registrados muestran su
    // display_name tal cual. Dedup por label, en orden de llegada de la API.
    const genres: string[] = [];
    const gSeen = new Set<string>();
    for (const g of titleObj.genres || []) {
      if (!g?.id && g?.id !== 0) continue;
      const label = genreLabelForMeta(
        "pandrama",
        String(g.id),
        g.display_name || g.name
      );
      if (!label || gSeen.has(label)) continue;
      gSeen.add(label);
      genres.push(label);
    }

    const videos: any[] = [];
    if (Array.isArray(episodesData) && episodesData.length > 0) {
      episodesData.forEach((ep: any) => {
        const s = ep.season_number || 1;
        const e = ep.episode_number || 1;
        const videoId = ep.primary_video?.id || ep.id;
        videos.push({
          id: `pandrama:${titleObj.id}:ep:${videoId}`,
          title: `T${s} · Episodio ${e}`,
          season: s,
          episode: e,
          // El bootstrapData trae el still de TMDB por episodio; si falta,
          // usa el póster de la serie.
          thumbnail: normalizePoster(ep.poster) || poster,
        });
      });
    } else if (titleObj.primary_video?.id) {
      videos.push({
        id: `pandrama:${titleObj.id}:ep:${titleObj.primary_video.id}`,
        title: name,
        season: 1,
        episode: 1,
      });
    }

    const tmdb = await fetchTmdb(name, tmdbKey);

    return {
      meta: {
        id,
        type: "series",
        name,
        poster: tmdb?.poster || poster,
        background: tmdb?.background || poster,
        description: tmdb?.description || description,
        posterShape: "poster",
        releaseInfo: tmdb?.year || (titleObj.year ? String(titleObj.year) : ""),
        genres,
        videos,
      },
    };
  }

  // ── Streams (override completo: alternative_videos, no es HTML embeds) ──
  override async getStreams(rawId: string, env: Env) {
    let videoId: string | null = null;
    let epSlug = "";

    if (rawId.startsWith("pandrama:")) {
      const content = rawId.slice("pandrama:".length);
      if (content.includes(":ep:")) {
        videoId = content.split(":ep:")[1];
      } else {
        epSlug = content;
      }
    } else {
      epSlug = rawId;
    }

    // Si no hay videoId pero hay epSlug (ej: tu-taxi-personal-1x1 desde
    // fan-out de otra fuente): resolver video vía búsqueda + /titulo.
    if (!videoId && epSlug) {
      const sxeM = epSlug.match(/^(.*?)-(\d+)x(\d+)$/);
      if (sxeM) {
        const seriesSlug = sxeM[1];
        const targetS = parseInt(sxeM[2], 10);
        const targetE = parseInt(sxeM[3], 10);

        const searchData = await fetchPandramaData(
          `/search/${encodeURIComponent(seriesSlug.replace(/-/g, " "))}`,
          env
        );
        const results = searchData?.loaders?.searchPage?.results || [];
        const best = results[0];
        if (best?.id) {
          const titleData = await fetchPandramaData(
            `/titulo/${best.id}/${best.slug || "dorama"}`,
            env
          );
          const episodes = titleData?.loaders?.titlePage?.episodes?.data || [];
          const ep = episodes.find(
            (e: any) =>
              (e.season_number || 1) === targetS &&
              (e.episode_number || 1) === targetE
          );
          if (ep?.primary_video?.id) videoId = String(ep.primary_video.id);
        }
      }
    }

    if (!videoId) return { streams: [] };

    const data = await fetchPandramaData(`/ver/${videoId}`, env);
    const epPage = data?.loaders?.episodePage;
    if (!epPage) return { streams: [] };

    const rawAlt: any[] = epPage.alternative_videos || [];
    if (rawAlt.length === 0 && epPage.current_video) {
      rawAlt.push(epPage.current_video);
    }

    // El sitio mudó los servers a `src: ""` + `sealed_src` firmado
    // (/api/v1/videos/{id}/source?expires=…&signature=…), que devuelve
    // {id, src, type}. Se resuelve en paralelo (directo + relay Deno) antes
    // de clasificar; si falla, el server se queda sin src y se salta.
    const altVideos = await Promise.all(
      rawAlt.map(async (v) => {
        if (v?.src || !v?.sealed_src) return v;
        try {
          const sealedUrl = String(v.sealed_src).startsWith("http")
            ? String(v.sealed_src)
            : `${PANDRAMA_BASE}${v.sealed_src}`;
          const txt = await racerFetch(sealedUrl, env, {
            headers: {
              "User-Agent": CHROME_UA,
              Referer: `${PANDRAMA_BASE}/ver/${videoId}`,
              Accept: "application/json, text/plain, */*",
            },
            minLen: 10,
            directTimeoutMs: 7000,
            proxyTimeoutMs: 9000,
          });
          const data = JSON.parse(txt);
          if (data?.src) {
            return { ...v, src: String(data.src), type: data.type || v.type };
          }
        } catch (e) {
          console.log(`[pandrama] sealed_src falló para ${v?.id}: ${e}`);
        }
        return v;
      })
    );

    const denoBase = denoBaseFromEnv(env);
    const { add, streams } = makeStreamDeduper();

    for (const v of altVideos) {
      let src = v.src || "";
      if (!src) continue;
      if (src.startsWith("/")) src = `${PANDRAMA_BASE}${src}`;

      const serverName = v.server_info?.display_name || v.name || "Pandrama";

      // Direct HLS stream
      if (
        /\.m3u8(?:$|[?#])/i.test(src) ||
        src.includes("pandrama.vip/hls") ||
        src.includes("pandrama.tv/hls")
      ) {
        const playlistInfo = await inspectHlsMetadata(src, `${PANDRAMA_BASE}/ver/${videoId}`);
        const playlistLabel = [playlistInfo.quality, playlistInfo.audioLanguage ? "Audio: " + playlistInfo.audioLanguage : ""].filter(Boolean);
        const playlistSuffix = playlistLabel.length ? " [" + playlistLabel.join(" · ") + "]" : "";
        const workerBase = (env?.WORKER_BASE_URL || "https://stremio-doramas.yana-stoya8.workers.dev").trim().replace(/\/+$/, "");
        const playlistUrl = new URL("/proxy/m3u8", workerBase);
        playlistUrl.searchParams.set("url", src);
        playlistUrl.searchParams.set("ref", `${PANDRAMA_BASE}/ver/${videoId}`);
        add({
          url: playlistUrl.toString(),
          name: "Pandrama HLS",
          title: `▶ ${serverName} — Pandrama${playlistSuffix}`,
          behaviorHints: {
            notWebReady: false,
            filename: "episode.m3u8",
            bingeGroup: "pandrama-hls",
          },
        });
        continue;
      }

      // Família Dood: MP4 vía pass_md5, relay mediaflow (/proxy/stream,
      // preferido) o /mp4 en Deno.
      if (DOOD_HOSTS_RE.test(src)) {
        const u = await extractDood(src, env);
        const doodOrigin = (() => {
          try {
            return new URL(src).origin;
          } catch {
            return "https://playmogo.com/";
          }
        })();
        const mf = mediaflowFromEnv(env);
        const relayUrl = u
          ? mf
            ? mediaflowStreamUrl(mf, u, {
                referer: doodOrigin,
                origin: doodOrigin,
                "user-agent": CHROME_UA,
              })
            : denoBase
              ? `${denoBase}/mp4?url=${encodeURIComponent(u)}&r=${encodeURIComponent(
                  doodOrigin
                )}`
              : ""
          : "";
        if (relayUrl) {
          add({
            url: relayUrl,
            name: "Pandrama MP4",
            title: `▶ dood (${serverName}) — Pandrama`,
            behaviorHints: {
              notWebReady: false,
              filename: "episode.mp4",
              bingeGroup: "pandrama-dood",
            },
          });
        } else {
          add({
            externalUrl: src,
            name: "Pandrama 🌐",
            title: `🌐 ${serverName} — Pandrama`,
          });
        }
        continue;
      }

      // StreamWish & mirrors (sincronizado con deno/fetch.ts)
      if (STREAMWISH_HOSTS_RE.test(src)) {
        const workerBase = (env?.WORKER_BASE_URL || "https://stremio-doramas.yana-stoya8.workers.dev").trim().replace(/\/+$/, "");
        if (denoBase) {
          add({
            url: `${denoBase}/streamwish?url=${encodeURIComponent(src)}`,
            name: `Pandrama HLS (Deno)`,
            title: `▶ ${serverName} — Pandrama [Deno]`,
            behaviorHints: {
              notWebReady: false,
              filename: "episode.m3u8",
              bingeGroup: "pandrama-streamwish",
            },
          });
        }
        // Independent fallback: a Deno-side fetch/DNS failure must not
        // suppress a second resolver with a separate egress path.
        if (workerBase) {
          add({
            url: `${workerBase}/proxy/streamwish?url=${encodeURIComponent(src)}&format=hls`,
            name: `Pandrama HLS (Worker)`,
            title: `▶ ${serverName} — Pandrama [Worker]`,
            behaviorHints: {
              notWebReady: false,
              filename: "episode.m3u8",
              bingeGroup: "pandrama-streamwish-worker",
            },
          });
        }
        continue;
      }

      if (src.includes("mp4upload.com")) {
        const u = await extractMp4upload(src);
        if (u) {
          const workerBase = (env?.WORKER_BASE_URL || "https://stremio-doramas.yana-stoya8.workers.dev").trim().replace(/\/+$/, "");
          const relay = new URL("/proxy/mp4", workerBase);
          relay.searchParams.set("url", u);
          relay.searchParams.set("ref", src);
          add({
            url: relay.toString(),
            name: "Pandrama MP4",
            title: `▶ mp4upload — Pandrama (${serverName})`,
            behaviorHints: {
              notWebReady: false,
              filename: "episode.mp4",
              bingeGroup: "pandrama-mp4upload",
            },
          });
          continue;
        }
      }

      // Progressive MP4 sources need the same range-aware relay as
      // MP4Upload; direct CDN links lose the Pandrama Referer in Stremio.
      if (/\.mp4(?:$|[?#])/i.test(src) || String(v.type || "").toLowerCase() === "mp4") {
        const workerBase = (env?.WORKER_BASE_URL || "https://stremio-doramas.yana-stoya8.workers.dev").trim().replace(/\/+$/, "");
        const relay = new URL("/proxy/mp4", workerBase);
        relay.searchParams.set("url", src);
        relay.searchParams.set("ref", `${PANDRAMA_BASE}/ver/${videoId}`);
        add({
          url: relay.toString(),
          name: "Pandrama MP4",
          title: `▶ ${serverName} — Pandrama`,
          behaviorHints: {
            notWebReady: false,
            filename: "episode.mp4",
            bingeGroup: "pandrama-mp4",
          },
        });
        continue;
      }

      // Extractor de mediaflow (mixdrop…): /extractor/video.<ext> con
      // redirect al stream proxeado.
      const mfTarget = mediaflowHostForEmbed(src);
      const mf = mediaflowFromEnv(env);
      if (mf && mfTarget) {
        add({
          url: mediaflowExtractorUrl(mf, mfTarget.host, src, mfTarget.ext),
          name: `Pandrama ${mfTarget.ext === "m3u8" ? "HLS" : "MP4"}`,
          title: `▶ ${mfTarget.label} (${serverName}) — Pandrama`,
          behaviorHints: {
            notWebReady: false,
            filename: `episode.${mfTarget.ext}`,
            bingeGroup: `pandrama-${mfTarget.binge}`,
          },
        });
        continue;
      }

      add({
        externalUrl: src,
        name: "Pandrama 🌐",
        title: `🌐 ${serverName} — Pandrama`,
      });
    }

    return { streams };
  }
}

export const pandramaSource = new PandramaSource();
