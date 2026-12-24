import { Env } from "./types";
import { anySignal, CHROME_HEADERS, CHROME_UA, netFetch, shortUrl } from "./http";
import { browserRenderingReady, renderPageDiagnostic } from "./render";
import { CHALLENGE_HOSTS_RE } from "./hosts";

// The target page does not exist upstream (404/410): retrying it through
// relay/proxies can never succeed, so fetchHtml short-circuits on this.
class SiteNotFoundError extends Error {
  status: number;
  url: string;
  constructor(status: number, url: string) {
    super(`HTTP ${status}: ${shortUrl(url)}`);
    this.name = "SiteNotFoundError";
    this.status = status;
    this.url = url;
  }
}

function isSiteNotFound(e: unknown): e is SiteNotFoundError {
  return e instanceof SiteNotFoundError;
}

// Promise.any wraps the racers' rejections in an AggregateError; look through
// it for a definitive 404/410 from any strategy.
function isAnySiteNotFound(e: unknown): boolean {
  if (isSiteNotFound(e)) return true;
  if (e instanceof AggregateError)
    return e.errors.some((inner) => isSiteNotFound(inner));
  return false;
}

export async function fetchHtml(
  url: string,
  env?: Env,
  opts?: { allowShort?: boolean; requireMatch?: (html: string) => boolean }
): Promise<string> {
  const encoded = encodeURIComponent(url);
  // APIs JSON (kisskh /api/...) devuelven cuerpos < 500B válidos: con
  // allowShort no se descartan por tamaño.
  const MIN_LEN = opts?.allowShort ? 0 : 500;

  const controller = new AbortController();
  const globalTimer = setTimeout(() => controller.abort(), 25000);

  const tryFetch = async (
    name: string,
    fetcher: () => Promise<Response>
  ): Promise<string> => {
    if (controller.signal.aborted) throw new Error(`${name}: global timeout`);
    const r = await fetcher();
    if (r.status === 404 || r.status === 410)
      throw new SiteNotFoundError(r.status, url);
    if (!r.ok) throw new Error(`${name}: HTTP ${r.status}`);
    const html = await r.text();
    if (html.length < MIN_LEN)
      throw new Error(`${name}: too short (${html.length}b)`);
    if (opts?.requireMatch && !opts.requireMatch(html))
      throw new Error(`${name}: response has no matching media source`);
    if (name !== "direct") console.log(`[fetchHtml] ${name} for ${url}`);
    return html;
  };

  let browserRenderFailure = "";
  try {
    // Hosts de reto: la cascada completo es desperdicio (403 al instante /
    // timeouts de 8s en los proxies públicos). Directo con techo corto y, si
    // hay Browser Rendering, render; si no pasa, falla rápido y el extractor
    // caller devuelve null (la opción queda 🌐 external, como siempre).
    const host = (() => {
      try {
        return new URL(url).hostname;
      } catch {
        return "";
      }
    })();
    if (CHALLENGE_HOSTS_RE.test(host)) {
      console.log(
        `[fetchHtml] challenge host ${host}, fast path sin proxies: ${shortUrl(url)}`
      );
      if (env && browserRenderingReady(env)) {
        const rendered = await renderPageDiagnostic(url, env, {
          wait: "domcontentloaded",
          timeoutMs: 16000,
          signal: controller.signal,
        });
        const html = rendered.html;
        if (html && html.length >= MIN_LEN && (!opts?.requireMatch || opts.requireMatch(html))) {
          clearTimeout(globalTimer);
          console.log(`[fetchHtml] render (challenge) for ${host}, ${html.length} bytes`);
          return html;
        }
        browserRenderFailure = rendered.error || "browser returned no matching player HTML";
        console.error("[fetchHtml] browser render (challenge) failed", host, browserRenderFailure);
      }
      try {
        const html = await tryFetch(
          "direct-challenge",
          () =>
            netFetch("direct", url, {
              headers: CHROME_HEADERS,
              signal: anySignal(AbortSignal.timeout(4000), controller.signal),
            })
        );
        clearTimeout(globalTimer);
        return html;
      } catch (e) {
        if (isAnySiteNotFound(e) || !opts?.requireMatch) throw e;
        // Challenge hosts (including Lulu) are deliberately fail-fast:
        // do not fan the same request out to public CORS proxies or invoke
        // Browser Rendering a second time. Those retries amplify rate limits
        // and rarely turn a short anti-bot shell into player configuration.
        throw new Error(`Challenge host did not return matching player HTML: ${host}${browserRenderFailure ? "; browser rendering: " + browserRenderFailure : ""}`);
      }
    }

    const proxyBase = env?.FETCH_PROXY_URL?.trim();
    const racers: Promise<string>[] = [
      tryFetch("direct", () =>
        netFetch("direct", url, {
          headers: CHROME_HEADERS,
          signal: anySignal(AbortSignal.timeout(8000), controller.signal),
        })
      ),
    ];
    if (proxyBase) {
      racers.push(
        tryFetch("fetchproxy", () =>
          netFetch("proxy", `${proxyBase}?url=${encoded}`, {
            headers: { "User-Agent": CHROME_UA },
            signal: anySignal(AbortSignal.timeout(12000), controller.signal),
          })
        )
      );
    }
    try {
      const html = await Promise.any(racers);
      clearTimeout(globalTimer);
      return html;
    } catch (e) {
      /* every racer rejected — fall through, unless a 404/410 proved the
         page never existed (see tryFetch): then skip render + proxies */
      if (isAnySiteNotFound(e)) {
        console.log(`[fetchHtml] upstream 404/410, skipping fallbacks: ${shortUrl(url)}`);
        throw e;
      }
    }

    if (env && browserRenderingReady(env) && !controller.signal.aborted) {
      const rendered = await renderPageDiagnostic(url, env, {
        wait: "domcontentloaded",
        timeoutMs: 16000,
        signal: controller.signal,
      });
      const html = rendered.html;
      if (html && html.length >= MIN_LEN && (!opts?.requireMatch || opts.requireMatch(html))) {
        clearTimeout(globalTimer);
        console.log(`[fetchHtml] render for ${host}, ${html.length} bytes`);
        return html;
      }
      browserRenderFailure = rendered.error || "browser returned no matching player HTML";
      console.error("[fetchHtml] browser render failed", host, browserRenderFailure);
    }

    for (const [name, proxyUrl] of [
      ["allorigins", `https://api.allorigins.win/raw?url=${encoded}`],
      ["codetabs", `https://api.codetabs.com/v1/proxy?quest=${encoded}`],
      ["corsproxy", `https://corsproxy.io/?${encoded}`],
    ] as [string, string][]) {
      if (controller.signal.aborted) break;
      try {
        const html = await tryFetch(name, () =>
          netFetch(name, proxyUrl, {
            headers: { "User-Agent": CHROME_UA },
            signal: anySignal(AbortSignal.timeout(6000), controller.signal),
          })
        );
        clearTimeout(globalTimer);
        return html;
      } catch (e) {
        console.log(`[fetchHtml] ${name} failed: ${e}`);
        // No short-circuit here: a public proxy's own 404 is not proof the
        // upstream page is dead (we only reach this loop via 403/timeouts).
      }
    }

    throw new Error(`All fetch strategies failed for ${host || "embed"}${browserRenderFailure ? "; browser rendering: " + browserRenderFailure : ""}`);
  } finally {
    clearTimeout(globalTimer);
  }
}

