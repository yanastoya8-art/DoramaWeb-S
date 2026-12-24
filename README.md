# stremio-doramas — Addon de Doramas para Stremio

https://stremio-doramas.yana-stoya8.workers.dev/?utm_source=chatgpt.com

Addon de Stremio para ver **doramas en español** (sub español/latino), corriendo como Cloudflare Worker. Agrega catálogos, metadatos y streams de varios sitios de doramas.

> Basado en el addon original de anime
> [Vegettoson83-latanime-stremio-addon](https://github.com/Vegettoson83/Vegettoson83-latanime-stremio-addon),
> cuya arquitectura (Cloudflare Worker + proxy Deno) se adapta aquí a fuentes de doramas.

## Fuentes implementadas

| Prefijo del ID | Sitio | Archivo | Tecnología | Estado |
|---|---|---|---|---|
| `dlat:` | [doramaslat.com](https://doramaslat.com) | `src/sources/doramas.ts` | WordPress + tema DooPlay | ✅ Funcional |
| `dplay:` | [doramedplay.net](https://doramedplay.net) | `src/sources/doramas.ts` | WordPress + tema DooPlay | ✅ Funcional |
| `kplay:` | [kdramasplay.com](https://kdramasplay.com) | `src/sources/kdramasplay.ts` | WordPress + tema DooPlay | ✅ Funcional (problema de streams resuelto, ver abajo) |
| `dflix:` | [doramasflix.in](https://doramasflix.in) | `src/sources/doramasflix.ts` | App propia (GraphQL) | ✅ Funcional |
| `tudorama:` | [tudorama.com](https://tudorama.com) | `src/sources/tudorama.ts` | WordPress + tema WStream | ⚠️ Miniaturas/pósters en blanco en Stremio Web (ver problema conocido) |
| `pandrama:` | [pandrama.tv](https://www.pandrama.tv) | `src/sources/pandrama.ts` | App propia (Laravel + React) | ✅ Funcional |
| `dsub:` | [doramasub.com](https://www.doramasub.com) | `src/sources/doramasub.ts` | Blogger + API Feeds | ✅ Funcional |
| `dyt:` | [doramasyt.com](https://www.doramasyt.com) | `src/sources/doramasyt.ts` | App propia (carga dinámica) | ✅ Funcional |
| `yandi:` | [yandispoiler.net](https://yandispoiler.net) | `src/sources/yandispoiler.ts` | WordPress + DooPlay (base `kplay`) | ✅ Funcional |
| `kisskh:` | [kisskh.co](https://kisskh.co) | `src/sources/kisskh.ts` | API firmada | ✅ Funcional |
| `korg:` | [kisskh.org](https://kisskh.org) | `src/sources/kisskhorg.ts` | WordPress DooPlay + Blogger API | ✅ Funcional |
| `onetouch:` | [onetouchtv.xyz](https://onetouchtv.xyz) | `src/sources/onetouchtv.ts` | API propia (AES-256-CBC) | ✅ Funcional |
| `kissasia:` | [kissasia.cam](https://kissasia.cam) | `src/sources/kissasia.ts` | App propia (Next.js + API) | ✅ Funcional |
| `kclub:` | [kisskh.club](https://kisskh.club) | `src/sources/kisskhclub.ts` | App propia (Next.js + API JSON) | ✅ Funcional |



| Dominio | Papel |
|---|---|
| [doramasflix.in](https://doramasflix.in) | Origen primario |
| [doramasia.com](https://doramasia.com) | Espejo (skin Next.js de la plataforma) |
| [doramasflix.io](https://doramasflix.io) | Espejo (misma marca, web alternativa, con SSR de episodios en `/capitulos/{slug}-SxE`) |
| [doramasmp4.io](https://doramasmp4.io) | Espejo (otra marca de la plataforma) |


### Cómo funciona la extracción (sitios DooPlay)

Los tres sitios WordPress usan el tema **DooPlay**, cuyo patrón es idéntico:

1. Página de episodio (`/episodios/{slug}-SxE/`, `/episodes/{slug}-SxE/`) → parsear `<li class="dooplay_player_option" data-post data-nume data-type>`.
2. POST a `/wp-admin/admin-ajax.php` con `action=doo_player_ajax&post=…&nume=…&type=…` → devuelve `{"embed_url": "…"}`.
3. Resolver el embed según el host de video.

### Hosts de video soportados

| Host / familia | Resolución | Vía |
|---|---|---|
| StreamWish y espejos (`streamwish`, `embedwish`, `wishfast`, `sfastwish`, `swishsrv`, `streamaly`, `streamis`, `flaswish`) | HLS `.m3u8` | Proxy Deno `/streamwish` |
| Familia filelions "lulu" (`lulustream.com`, `luluvdo.com`) — hop entre dominios; master en CDN `cdn-tnmr.*` | HLS `.m3u8` | Mismo relay `/streamwish`; exige `Referer` = la URL del embed exacta + UA Chrome (el `/hls` reintentа con Chrome si el móvil da 403) |
| `savefiles.com`, `streamhls.to` | HLS `.m3u8` | Proxy Deno `/savefiles` |
| `mp4upload.com` | MP4 directo | `extractMp4upload` (`src/lib/extractors.ts`) — descarta sin fetch los `embed-undef.html` (archivo borrado upstream) |
| `hexload.com` | MP4 directo | `extractHexload` (`src/lib/extractors.ts`) |
| `pixeldrain.com` | MP4 directo | API pública de pixeldrain |
| Cualquier otro | — | Fallback `externalUrl` (abrir en navegador) |






