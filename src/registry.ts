import type { SourceDef } from "./sources/types";
import { kisskhSource } from "./sources/kiss/kisskh";
import { doramaExpressSource } from "./sources/doramaexpress";

/** Only the two pages needed to discover the three retained stream servers:
 * KissKH's own API, plus DoramaExpress for OK.ru and Pixeldrain embeds. */
type RegistryEntry = {
  source: SourceDef;
  page: number;
  directoryOrder: number;
  enabled: boolean;
};

const REGISTRY: RegistryEntry[] = [
  { source: kisskhSource, page: 24, directoryOrder: 0, enabled: true },
  { source: doramaExpressSource, page: 24, directoryOrder: 1, enabled: true },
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
