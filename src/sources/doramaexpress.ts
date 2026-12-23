import { Env } from "../lib/types";
import { cleanTitle, decodeEntities } from "../lib/html";
import { dooplayEpisodeList } from "./dooplay/parser";
import { SourceBase, SourceCard, SourceEpisode } from "./base";

const DORAMAEXPRESS_BASE = "https://doramaexpress.com";

/** DoramaExpress (WordPress/Dooplay-style pages; diagnostics at /debug-doramaexpress): series at /serie/<slug>,
 * episodes at /episodio/<slug>-SxE. The episode page exposes multiple
 * provider tabs; keep every external host and let the shared extractors
 * resolve known direct-media providers. */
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
    const found = new Set<string>();
    const add = (raw: string) => {
      const value = decodeEntities((raw || "").trim()).replace(/\\\//g, "/");
      if (!value) return;
      let url = value;
      if (url.startsWith("//")) url = `https:${url}`;
      if (!/^https?:\/\//i.test(url)) return;
      try {
        const parsed = new URL(url);
        if (parsed.hostname === "doramaexpress.com" || parsed.hostname.endsWith(".doramaexpress.com")) return;
        if (!/(earnvid|morencius|filemoon|bysevepoin|playmogo|ok[.]ru|odnoklassniki|abyss|dood|lulu|uqload|streamwish|mixdrop|savefiles|streamhls)/i.test(parsed.hostname)) return;
        if (/\.(?:png|jpe?g|webp|gif|css|js)(?:$|\?)/i.test(parsed.pathname)) return;
        found.add(parsed.toString());
      } catch {
        // Ignore malformed player URLs.
      }
    };

    // Standard iframes plus lazy iframe attributes used by player tabs.
    for (const m of html.matchAll(/<(?:iframe|a|div|li|button)\b[^>]*(?:src|data-src|data-url|data-link|href)=["']([^"']+)["'][^>]*>/gi)) {
      const tag = m[0];
      const value = m[1];
      if (/iframe|player|server|host|tab|option|ypp-src|pick-src/i.test(tag)) add(value);
    }
    // Some themes put the embed URL in a data-player attribute.
    for (const m of html.matchAll(/data-player=["']([^"']+)["']/gi)) add(m[1]);
    // Player providers are sometimes serialized inside inline scripts as
    // escaped URLs (https:\\/\\/host/...). Scan those too, but keep only
    // the known video-host families to avoid collecting analytics links.
    const normalizedHtml = html.replace(/\\\//g, "/");
    for (const m of normalizedHtml.matchAll(/https?:\/\/[^"'\s<>]+/gi)) add(m[0]);
    return [...found];
  }


  /** Debug hook for validating player tabs without running all extractors. */
  async inspectEpisode(slug: string, env: Env): Promise<{ htmlLength: number; embeds: string[] }> {
    const html = await this.fetchEpisodePage(slug, env);
    return { htmlLength: html.length, embeds: await this.extractEmbeds(html, slug, env) };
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
