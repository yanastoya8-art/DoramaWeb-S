import { Env } from "./types";
import { anySignal, netFetch } from "./http";

export function browserRenderingReady(env: Env): boolean {
  return (
    !!(env.CF_ACCOUNT_ID || "").trim() && !!(env.CF_API_TOKEN || "").trim()
  );
}

let browserRenderRateLimitedUntil = 0;

export async function renderPageDiagnostic(
  url: string,
  env: Env,
  opts: {
    referer?: string;
    wait?: "load" | "domcontentloaded" | "networkidle0" | "networkidle2";
    timeoutMs?: number;
    waitForSelector?: string;
    signal?: AbortSignal;
    cookies?: { name: string; value: string; domain: string; path?: string }[];
  } = {}
): Promise<{ html: string | null; status: number | null; error: string | null; bodySnippet: string }> {
  if (Date.now() < browserRenderRateLimitedUntil) {
    return { html: null, status: 429, error: "Browser Rendering quota cooldown after HTTP 429", bodySnippet: "" };
  }
  const acct = (env.CF_ACCOUNT_ID || "").trim();
  const token = (env.CF_API_TOKEN || "").trim();
  if (!acct || !token) {
    return { html: null, status: null, error: "CF_ACCOUNT_ID or CF_API_TOKEN is missing", bodySnippet: "" };
  }
  const timeoutMs = opts.timeoutMs ?? 20000;
  try {
    const body: Record<string, unknown> = {
      url,
      setExtraHTTPHeaders: {
        Referer: opts.referer ?? "https://latanime.org/",
      },
      gotoOptions: {
        waitUntil: opts.wait ?? "networkidle0",
        timeout: Math.max(6000, timeoutMs - 3000),
      },
    };
    if (opts.cookies?.length) {
      body.cookies = opts.cookies.map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path || "/",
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
        error: "Browser Rendering API returned HTTP " + r.status,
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
  } catch (e) {
    return { html: null, status: null, error: String(e).slice(0, 500), bodySnippet: "" };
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
    signal?: AbortSignal;
    cookies?: { name: string; value: string; domain: string; path?: string }[];
  } = {}
): Promise<string | null> {
  const result = await renderPageDiagnostic(url, env, opts);
  return result.html;
}
export function isCfChallenge(body: string): boolean {
  return /<title>Just a moment|_cf_chl_opt|__cf_chl_|challenge-platform|cf-browser-verification/i.test(
    body
  );
}

