import { Env } from "./types";

export const CHALLENGE_HOSTS_RE =
  /(?:^|\.)(?:dsvplay\.com|do7go\.com|playmogo\.com|lulustream\.[a-z.]+|luluvdo\.[a-z.]+|luluvido\.[a-z.]+|luluvid\.[a-z.]+|lulu\.st|luplaylu\.com)$/i;

/** Hosts/mirrors de StreamWish admitidos por el relay Deno (/streamwish).
 * Incluye la familia "filelions" (lulu) — embeds que hace hop entre dominios
 * (lulustream→luluvdo→luluvid) y sirve master.m3u8 en CDN cdn-tnmr.* (verificado en
 * sondas reales: unresolved con extractStreamwish tal cual).
 * Mantener sincronizada con la allowlist de /streamwish en deno/fetch.ts. */
export const STREAMWISH_HOSTS_RE =
  /streamwish|embedwish|wishfast|sfastwish|swishsrv|streamaly|streamis|flaswish|lulustream|luluvdo|luluvido|luluvid|lulu\.st|luplaylu/i;

/** LuluStream's legacy aliases now redirect to its current luplaylu.com host.
 * Normalize by parsed hostname (not string-prefix matching) so every route,
 * including already-percent-decoded Stremio query values, uses the same host. */
export function normalizeLuluEmbedUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^www\\./, "");
    if (new Set([
      "luluvdo.com",
      "luluvido.com",
      "luluvid.com",
      "lulustream.com",
      "lulu.st",
    ]).has(host)) {
      parsed.hostname = "luplaylu.com";
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

/**.Hosts de la família Dood (do7go/playmogo/dood*): NO son StreamWish — sirven
 * un MP4 progresivo vía pass_md5 y el gate del MP4 es Referer (no IP-bound).
 * Se resuelven con extractDood (src/extractors.ts) y se relayan por /mp4 en el
 * proxy Deno. Mantener sincronizada con la allowlist de /mp4 en deno/fetch.ts. */
export const DOOD_HOSTS_RE = /dood|do7go|playmogo|ds2play|dsvplay/i;

/** Familia "byse": la puerta del player hace challenge/attest (ECDSA P-256) +
 * PoW y devuelve el m3u8 cifrado, que el relay Deno resuelve íntegro (/byse,
 * ver deno/byse.ts) porque el token es ASN-bound.
 *
 * Detección limitada al host Byse confirmado (bysevepoin.com), porque otros
 * reproductores también usan URLs /e/<code> y no deben enviarse al relay Byse.
 * Otras familias usan /e/ también (streamwish, dood, streamtape) — por eso la
 * rama byse se evalúa AL FINAL de addEmbedStreams (extractors.ts), cuando ya
 * ninguna otra familia matcheó, y el relay Deno confirma el host sondeando
 * /api/videos/<code>/embed/details (502 "no compatible" si no es la familia).
 * Mantener sincronizada con la allowlist de /byse en deno/byse.ts. */
export const BYSE_SHAPE_RE =
  /^https?:\/\/(?:www\.)?(?:byse[a-z0-9-]*|[a-z0-9-]*byse[a-z0-9-]*)\.[a-z]{2,}\/e\/[a-z0-9-]{6,20}(?:$|\/|\?|#)/i;

/** Hosts de reto anti-bot (ver CHALLENGE_HOSTS_RE en README para la tabla con
 *  evidencia): fetchHtml los salta directos con techo corto, sin proxies. */

/** Host plano de un embed para el título del stream:
 * "streamwish" ← https://streamwish.to/e/abc. */
export function hostFromEmbed(embed: string, fallback = "host"): string {
  return embed.match(/https?:\/\/(?:www\.)?([a-z0-9-]+)\./i)?.[1] || fallback;
}

/** Base del relay Deno derivada de FETCH_PROXY_URL:
 * https://<algo>.deno.dev/fetch → https://<algo>.deno.dev. Antes copiado ×7. */
export function denoBaseFromEnv(env?: Env): string {
  return (env?.FETCH_PROXY_URL || "")
    .trim()
    .replace(/\/fetch\/?$/, "")
    .replace(/\/$/, "");
}

/** Fábrica del deduper de streams compartido: ignora las repeticiones por
 * url/externalUrl. Uso: `const { add, streams } = makeStreamDeduper();`.
 * Antes copiado ×6 como `const add = (s: any) => …` (pandrama lo usaba vía
 * `seen`) + el filtrado final de getStreams en index.ts. */
