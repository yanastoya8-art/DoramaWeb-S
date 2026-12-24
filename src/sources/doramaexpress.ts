import { Env } from "../lib/types";
import { cleanTitle, decodeEntities } from "../lib/html";
import { dooplayEpisodeList } from "./dooplay/parser";
import { SourceBase, SourceCard, SourceEpisode } from "./base";

const DORAMAEXPRESS_BASE = "https://doramaexpress.com";

/** DoramaExpress (WordPress/Dooplay-style pages; diagnostics at /debug-doramaexpress): series at /serie/<slug>,
 * episodes at /episodio/<slug>-SxE. The episode page exposes multiple
 * provider tabs; keep every external host and let the shared extractors
 * resolve known direct-media providers. */
/** Extract every supported server tab from a DoramaExpress episode page.
 * Some player options are lazy-loaded in data attributes; others only appear
 * as escaped URLs in inline player configuration. Keep all known server
 * families rather than stopping at the first selected tab. */
export function extractDoramaExpressEmbeds(html: string): string[] {
  const found = new Set<string>();
  const supportedHost = /(earnvid|morencius|filemoon|byse|playmogo|dood|do7go|ds2play|dsvplay|ok[.]ru|odnoklassniki|abyss|uqload|lulu|streamwish|mixdrop|savefiles|streamhls)/i;
  const add = (raw: string, depth = 0) => {
    if (!raw || depth > 3) return;
    let value = decodeEntities(raw.trim()).replace(/\\\//g, "/").replace(/&amp;/gi, "&");
    try { value = decodeURIComponent(value); } catch { /* not URI-encoded */ }
    if (value.startsWith("//")) value = "https:" + value;
    // Player tabs sometimes wrap the real provider URL in a same-site URL.
    try {
      const parsed = new URL(value);
      if (/^(?:doramaexpress\\.com|www\\.doramaexpress\\.com)$/i.test(parsed.hostname)) {
        for (const nested of parsed.searchParams.values()) add(nested, depth + 1);
        return;
      }
      if (!/^https?:$/.test(parsed.protocol) || !supportedHost.test(parsed.hostname)) return;
      if (/\\.(?:png|jpe?g|webp|gif|css|js)(?:$|\\?)/i.test(parsed.pathname)) return;
      found.add(parsed.toString());
    } catch {
      // Attribute values can contain a serialized/escaped absolute URL.
      const matches = value.replace(/\\\\u0026/gi, "&").replace(/\\\\u003d/gi, "=").replace(/\\\\u002f/gi, "/").match(/https?:\\/\\/[^\\s"'<>]+|\\/\\/[^\\s"'<>]+/gi) || [];
      for (const match of matches) add(match, depth + 1);
    }
  };
  // Read every URL-bearing attribute independently; provider buttons often
  // place data-name/class before data-url, and lazy tabs use different attrs.
  for (const tagMatch of html.matchAll(/<(?:iframe|a|div|li|button|source)\\b[^>]*>/gi)) {
    const tag = tagMatch[0];
    const label = [
      tag.match(/\\bdata-(?:name|server|provider|label)=['"]([^'"]+)['"]/i)?.[1],
      tag.match(/\\btitle=['"]([^'"]+)['"]/i)?.[1],
      tag.match(/\\bclass=['"]([^'"]+)['"]/i)?.[1],
    ].filter(Boolean).join(" ");
    const isTab = /iframe|player|server|host|tab|option|ypp-src|pick-src|dood|abyss/i.test(tag + " " + label);
    if (!isTab) continue;
    for (const attr of tag.matchAll(/\\b(?:src|data-src|data-url|data-link|data-embed|data-iframe|data-player|href)=['"]([^'"]+)['"]/gi)) add(attr[1]);
  }
  // Also inspect script/config JSON, including escaped and percent-encoded URLs.
  const normalizedHtml = html.replace(/\\\\\\//g, "/").replace(/\\\\u002f/gi, "/").replace(/&amp;/gi, "&");
  for (const m of normalizedHtml.matchAll(/(?:https?:)?\\/\\/[^"'\\s<>\\\\]+/gi)) add(m[0]);
  for (const m of normalizedHtml.matchAll(/https?%3a%2f%2f[^"'\\s<>]+/gi)) add(m[0]);
  return [...found];
}

class DoramaExpressSource extends SourceBase {
  readonly prefix = "dexpress";
  readonly label = "DoramaExpress";
  readonly catalogId = "doramaexpress";
  readonly siteUrl = DORAMAEXPRESS_BASE;

  protected buildPageUrl(slug: string): string {
    return `${DORAMAEXPRESS_BASE}/episodio/${slug}/`;
  }

  protected buildSeriesPageUrl(slug: string): string {
    return `${DORAMAEXPRESS_BASE}/serie/${slug}/`;
  }

  protected buildSearchUrl(q: string): string {
    return `${DORAMAEXPRESS_BASE}/?s=${encodeURIComponent(q)}`;
  }

  protected buildListUrl(page: number): string {
    // The site uses the singular /serie/ route (not /series/).
    return page > 1
      ? `${DORAMAEXPRESS_BASE}/serie/page/${page}/`
      : `${DORAMAEXPRESS_BASE}/serie/`;
  }

  protected parseCards(html: string): SourceCard[] {
    const out: SourceCard[] = [];
    const seen = new Set<string>();
    for (const m of html.matchAll(/<a\b[^>]*href=["'](?:https?:\/\/doramaexpress\.com)?\/serie\/([a-z0-9-]+)\/?["'][^>]*>([\s\S]{0,1600}?)<\/a>/gi)) {
      const slug = m[1];
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      const block = m[0];
      const name = cleanTitle(
        block.match(/title=["']([^"']+)["']/i)?.[1] ||
        block.match(/alt=["']([^"']+)["']/i)?.[1] ||
        block.replace(/<[^>]+>/g, " ")
      ) || slug.replace(/-/g, " ");
      const rawPoster = block.match(/(?:data-src|data-original|src)=["']([^"']+)["']/i)?.[1] || "";
      const poster = rawPoster.startsWith("//")
        ? `https:${rawPoster}`
        : rawPoster.startsWith("/")
        ? `${DORAMAEXPRESS_BASE}${rawPoster}`
        : rawPoster;
      out.push({ slug, name, poster, type: "series" });
    }
    return out.slice(0, 100);
  }

  protected async listEpisodes(
    data: string | unknown,
    _slug: string,
    _tmdb: unknown,
    _env?: Env
  ): Promise<SourceEpisode[]> {
    if (typeof data !== "string") return [];
    return dooplayEpisodeList(data, "episodio").map((ep) => ({
      slug: ep.slug,
      s: ep.s,
      e: ep.e,
    }));
  }

  protected async extractEmbeds(
    html: string,
    _slug: string,
    _env?: Env
  ): Promise<string[]> {
    return extractDoramaExpressEmbeds(html);
  }


  protected override filterCards(
    cards: SourceCard[],
    _q: string,
    _isSearch: boolean
  ): SourceCard[] {
    return cards.filter((card) => card.type !== "movie");
  }
}

export const doramaExpressSource = new DoramaExpressSource();
