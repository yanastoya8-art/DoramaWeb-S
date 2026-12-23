import { Env, SourceStreamStatus } from "../lib/types";
import { makeStreamDeduper } from "../lib/streams";
import { SOURCES, sourceByPrefix } from "../registry";
import type { SourceDef } from "../sources/types";
import {
  parseSeasonEpisode,
  resolveIdentity,
} from "../lib/identity/seriesIdentity";
import { resolveEpisodeIds } from "../lib/identity/seriesMatch";
import { normTitle } from "../lib/titleMatch";

// Fan-out de streams: identidad canónica → resolución por fuente → dedupe.
/** Tope del fan-out completo. El Worker tiene 30 s de muro y la fase de
 *  identidad ya gasta hasta 8-10 s: una fuente colgada no puede comerse la
 *  respuesta (antes `allSettled` esperaba para siempre). */
const FANOUT_BUDGET_MS = 18000;

/** Resuelve con `null` si la promesa no termina a tiempo (el cliente la ve
 *  como "⚠️ Error o timeout" en las filas del final). */
function withBudget<T>(p: Promise<T>, ms: number): Promise<T | null> {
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

export async function getStreams(rawId: string, env: Env) {
  // Identidad canónica de la serie (tt/tmdb + nombres ES y original). Es el
  // pivote del fan-out: cada fuente busca la serie con SU buscador usando
  // esos nombres, en vez de reutilizar el slug de origen (que solo coincide
  // cuando los títulos están en el mismo idioma).
  const identity = await resolveIdentity(rawId, env);
  const sxe = parseSeasonEpisode(rawId);

  // Slug canónico compartido: fallback para las fuentes que no resuelvan
  // (la tabla registry soporta toEpSlug async, p.ej. pandrama vía KV).
  const def = sourceByPrefix(rawId.split(":")[0]);
  let epSlug = "";
  if (def) {
    epSlug = (await def.toEpSlug(rawId, env)) || "";
  } else if (identity) {
    // Id sin fuente (tt/tmdb): mismo fallback de slug que los ids de fuente,
    // usando el primer nombre que produzca un slug ASCII válido.
    for (const name of identity.names) {
      const slug = normTitle(name).replace(/\s+/g, "-");
      if (slug) {
        epSlug = `${slug}-${sxe.s}x${sxe.e}`;
        break;
      }
    }
  }

  // Resolución por fuente ANTES del fan-out; la de origen se salta porque su
  // id ya es el correcto. Presupuesto y concurrencia dentro de seriesMatch.
  const originPrefix = rawId.split(":")[0];
  const resolved = identity
    ? await resolveEpisodeIds(
        identity,
        sxe,
        env,
        new Set([originPrefix]),
        // Con slug canónico de respaldo hay segunda oportunidad en el fan-out;
        // sin él se da algo más de presupuesto a la resolución.
        epSlug ? 8000 : 10000
      )
    : new Map<string, string>();

  // Cada tarea conserva su fuente: sin esa atribución no se puede decir qué
  // sitio devolvió cero (el fan-out sigue siendo a TODAS las fuentes).
  const tasks: { src: SourceDef; p: ReturnType<SourceDef["getStreams"]> }[] = [];

  for (const s of SOURCES) {
    let id = "";
    if (rawId.startsWith(`${s.prefix}:`)) id = rawId;
    else if (resolved.get(s.prefix)) id = resolved.get(s.prefix)!;
    else if (epSlug) id = s.buildId(epSlug);
    if (!id) continue;
    tasks.push({ src: s, p: s.getStreams(id, env) });
  }

  const results = await Promise.allSettled(
    tasks.map((t) => withBudget(t.p, FANOUT_BUDGET_MS))
  );
  const { add, streams } = makeStreamDeduper();
  const sources: SourceStreamStatus[] = [];

  results.forEach((res, i) => {
    const { src } = tasks[i];
    const list =
      res.status === "fulfilled" && Array.isArray(res.value?.streams)
        ? res.value.streams
        : [];
    for (const st of list) add(st);
    sources.push({
      prefix: src.prefix,
      label: src.label,
      siteUrl: src.siteUrl,
      count: list.length,
      ok: res.status === "fulfilled" && res.value != null,
    });
  });

  return { streams, sources };
}
