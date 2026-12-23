import { Env } from "./lib/types";
import { CORS, json } from "./lib/http";
import { MANIFEST } from "./manifest";
import { LOGO_PNG_BASE64 } from "./logo";
import { handleDebug, isDebugPath } from "./debug";
import { catalogRoute, metaRoute, streamRoute } from "./routes/stremio";
import { proxyM3u8, proxySeg, proxyMp4, proxyStreamwish } from "./routes/proxy";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // Red de seguridad: cualquier throw que escape de las rutas (un id con
    // % malformado ya no puede —los decodes pasan por safeDecode— pero un
    // JSON.parse inesperado u otro fix futuro sí) responde 500 JSON con
    // CORS en vez de error 1101 de Cloudflare.
    return handleRequest(request, env).catch((e) => {
      console.error(`[fatal] request ${request.url} → ${String(e)}`);
      return json({ error: "internal", detail: String(e) }, 500);
    });
  },
};

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const tmdbKey = (env.TMDB_KEY || "").trim();

  if (request.method === "OPTIONS")
    return new Response(null, { headers: CORS });

  if (path === "/logo.png") {
    const bytes = Uint8Array.from(atob(LOGO_PNG_BASE64), (c) =>
      c.charCodeAt(0)
    );
    return new Response(bytes, {
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": "public, max-age=86400",
        "Content-Length": String(bytes.length),
      },
    });
  }

  // Página de instalación: mantiene /manifest.json como endpoint JSON
  // compatible con Stremio y ofrece una interfaz sencilla para copiar la URL.
  if (path === "/") {
    const manifestUrl = `${url.origin}/manifest.json`;
    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#10131b"><title>DoramasWeb · Stremio Add-on</title>
<style>
:root{color-scheme:dark;font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#10131b;color:#f4f6fb}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:radial-gradient(ellipse at 50% 0%,#29234a 0,transparent 58%),#10131b}
main{width:min(100%,650px);padding:clamp(24px,5vw,44px);border:1px solid #ffffff20;border-radius:26px;background:#191d29eF;box-shadow:0 24px 80px #0008}
.mark{width:54px;height:54px;border-radius:17px;display:grid;place-items:center;background:linear-gradient(135deg,#a78bfa,#ec4899);font-size:27px}
h1{font-size:clamp(28px,6vw,40px);margin:22px 0 8px;letter-spacing:-.04em}p{color:#aeb6c8;line-height:1.6;margin:0 0 26px}
label{display:block;color:#dce1ed;font-size:13px;font-weight:650;margin-bottom:9px}
.url{display:flex;gap:8px;align-items:center;padding:8px;border:1px solid #ffffff24;background:#0e1119;border-radius:14px}
input{width:100%;min-width:0;border:0;outline:0;background:transparent;color:#e8eaf2;font-size:13px;padding:10px}
button,a.action{cursor:pointer;border:0;border-radius:11px;padding:12px 16px;font-weight:700;font-size:14px;text-decoration:none;white-space:nowrap}
.primary{background:#a78bfa;color:#171321}.secondary{background:#2b3040;color:#f4f6fb}
.actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:14px}.hint{font-size:12px;color:#8993a8;margin-top:22px;margin-bottom:0}
.status{min-height:18px;font-size:12px;color:#a78bfa;margin-top:10px}
@media(max-width:480px){.url{align-items:stretch;flex-direction:column}.url button{width:100%}.actions>*{flex:1;text-align:center}}
</style></head>
<body><main>
<div class="mark">✦</div><h1>DoramasWeb</h1>
<p>Install the Spanish-language dorama add-on in Stremio. Copy the manifest address below and paste it into Stremio's add-on search field, or open the manifest directly.</p>
<label for="manifest">ADD-ON MANIFEST URL</label>
<div class="url"><input id="manifest" readonly value="${manifestUrl}"><button class="primary" id="copy">Copy URL</button></div>
<div class="status" id="status" role="status" aria-live="polite"></div>
<div class="actions"><a class="action primary" href="stremio://${url.host}/manifest.json">Install in Stremio</a><a class="action secondary" href="/manifest.json" target="_blank" rel="noopener">View manifest JSON</a></div>
<p class="hint">If the Stremio app does not open automatically, copy the URL and add it manually. The manifest endpoint is always available at /manifest.json.</p>
</main><script>
const field=document.getElementById("manifest"),button=document.getElementById("copy"),status=document.getElementById("status");
button.addEventListener("click",async()=>{try{await navigator.clipboard.writeText(field.value);status.textContent="Manifest URL copied."}catch{field.focus();field.select();status.textContent="Select and copy the URL manually."}});
</script></body></html>`;
    return new Response(html, { headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "Access-Control-Allow-Origin": "*"
    }});
  }

  if (path === "/manifest.json")
    return json({ ...MANIFEST, logo: `${url.origin}/logo.png` });

  if (isDebugPath(path)) {
    const resp = await handleDebug(request, url, path, env);
    if (resp) return resp;
  }

  if (path === "/cache-clear") {
    const key = url.searchParams.get("key");
    if (key && env.STREAM_CACHE) {
      await env.STREAM_CACHE.delete(key);
      return json({ cleared: key });
    }
    return json({
      error:
        "Missing ?key= (full KV key, e.g. stream:v5:dflix:slug-1x1, meta:{id} or epmap:v1:kplay:{titleKey}) or no KV binding",
    });
  }

  if (path === "/_health") {
    return json({
      status: "alive",
      version: MANIFEST.version,
      kv: env.STREAM_CACHE ? "bound" : "missing",
    });
  }

  const catalog = await catalogRoute(url, env);
  if (catalog) return catalog;

  const meta = await metaRoute(url, tmdbKey, env);
  if (meta) return meta;

  const stream = await streamRoute(url, env);
  if (stream) return stream;

  if (path === "/proxy/streamwish") return proxyStreamwish(request, url, env);
  if (path === "/proxy/mp4") return proxyMp4(request, url);
  if (path === "/proxy/m3u8") return proxyM3u8(request, url);
  if (path === "/proxy/seg") return proxySeg(request, url);

  return new Response("Not found", { status: 404, headers: CORS });
}
