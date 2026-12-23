import { allDoramasGenreOptions } from "./services/alldoramas";

const ADDON_ID = "com.doramasweb.stremio";

// Extras de catálogo: búsqueda y paginación estándar; el dropdown del
// catálogo único mezcla los géneros maestros (src/genres.ts, criterio
// Opción B: términos del registry propio de cada sitio) con un "Solo
// <fuente>" por sitio, que filtra directamente a esa fuente sin fan-out
// (detalle en src/services/alldoramas.ts).
type CatalogExtra = {
  name: string;
  isRequired: boolean;
  options?: string[];
  optionsLimit?: number;
};

const SEARCH_SKIP: CatalogExtra[] = [
  { name: "search", isRequired: false },
  { name: "skip", isRequired: false },
];
const withGenre = (opts: string[]): CatalogExtra[] => [
  ...SEARCH_SKIP,
  { name: "genre", isRequired: false, options: opts, optionsLimit: 1 },
];

export const MANIFEST = {
  id: ADDON_ID,
  version: "1.19.10",
  name: "DoramasWeb",
  description: "Fuentes de Doramas en español y subtituladas",
  // Fallback por si el manifest se consume fuera del handler; en runtime
  // index.ts reescribe logo al origin del request.
  logo: "logo.png",
  resources: ["catalog", "meta", "stream"],
  types: ["series", "movie"],
  // Dos filas en el board: "Todos los Doramas" (consolida las fuentes activas
  // del registro con fan-out + dedupe en src/services/alldoramas.ts, dropdown con
  // géneros maestros y un "Solo <fuente>") y "Doramas (TMDB)", catálogo
  // propio con identidad canónica. Los catálogos por sitio que había aquí
  // desaparecieron del board; sus endpoints /catalog siguen resolviendo en
  // src/services/catalog.ts para clientes con el manifest cacheado.
  catalogs: [
    {
      type: "series",
      id: "alldoramas-directory",
      name: "Todos los Doramas",
      extra: withGenre(allDoramasGenreOptions()),
    },
    // Catálogo propio desde TMDB (no depende de ningún sitio): en emisión +
    // populares, ids "tmdb:{id}". Cada episodio se resuelve en las fuentes
    // activas con el nombre ES/original de la ficha TMDB (src/lib/identity/seriesMatch.ts).
    {
      type: "series",
      id: "tmdb-doramas",
      name: "Doramas (TMDB)",
      extra: SEARCH_SKIP,
    },
  ],
  idPrefixes: [
    "tt", // ids IMDb de series (meta/stream ligeros + streams por s/e)
    "tmdb:", // catálogo propio "Doramas (TMDB)"
    "dlat:", "dplay:", "kplay:", "dflix:", "tudorama:", "pandrama:",
    "dyt:", "dsub:", "yandi:", "kisskh:", "onetouch:", "kissasia:", "korg:", "kclub:",
    "gplay:", "dexpress:",
  ],
};
