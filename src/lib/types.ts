export interface Env {
  STREAM_CACHE: KVNamespace;
  TMDB_KEY: string;
  // Non-Cloudflare HTML fetch proxy (deno/fetch.ts on Deno Deploy).
  // Relays dorama site HTML from Deno's edge when needed.
  FETCH_PROXY_URL: string;
  // Public origin of this Worker, used for same-origin media proxy URLs.
  WORKER_BASE_URL?: string;
  // Relay mediaflow-proxy-light self-hosted (Docker). Opcional: sin
  // MEDIAFLOW_URL todo sigue usando denoBase/externalUrl como antes.
  MEDIAFLOW_URL?: string;
  MEDIAFLOW_API_PASSWORD?: string;
  // Optional Cloudflare Browser Rendering (REST API).
  CF_ACCOUNT_ID: string;
  CF_API_TOKEN: string;
  // GoPlay.su cookie jar ("d=…; locl=…" emitted by its anti-bot token flow).
  GOPLAY_COOKIES?: string;
  // Binding de Browser Run (Chrome real en Cloudflare). La fuente GoPlay lo
  // usa para mintear el jar (Turnstile solo pasa en un Chrome real) y para
  // capturar el stream del player. Opcional: si falta, todo falla suave.
  BROWSER?: Fetcher;
}

export interface MetaPreview {
  id: string;
  type: string;
  name: string;
  poster: string;
  posterShape: string;
}

export interface MetaVideo {
  id: string;
  season?: number;
  episode?: number;
  title?: string;
  number?: number;
  released?: string;
  overview?: string;
  thumbnail?: string;
  [key: string]: unknown;
}

export interface MetaDetail {
  id: string;
  type: string;
  name: string;
  poster?: string;
  posterShape?: string;
  background?: string;
  description?: string;
  releaseInfo?: string;
  genres?: string[];
  videos?: MetaVideo[];
  [key: string]: unknown;
}

export type CatalogResult = {
  metas: MetaPreview[];
  [key: string]: unknown;
};

export type MetaResult = {
  meta: MetaDetail | null;
  [key: string]: unknown;
};

/** Objeto stream que consume Stremio (url/externalUrl/title o description). */
export type StreamObject = {
  name?: string;
  title?: string;
  description?: string;
  url?: string;
  externalUrl?: string;
  behaviorHints?: Record<string, unknown>;
  [key: string]: unknown;
};

export type StreamList = { streams: StreamObject[] };

/** Estado de una fuente en el fan-out de streams: cuántos streams devolvió
 *  (antes del dedupe — una fuente cuyos streams eran todos duplicados SÍ dio
 *  resultados) y si la promesa resolvió. */
export type SourceStreamStatus = {
  prefix: string;
  label: string;
  siteUrl: string;
  count: number;
  ok: boolean;
};
