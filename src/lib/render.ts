import puppeteer from "@cloudflare/puppeteer";
import { Env } from "./types";
import { anySignal, netFetch } from "./http";

export function browserRenderingReady(env: Env): boolean {
  return !!env.BROWSER ||
    (!!(env.CF_ACCOUNT_ID || "").trim() && !!(env.CF_API_TOKEN || "").trim());
}

let browserRenderRateLimitedUntil = 0;

// Browser Run acquisitions are account-limited. Serialize them so parallel
// Lulu embeds do not both observe an empty session list and launch two browsers.
let browserBindingQueue: Promise<void> = Promise.resolve();

async function renderWithBrowserBinding(
  url: string,
  env: Env,
  opts: {
    referer?: string;
    wait?: "load" | "domcontentloaded" | "networkidle0" | "networkidle2";
    timeoutMs?: number;
    waitForSelector?: string;
    clickText?: string[];
    signal?: AbortSignal;
    cookies?: { name: string; value: string; domain: string; path?: string }[];
  }
): Promise<{ html: string | null; error: string | null }> {
  const previous = browserBindingQueue;
  let release!: () => void;
  browserBindingQueue = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    return await renderWithBrowserBindingLocked(url, env, opts);
  } finally {
    release();
  }
}

async function renderWithBrowserBindingLocked(
  url: string,
  env: Env,
  opts: {
    referer?: string;
    wait?: "load" | "domcontentloaded" | "networkidle0" | "networkidle2";
    timeoutMs?: number;
    waitForSelector?: string;
    clickText?: string[];
    signal?: AbortSignal;
    cookies?: { name: string; value: string; domain: string; path?: string }[];
  }
): Promise<{ html: string | null; error: string | null }> {
  if (!env.BROWSER) return { html: null, error: "BROWSER binding is not configured" };
  let browser: any;
  let context: any;
  let page: any;
  let reused = false;
  try {
    // Reuse a warm Browser Run session before acquiring a new one. On Free
    // accounts, new browser acquisitions are rate-limited; reusing a session
    // avoids spending another acquisition when one is already alive.
    try {
      const sessions = await puppeteer.sessions(env.BROWSER as any);
      for (const session of sessions) {
        try {
          browser = await puppeteer.connect(env.BROWSER as any, session.sessionId);
          reused = true;
          console.log("[render] reused Browser Run session", session.sessionId);
          break;
        } catch (error) {
          console.log("[render] Browser Run session unavailable", session.sessionId, String(error).slice(0, 180));
        }
      }
    } catch (error) {
      console.log("[render] Browser Run session listing failed", String(error).slice(0, 180));
    }
    if (!browser) {
      browser = await puppeteer.launch(env.BROWSER as any);
      console.log("[render] launched new Browser Run session");
    }

    if (reused) {
      context = await browser.createBrowserContext();
    }
    page = context ? await context.newPage() : await browser.newPage();
    await page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    );
    await page.setExtraHTTPHeaders({
      Referer: opts.referer ?? new URL(url).origin + "/",
      "Accept-Language": "es-ES,es;q=0.9,en;q=0.8",
    });
    if (opts.cookies?.length) {
      await page.setCookie(...opts.cookies.map((cookie) => ({
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path || "/",
      })));
    }
    const captured = new Set<string>();
    page.on("response", (response: any) => {
      try {
        const responseUrl = response.url();
        if (/^https:\/\//i.test(responseUrl) &&
            /(\.m3u8(?:$|[?#])|cdn-tnmr|premilkyway|acek-cdn|cloudatacdn\.com|\.mp4(?:$|[?#]))/i.test(responseUrl)) {
          captured.add(responseUrl);
        }
      } catch { /* ignore opaque browser response */ }
    });
    await page.goto(url, {
      waitUntil: opts.wait === "load" ? "load" : "domcontentloaded",
      timeout: opts.timeoutMs ?? 16000,
    });
    if (opts.waitForSelector) {
      try { await page.waitForSelector(opts.waitForSelector, { timeout: 5000 }); }
      catch { /* player may expose its source without this selector */ }
    }
    // Some episode sites load provider URLs only after their server tab is
    // clicked. Click only the requested labels, keep navigation in this page,
    // and capture iframe/data URLs after each selection.
    if (opts.clickText?.length) {
      const selectedUrls = await page.evaluate(async (labels: string[]) => {
        const found: string[] = [];
        const originalOpen = window.open;
        window.open = ((url?: string | URL) => {
          if (url) found.push(String(url));
          return null;
        }) as typeof window.open;
        const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
        try {
          for (const label of labels) {
            const nodes = Array.from(document.querySelectorAll<HTMLElement>("button, a, [role='button'], div, span, li, .ypp-card, .ypp-src"));
            const candidates = nodes
              .filter((node) => (node.innerText || node.textContent || "").trim().toLowerCase().includes(label.toLowerCase()))
              .sort((left, right) => (left.innerText || left.textContent || "").trim().length - (right.innerText || right.textContent || "").trim().length);
            const target = candidates[0];
            if (!target) continue;
            target.setAttribute("target", "_self");
            target.click();
            await wait(1500);
            for (const el of Array.from(document.querySelectorAll<HTMLElement>("iframe[src], video[src], video source[src], [data-url], [data-link], [data-src]"))) {
              for (const attr of ["src", "data-url", "data-link", "data-src"]) {
                const value = el.getAttribute(attr);
                if (value) found.push(value);
              }
            }
            if (window.location.href) found.push(window.location.href);
          }
        } finally {
          window.open = originalOpen;
        }
        return found;
      }, opts.clickText);
      for (const selectedUrl of selectedUrls) captured.add(selectedUrl);
    }
    // Lulu's anti-bot interstitial and JWPlayer bootstrap can settle after
    // DOMContentLoaded. Give the real browser a short bounded window to
    // execute the player and capture its signed media request.
    await page.evaluate(() => {
      const w = window as any;
      try {
        const player = typeof w.jwplayer === "function" ? w.jwplayer() : null;
        if (player && typeof player.play === "function") player.play();
      } catch { /* player API may not be initialized yet */ }
      for (const video of Array.from(document.querySelectorAll("video"))) {
        try {
          video.muted = true;
          const play = video.play();
          if (play && typeof play.catch === "function") play.catch(() => {});
        } catch { /* autoplay can be blocked */ }
      }
    });
    const deadline = Date.now() + 7000;
    while (Date.now() < deadline && captured.size === 0) {
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    const frameHtml: string[] = [];
    for (const frame of page.frames()) {
      try {
        if (frame !== page.mainFrame()) {
          frameHtml.push("\\n<!-- iframe " + frame.url() + " -->\\n" + await frame.content());
        }
      } catch { /* cross-origin or detached frame */ }
    }
    const html = await page.content();
    const capturedText = [...captured].join("\\n");
    const result = [html, ...frameHtml, capturedText].filter(Boolean).join("\\n");
    return result.length > 200
      ? { html: result, error: null }
      : { html: null, error: "Browser binding returned empty HTML" };
  } catch (error) {
    return { html: null, error: String(error).slice(0, 500) };
  } finally {
    try {
      if (context) await context.close();
      else await page?.close();
    } catch { /* release page/context without ending the warm session */ }
    // Disconnect this invocation but leave the Browser Run session alive.
    // The next queued request can discover and reconnect to it instead of
    // consuming another rate-limited launch. Cloudflare expires idle sessions.
    try { await browser?.disconnect(); } catch { /* remote session may already have expired */ }
  }
}

export async function renderPageDiagnostic(
  url: string,
  env: Env,
  opts: {
    referer?: string;
    wait?: "load" | "domcontentloaded" | "networkidle0" | "networkidle2";
    timeoutMs?: number;
    waitForSelector?: string;
    clickText?: string[];
    signal?: AbortSignal;
    cookies?: { name: string; value: string; domain: string; path?: string }[];
  } = {}
): Promise<{ html: string | null; status: number | null; error: string | null; bodySnippet: string }> {
  const timeoutMs = opts.timeoutMs ?? 20000;
  let browserBindingFailure = "";

  // Prefer the already-configured Cloudflare Browser Rendering binding. Lulu embed
  // resolution depends on this real browser path when direct egress is challenged.
  // Keep trying this binding even when the REST API is rate-limited.
  if (env.BROWSER) {
    const rendered = await renderWithBrowserBinding(url, env, { ...opts, timeoutMs });
    if (rendered.html) {
      console.log("[render] browser binding rendered", new URL(url).hostname, rendered.html.length, "bytes");
      return { html: rendered.html, status: 200, error: null, bodySnippet: "" };
    }
    browserBindingFailure = rendered.error || "Browser binding returned no HTML";
    console.error("[render] browser binding failed", new URL(url).hostname, browserBindingFailure);
  }

  if (Date.now() < browserRenderRateLimitedUntil) {
    return {
      html: null,
      status: 429,
      error: "Browser Rendering REST quota cooldown after HTTP 429" + (browserBindingFailure ? "; browser binding: " + browserBindingFailure : ""),
      bodySnippet: "",
    };
  }

  const acct = (env.CF_ACCOUNT_ID || "").trim();
  const token = (env.CF_API_TOKEN || "").trim();
  if (!acct || !token) {
    return {
      html: null,
      status: null,
      error: env.BROWSER ? "Browser binding and REST rendering both failed" : "BROWSER binding, CF_ACCOUNT_ID or CF_API_TOKEN is missing",
      bodySnippet: "",
    };
  }
  try {
    const body: Record<string, unknown> = {
      url,
      setExtraHTTPHeaders: { Referer: opts.referer ?? new URL(url).origin + "/" },
      gotoOptions: {
        waitUntil: opts.wait ?? "domcontentloaded",
        timeout: Math.max(6000, timeoutMs - 3000),
      },
    };
    if (opts.cookies?.length) {
      body.cookies = opts.cookies.map((cookie) => ({
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path || "/",
      }));
    }
    if (opts.waitForSelector) {
      body.waitForSelector = {
        selector: opts.waitForSelector,
        timeout: Math.min(16000, Math.max(4000, timeoutMs - 4000)),
      };
    }
    const r = await netFetch(
      "render",
      `https://api.cloudflare.com/client/v4/accounts/${acct}/browser-rendering/content`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
        signal: anySignal(AbortSignal.timeout(timeoutMs), opts.signal),
      }
    );
    const responseBody = await r.text();
    if (!r.ok) {
      if (r.status === 429) browserRenderRateLimitedUntil = Date.now() + 60 * 60 * 1000;
      return {
        html: null,
        status: r.status,
        error: "Browser Rendering API returned HTTP " + r.status + (browserBindingFailure ? "; browser binding: " + browserBindingFailure : ""),
        bodySnippet: responseBody.slice(0, 1000),
      };
    }
    let data: any;
    try { data = JSON.parse(responseBody); }
    catch {
      return { html: null, status: r.status, error: "Browser Rendering API returned invalid JSON", bodySnippet: responseBody.slice(0, 1000) };
    }
    const html = typeof data?.result === "string" ? data.result : data?.result?.html || "";
    if (!html || html.length <= 200) {
      return {
        html: null,
        status: r.status,
        error: data?.errors?.[0]?.message || "Browser Rendering returned empty HTML",
        bodySnippet: responseBody.slice(0, 1000),
      };
    }
    return { html, status: r.status, error: null, bodySnippet: "" };
  } catch (error) {
    return { html: null, status: null, error: String(error).slice(0, 500), bodySnippet: "" };
  }
}

export async function renderPage(
  url: string,
  env: Env,
  opts: {
    referer?: string;
    wait?: "load" | "domcontentloaded" | "networkidle0" | "networkidle2";
    timeoutMs?: number;
    waitForSelector?: string;
    clickText?: string[];
    signal?: AbortSignal;
    cookies?: { name: string; value: string; domain: string; path?: string }[];
  } = {}
): Promise<string | null> {
  const result = await renderPageDiagnostic(url, env, opts);
  return result.html;
}

export function isCfChallenge(body: string): boolean {
  return /<title>Just a moment|_cf_chl_opt|__cf_chl_|challenge-platform|cf-browser-verification/i.test(body);
}
