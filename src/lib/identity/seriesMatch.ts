import { Env } from "../types";
import { cacheGet, cacheSet } from "../cache";
import { mapLimit } from "../streams";
import { SOURCES } from "../../registry";
import type { SourceDef } from "../../sources/types";
import type { SeasonEpisode, SeriesIdentity } from "./seriesIdentity";
import { scoreTitle, searchVariants } from "../titleMatch";

// ─── Resolvedor entre fuentes ───────────────────────────────────────────────
// Con la identidad canónica de la serie ({ tt/tmdb, nombres ES/original }),
// cada sitio busca la serie con SU buscador, se elige el mejor candidato por
// scoring de tokens (+año cuando lo hay) y se pide su meta para localizar el
// episodio pedido. Sustituye al título deducido del slug, que solo funcionaba
// cuando el slug de origen estaba en el mismo idioma que el sitio destino.
//
// Caché por fuente + identidad (no por título): `seriesmap:v4:{prefix}:{key}`
// guarda el mapa completo {SxE → id de episodio} de la serie, así los
// episodios siguientes de la misma serie son 1 lectura de KV.

const MAP_TTL = 24 * 3600;
const NEG_TTL = 7 * 24 * 3600; // la serie no está en el sitio: no reintentar
const SCORE_MIN = 0.5;
const PER_SOURCE_BUDGET_MS = 6000;
const CONCURRENCY = 8;
/** Tope de la fase de resolución completa (antes del fan-out de streams). El
 *  Worker tiene 30 s de muro y el fan-out ya consume la suya: lo que no
 *  resuelva a tiempo cae al slug canónico. */
const RESOLVE_TOTAL_BUDGET_MS = 8000;

export type SourceEpisodeResolution = {
  id: string | null;
  reason: "ok" | "no-series" | "no-episode" | "error" | "timeout";
};

/** Mejor candidato de serie de una fuente para la identidad dada. */
async function findSeriesId(
  def: SourceDef,
  identity: SeriesIdentity,
  env: Env
): Promise<string | null> {
  let best: string | null = null;
  let bestScore = 0;
  let answered = 0;
  for (const name of identity.names) {
    for (const variant of searchVariants(name)) {
      let res: any;
      try {
        res = await def.getCatalog({ search: variant }, env);
        answered++;
      } catch (e) {
        console.log(`[series] ${def.prefix}: búsqueda "${variant}" falló — ${e}`);
        continue;
      }
      for (const m of res?.metas || []) {
        if (!m?.id || !m?.name) continue;
        const sc = Math.max(
          ...identity.names.map((n) => scoreTitle(n, String(m.name)))
        );
        if (sc > bestScore) {
          bestScore = sc;
          best = m.id;
        }
      }
      if (bestScore >= 0.99) break;
    }
    if (bestScore >= 0.99) break;
  }
  // Ninguna búsqueda respondió (red/timeout): no es "no está en el sitio",
  // así que NO debe escribirse la caché negativa de 7 días.
  if (!answered) throw new Error("búsquedas sin respuesta");
  if (best && bestScore < SCORE_MIN) {
    console.log(
      `[series] ${def.prefix}: mejor candidato bajo (${bestScore.toFixed(2)}) para "${identity.names[0]}"`
    );
    return null;
  }
  return best;
}

/** Resuelve el id de episodio de UNA fuente para la identidad pedida. */
export async function resolveSourceEpisode(
  def: SourceDef,
  identity: SeriesIdentity,
  sxe: SeasonEpisode,
  env: Env
): Promise<SourceEpisodeResolution> {
  const kv = env?.STREAM_CACHE;
  const mapKey = `seriesmap:v4:${def.prefix}:${identity.key}`;
  const negKey = `seriesmap:v4nx:${def.prefix}:${identity.key}`;
  const sxEKey = `${sxe.s}x${sxe.e}`;

  if (kv) {
    const map = (await cacheGet(mapKey, kv)) as Record<string, string> | null;
    if (map) {
      return { id: map[sxEKey] || null, reason: map[sxEKey] ? "ok" : "no-episode" };
    }
    if (await cacheGet(negKey, kv)) return { id: null, reason: "no-series" };
  }

  try {
    const seriesId = await findSeriesId(def, identity, env);
    if (!seriesId) {
      if (kv) await cacheSet(negKey, true, NEG_TTL, kv);
      return { id: null, reason: "no-series" };
    }
    // This lookup only needs episode numbers; skip the extra TMDB title search
    // inside source getMeta to keep the per-provider resolution budget focused.
    const meta = await def.getMeta(seriesId, "", env);
    const videos: any[] = meta?.meta?.videos || [];
    const map: Record<string, string> = {};
    for (const v of videos) {
      if (!v?.id || !(v.season > 0) || !(v.episode > 0)) continue;
      map[`${v.season}x${v.episode}`] = v.id;
    }
    if (Object.keys(map).length) {
      if (kv) await cacheSet(mapKey, map, MAP_TTL, kv);
      return { id: map[sxEKey] || null, reason: map[sxEKey] ? "ok" : "no-episode" };
    }
    return { id: null, reason: "no-episode" };
  } catch (e) {
    console.log(`[series] ${def.prefix}: resolución falló — ${e}`);
    return { id: null, reason: "error" };
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** Resoluciones por prefijo SIN filtrar: incluye las fuentes que no tienen la
 *  serie o el episodio, con su motivo. Es lo que necesita el diagnóstico de
 *  cobertura (`src/lib/identity/coverage.ts`) para poder decir POR QUÉ falta cada una;
 *  `resolveEpisodeIds` se queda solo con los aciertos. */
export async function resolveEpisodeResolutions(
  identity: SeriesIdentity,
  sxe: SeasonEpisode,
  env: Env,
  skip: Set<string> = new Set(),
  budgetMs: number = RESOLVE_TOTAL_BUDGET_MS
): Promise<Map<string, SourceEpisodeResolution>> {
  const out = new Map<string, SourceEpisodeResolution>();
  const targets = SOURCES.filter((s) => !skip.has(s.prefix)).sort((a, b) =>
    a.prefix === "dexpress" ? -1 : b.prefix === "dexpress" ? 1 : 0
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = mapLimit(targets, CONCURRENCY, async (def) => {
    const res = await withTimeout(
      resolveSourceEpisode(def, identity, sxe, env),
      PER_SOURCE_BUDGET_MS
    );
    // null = se agotó el presupuesto de la fuente (withTimeout no cancela).
    out.set(def.prefix, res || { id: null, reason: "timeout" });
  });
  await Promise.race([
    work,
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        console.log(
          `[series] resolución cortada a ${budgetMs} ms (${out.size}/${targets.length} fuentes)`
        );
        resolve();
      }, budgetMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
  return out;
}

/** Ids de episodio por prefijo de fuente para la identidad pedida. `skip` son
 *  los prefijos que no necesitan resolución (la fuente de origen ya tiene el
 *  id correcto). */
export async function resolveEpisodeIds(
  identity: SeriesIdentity,
  sxe: SeasonEpisode,
  env: Env,
  skip: Set<string> = new Set(),
  budgetMs: number = RESOLVE_TOTAL_BUDGET_MS
): Promise<Map<string, string>> {
  const resolutions = await resolveEpisodeResolutions(
    identity,
    sxe,
    env,
    skip,
    budgetMs
  );
  const out = new Map<string, string>();
  for (const [prefix, r] of resolutions) if (r.id) out.set(prefix, r.id);
  return out;
}