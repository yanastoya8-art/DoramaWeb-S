import { Env } from "../lib/types";
import { json } from "../lib/http";
import { fetchHtml } from "../lib/fetchHtml";
import { doramaExpressSource } from "../sources/doramaexpress";

export async function debugDoramaExpress(url: URL, env: Env): Promise<Response> {
  const slug = url.searchParams.get("slug") || "mi-adorable-demonio-1x1";
  const page = `https://doramaexpress.com/episodio/${slug}/`;
  try {
    const html = await fetchHtml(page, env);
    const inspect = await doramaExpressSource.inspectEpisode(slug, env);
    const sourceStreams = await doramaExpressSource.getStreams("dexpress:" + slug, env);
    const sourceResult = await doramaExpressSource.getStreams("dexpress:" + slug, env);
    const snippets = [...html.matchAll(/.{0,180}(?:iframe|player|server|earnvid|filemoon|doodstream|uqload|lulu|abyss|ok[.]ru|data-player|data-src).{0,260}/gi)]
      .slice(0, 20)
      .map((m) => m[0].replace(/\s+/g, " ").slice(0, 460));
    const hosts = [...new Set([...html.matchAll(/https?:\/\/([^/"'\s<>]+)/gi)].map((m) => m[1]))]
      .filter((host) => /earnvid|filemoon|dood|uqload|lulu|abyss|ok[.]ru|odnoklassniki/i.test(host))
      .slice(0, 30);
    const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "";
    return json({ page, htmlLength: html.length, title, hosts, snippets, extractedEmbeds: inspect.embeds, sourceStreamCount: sourceResult.streams.length, sourceStreams: sourceResult.streams });
  } catch (e) {
    return json({ page, error: String(e).slice(0, 500) });
  }
}
