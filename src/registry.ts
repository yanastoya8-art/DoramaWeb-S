// Registro único de fuentes: cada entrada de REGISTRY es un singleton de
// SourceBase, que ya expone la interfaz completa (prefix, catalogId,
// getCatalog/getMeta/getStreams + los hooks del fan-out toEpSlug/buildId e
// isEpisodeId). getCatalog, getMeta, getStreams y el chequeo /debug-all de
// src/debug/index.ts recorren SOURCES; el catálogo consolidado "Todos los
// Doramas" recorre DIRECTORY_SOURCES. Añadir una fuente es crear la clase,
// instanciar el singleton en su archivo y añadir una entrada aquí.
//
// El orden de REGISTRY/SOURCES es el del fan-out de /stream (también fija el
// orden de streams y de las filas "no devuelve nada"): no reordenarlo sin
// querer. El catálogo consolidado usa su propio orden (directoryOrder) y el
// tamaño de página upstream que cada getCatalog espera en skip.
import type { SourceDef } from "./sources/types";
import { dlatSource, dplaySource } from "./sources/dooplay/doramas";
import { kplaySource } from "./sources/kdramasplay";
import { yandiSource } from "./sources/yandispoiler";
import { doramasflixSource } from "./sources/doramasflix";
import { tudoramaSource } from "./sources/dooplay/tudorama";
import { pandramaSource } from "./sources/pandrama";
import { doramaYtSource } from "./sources/doramasyt";
import { doramaSubSource } from "./sources/doramasub";
import { kisskhSource } from "./sources/kiss/kisskh";
import { oneTouchSource } from "./sources/onetouchtv";
import { kissAsiaSource } from "./sources/kiss/kissasia";
import { kisskhOrgSource } from "./sources/kiss/kisskhorg";
import { kisskhClubSource } from "./sources/kiss/kisskhclub";
import { goplaySource } from "./sources/goplay";
import { doramaExpressSource } from "./sources/doramaexpress";

/** Entrada del registro: el singleton más los metadatos que necesita el
 *  catálogo consolidado (src/services/alldoramas.ts). */
type RegistryEntry = {
  source: SourceDef;
  /** Tamaño de página upstream con el que getCatalog traduce skip → página. */
  page: number;
  /** Posición en la fusión round-robin de "Todos los Doramas" (menor
   *  primero). Independiente del orden de REGISTRY para no alterar el
   *  fan-out de /stream. */
  directoryOrder: number;
  /** false = desactivada: queda en la tabla (una línea para reactivarla) pero
   *  no entra ni en SOURCES ni en DIRECTORY_SOURCES. */
  enabled: boolean;
};

/** kplay/yandi comparten formato de id: `x:ep:slug`, `x:movie:slug` o suelto;
 *  los ids de película se representan como episodio 1x1. Ver
 *  YandiSource.toEpSlug (kplay lo hereda). */

const REGISTRY: RegistryEntry[] = [
  // Desactivadas de momento (2026-12-14): kplay (DNS kdramasplay.com con
  // delegación rota), kissasia (Cloudflare Turnstile sin Browser Rendering) y
  // gplay (muro Turnstile sin jar). Se conservan en enabled: false; para
  // reactivarlas basta poner enabled: true aquí.
  { source: dlatSource, page: 45, directoryOrder: 1, enabled: true },
  { source: dplaySource, page: 45, directoryOrder: 2, enabled: true },
  { source: kplaySource, page: 24, directoryOrder: 6, enabled: false },
  { source: yandiSource, page: 24, directoryOrder: 7, enabled: true },
  { source: doramasflixSource, page: 20, directoryOrder: 0, enabled: true },
  { source: tudoramaSource, page: 24, directoryOrder: 5, enabled: true },
  { source: pandramaSource, page: 48, directoryOrder: 14, enabled: true },
  { source: doramaYtSource, page: 24, directoryOrder: 3, enabled: true },
  { source: doramaSubSource, page: 24, directoryOrder: 4, enabled: true },
  { source: kisskhSource, page: 24, directoryOrder: 8, enabled: true },
  { source: oneTouchSource, page: 30, directoryOrder: 9, enabled: true },
  { source: kissAsiaSource, page: 24, directoryOrder: 10, enabled: false },
  { source: kisskhOrgSource, page: 24, directoryOrder: 11, enabled: true },
  { source: kisskhClubSource, page: 24, directoryOrder: 12, enabled: true },
  { source: doramaExpressSource, page: 24, directoryOrder: 15, enabled: true },
  // GoPlay al final: su jar de cookies es manual (secret GOPLAY_COOKIES) — si
  // no está donado, su getCatalog devuelve vacío en segundos.
  { source: goplaySource, page: 24, directoryOrder: 13, enabled: false },
];

export type { SourceDef } from "./sources/types";

/** Fuentes activas en el orden del fan-out de /stream. */
export const SOURCES: SourceDef[] = REGISTRY.filter((e) => e.enabled).map(
  (e) => e.source
);

/** Metadatos de una fuente activa para el catálogo consolidado. */
export type DirectorySource = {
  /** Prefijo de la fuente (clave en src/genres.ts y en los logs). */
  name: string;
  /** Etiqueta del filtro directo "Solo <label>" del dropdown. */
  label: string;
  page: number;
  source: SourceDef;
};

/** Fuentes activas en el orden de fusión round-robin de "Todos los Doramas":
 *  el primer hit de un título gana. dflix primero (GraphQL, estructura
 *  estable); pandrama al final (su orden "views_day" cambia a diario, aporta
 *  variedad al final de la lista). */
export const DIRECTORY_SOURCES: DirectorySource[] = REGISTRY.filter(
  (e) => e.enabled
)
  .sort((a, b) => a.directoryOrder - b.directoryOrder)
  .map((e) => ({
    name: e.source.prefix,
    label: e.source.label,
    page: e.page,
    source: e.source,
  }));

export function sourceByPrefix(prefix: string): SourceDef | undefined {
  return SOURCES.find((s) => s.prefix === prefix);
}
