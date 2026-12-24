import { describe, expect, it, vi } from "vitest";
import {
  decodeEmbedUrl,
  findMediaUrls,
  streamMediaInfo,
  parseHlsMetadata,
  findMediaUrl,
  isDecoyUrl,
  addEmbedStreams,
} from "../../src/lib/extractors";
import { extractDoramaExpressEmbeds } from "../../src/sources/doramaexpress";

describe("extractors puros", () => {
  it("does not fetch disabled providers for the production source prefixes", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      for (const prefix of ["kisskh", "dexpress"]) {
        const streams: any[] = [];
        const handled = await addEmbedStreams({
          embed: "https://playmogo.com/e/disabled123",
          epSlug: "sample-1x1",
          label: prefix,
          prefix,
          denoBase: "https://relay.example",
          add: (stream) => streams.push(stream),
        });
        expect(handled).toBe(true);
        expect(streams).toHaveLength(0);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("routes every Lulu alias including luplaylu.com through the Worker HLS relay", async () => {
    for (const embed of [
      "https://lulustream.com/e/abc123",
      "https://luluvdo.com/e/abc123",
      "https://luluvido.com/e/abc123",
      "https://luluvid.com/e/abc123",
      "https://lulu.st/e/abc123",
      "https://luplaylu.com/e/abc123",
    ]) {
      const streams: any[] = [];
      const handled = await addEmbedStreams({
        embed,
        epSlug: "sample-1x1",
        label: "Test provider",
        prefix: "test",
        denoBase: "",
        add: (stream) => streams.push(stream),
      });
      expect(handled, embed).toBe(true);
      expect(streams).toHaveLength(1);
      expect(streams[0].url).toContain("/proxy/streamwish?");
      expect(streams[0].url).toContain(encodeURIComponent(embed));
      expect(streams[0].title).toContain("lulu");
    }
  });

  it("uses the rendered signed Dood video URL when Browser Rendering exposes it", async () => {
    const signed = "https://fff287l.cloudatacdn.com/path/video~?token=abc123&expiry=1798142928858";
    const html = `<html><video class="vjs-tech" src="${signed}"></video>` + "x".repeat(600) + "</html>";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).includes("cloudatacdn.com") ? new Response("ftyp", { status: 206, headers: { "Content-Type": "video/mp4" } }) : new Response(html, { status: 200 })));
    try {
      const streams: any[] = [];
      const handled = await addEmbedStreams({
        embed: "https://playmogo.com/e/dood123",
        epSlug: "purple-dahlia-1x3",
        label: "DoramaExpress",
        prefix: "dexpress",
        denoBase: "https://relay.example",
        add: (stream) => streams.push(stream),
      });
      expect(handled).toBe(true);
      expect(streams).toHaveLength(1);
      expect(streams[0].url).toContain(encodeURIComponent(signed));
      expect(streams[0].url).toContain("/proxy/mp4?");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("recovers Dood pass_md5 bootstrap through a free HTML relay when direct fetch is incomplete", async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/e/dood123")) {
        return new Response("<html>" + "x".repeat(650) + "</html>", { status: 200 });
      }
      if (url.includes("allorigins.win")) {
        return new Response("<script>var x='\/pass_md5\/hash123\/dood123';</script>" + "x".repeat(650), { status: 200 });
      }
      if (url.includes("/pass_md5/hash123/dood123")) {
        return new Response("https://cdn.example/video~", { status: 200 });
      }
      if (url.includes("cdn.example/video~")) {
        return new Response("ftyp", { status: 206, headers: { "Content-Type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const streams: any[] = [];
      const handled = await addEmbedStreams({
        embed: "https://playmogo.com/e/dood123",
        epSlug: "purple-dahlia-1x3",
        label: "DoramaExpress",
        prefix: "dexpress",
        denoBase: "https://relay.example",
        add: (stream) => streams.push(stream),
      });
      expect(handled).toBe(true);
      expect(streams).toHaveLength(1);
      expect(streams[0].url).toContain("/proxy/mp4?url=");
      expect(calls.some((url) => url.includes("allorigins.win"))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses the successful Dood pass_md5 response body without refetching it", async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/e/dood123")) {
        return new Response("<html><script>var x='/pass_md5/hash123/dood123';</script>" + "x".repeat(600), { status: 200 });
      }
      if (url.includes("/pass_md5/hash123/dood123")) {
        return new Response("https://cdn.example/video~", { status: 200 });
      }
      if (url.includes("cdn.example/video~")) {
        return new Response("ftyp", { status: 206, headers: { "Content-Type": "video/mp4" } });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const streams: any[] = [];
      const handled = await addEmbedStreams({
        embed: "https://playmogo.com/e/dood123",
        epSlug: "purple-dahlia-1x3",
        label: "DoramaExpress",
        prefix: "dexpress",
        denoBase: "https://relay.example",
        add: (stream) => streams.push(stream),
      });
      expect(handled).toBe(true);
      expect(streams).toHaveLength(1);
      expect(streams[0].url).toContain("/proxy/mp4?url=");
      expect(streams[0].title).toContain("dood");
      expect(calls.filter((url) => url.includes("/pass_md5/"))).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps Abyss video-element media even when the URL has no file extension", async () => {
    const html = '<html><video src="https://cdn.abyss.example/token/stream?auth=abc"></video>' + "x".repeat(600) + "</html>";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).includes("cdn.abyss.example") ? new Response("ftyp", { status: 206, headers: { "Content-Type": "video/mp4" } }) : new Response(html, { status: 200 })));
    try {
      const streams: any[] = [];
      const handled = await addEmbedStreams({
        embed: "https://abyss.to/e/abyss123",
        epSlug: "purple-dahlia-1x3",
        label: "DoramaExpress",
        prefix: "dexpress",
        denoBase: "https://relay.example",
        add: (stream) => streams.push(stream),
      });
      expect(handled).toBe(true);
      expect(streams).toHaveLength(1);
      expect(streams[0].url).toContain("/proxy/mp4?url=");
      expect(streams[0].url).toContain(encodeURIComponent("https://cdn.abyss.example/token/stream?auth=abc"));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("resolves Abyss embeds into proxied HLS streams", async () => {
    const html = '<html><script>player.setup({sources:[{file:"https://cdn.example/abyss/master.m3u8",type:"application/x-mpegURL"}]});</script>' + "x".repeat(600) + "</html>";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).includes("master.m3u8") ? new Response("#EXTM3U\n#EXTINF:4,\nsegment.ts", { status: 200, headers: { "Content-Type": "application/vnd.apple.mpegurl" } }) : new Response(html, { status: 200 })));
    try {
      const streams: any[] = [];
      const handled = await addEmbedStreams({
        embed: "https://abyss.to/e/abyss123",
        epSlug: "purple-dahlia-1x3",
        label: "DoramaExpress",
        prefix: "dexpress",
        denoBase: "https://relay.example",
        add: (stream) => streams.push(stream),
      });
      expect(handled).toBe(true);
      expect(streams).toHaveLength(1);
      expect(streams[0].url).toContain("/proxy/m3u8?url=");
      expect(streams[0].url).toContain(encodeURIComponent("https://cdn.example/abyss/master.m3u8"));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("routes rotating Byse embed hosts through the ASN-stable Deno relay", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("#EXTM3U\n#EXTINF:4,\nsegment.ts", { status: 200, headers: { "Content-Type": "application/vnd.apple.mpegurl" } })));
    const streams: any[] = [];
    const embed = "https://bysevepoin.com/e/abcdef123456";
    const handled = await addEmbedStreams({
      embed,
      epSlug: "purple-dahlia-1x3",
      label: "DoramaExpress",
      prefix: "dexpress",
      denoBase: "https://relay.example",
      add: (stream) => streams.push(stream),
    });
    expect(handled).toBe(true);
    expect(streams).toHaveLength(1);
    expect(streams[0].url).toBe("https://relay.example/byse?url=" + encodeURIComponent(embed));
    expect(streams[0].title).toContain("byse");
    vi.unstubAllGlobals();
  });

  it("isDecoyUrl detecta URLs de ejemplo y no marca CDNs reales", () => {
    for (const u of [
      "https://big-buck-bunny.tk/video.mp4",
      "https://test-videos.co.uk/vids/bigbuckbunny.mp4",
      "https://sample-videos.com/video.mp4",
      "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/x.mp4",
      encodeURIComponent("https://test-videos.co.uk/x.mp4"),
    ])
      expect(isDecoyUrl(u)).toBe(true);
    expect(isDecoyUrl("https://cdn.example.com/video/1.m3u8")).toBe(false);
  });

  it("decodeEmbedUrl decodifica /e/<JWT> y tolera basura", () => {
    expect(decodeEmbedUrl("https://host/watch/abc")).toBe(
      "https://host/watch/abc"
    );
    expect(decodeEmbedUrl("https://host/e/no-es-jwt")).toBe(
      "https://host/e/no-es-jwt"
    );

    const link = "https://real.example/video/master.m3u8";
    const payload = btoa(JSON.stringify({ link: btoa(link) }))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(decodeEmbedUrl(`https://emb.example/e/header.${payload}.sig`)).toBe(
      link
    );
  });

  it("extracts all OK.ru variants and only trusted metadata", () => {
    const okru = '&quot;ondemand&quot;:[&quot;https://vd680.okcdn.ru/path/video_720p.mp4&quot;,&quot;https://vd680.okcdn.ru/path/video_1080p.mp4&quot;]';
    const variants = findMediaUrls(okru);
    expect(variants.map((v) => v.quality)).toEqual(["", ""]);
    expect(streamMediaInfo("https://cdn.example/video.mp4", 'subtitleLanguage:"Spanish"')).toEqual({ quality: "", audioLanguage: "" });
    expect(streamMediaInfo("https://cdn.example/video.mp4", 'audioLanguage:"Spanish"')).toEqual({ quality: "", audioLanguage: "Spanish" });
    expect(streamMediaInfo("https://cdn.example/video.mp4", 'height:1080')).toEqual({ quality: "1080p", audioLanguage: "" });
    expect(streamMediaInfo("https://cdn.example/1080p/video.mp4", "")).toEqual({ quality: "", audioLanguage: "" });
    expect(streamMediaInfo("https://cdn.example/video.mp4", 'quality:"Full HD", audioLanguage:"es"')).toEqual({ quality: "1080p", audioLanguage: "Spanish" });
    expect(streamMediaInfo("https://vd680.okcdn.ru/path/video_720p.mp4", "")).toEqual({ quality: "", audioLanguage: "" });
    expect(streamMediaInfo("https://cdn.example/master.m3u8", '{"lang":"es"}')).toEqual({ quality: "", audioLanguage: "Spanish" });
    expect(streamMediaInfo("https://cdn.example/video.mp4", '{"language":"English","resolution":"1080p"}')).toEqual({ quality: "1080p", audioLanguage: "English" });
    expect(streamMediaInfo("https://cdn.example/video.mp4", '{"subtitleLanguage":"Spanish"}')).toEqual({ quality: "", audioLanguage: "" });
    expect(streamMediaInfo("https://cdn.example/video.mp4", '{"audioLanguage":"es","audioTrackLanguage":"en"}')).toEqual({ quality: "", audioLanguage: "Spanish / English" });
    expect(streamMediaInfo("https://cdn.example/video.mp4", '{"subtitle":{"language":"es"}}')).toEqual({ quality: "", audioLanguage: "" });
    expect(streamMediaInfo("https://cdn.example/video.mp4", '{"lang":["es","en"]}')).toEqual({ quality: "", audioLanguage: "Spanish / English" });
    expect(streamMediaInfo("https://cdn.example/video.mp4", '{"tracks":[{"kind":"audio","language":"es"},{"kind":"audio","language":"en"},{"kind":"subtitle","language":"ko"}]}')).toEqual({ quality: "", audioLanguage: "Spanish / English" });
    expect(streamMediaInfo("https://cdn.example/video.mp4", '{"tracks":[{"type":"subtitle","lang":"es"}]}')).toEqual({ quality: "", audioLanguage: "" });
    // Metadata elsewhere in the page must not be attributed to every URL.
    expect(findMediaUrls('quality:"1080p";"https://cdn.example/a.mp4";"https://cdn.example/b.mp4"').map(v => v.quality)).toEqual(["", ""]);
  });

  it("reads provider-specific symbolic quality tags in HLS variants", () => {
    const playlist = [
      "#EXTM3U",
      "#EXT-X-STREAM-INF:BANDWIDTH=2000000,QUALITY=hd",
      "hd/index.m3u8",
      "#EXT-X-STREAM-INF:BANDWIDTH=500000,QUALITY=sd",
      "sd/index.m3u8",
    ].join("\n");
    // Adaptive playlists use the highest actual advertised resolution.
    expect(parseHlsMetadata(playlist)).toEqual({ quality: "720p", audioLanguage: "" });
    expect(parseHlsMetadata([
      "#EXTM3U",
      "#EXT-X-STREAM-INF:BANDWIDTH=2000000,QUALITY=hd",
      "hd/index.m3u8",
    ].join("\n"))).toEqual({ quality: "720p", audioLanguage: "" });
  });

  it("reads quality and audio language from the actual HLS master playlist", () => {
    const master = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Spanish",LANGUAGE="es",DEFAULT=YES',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en"',
      '#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720,AUDIO="aud"',
      "720/index.m3u8",
      '#EXT-X-STREAM-INF:BANDWIDTH=6200000,RESOLUTION=1920x1080,AUDIO="aud"',
      "1080/index.m3u8",
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Spanish",LANGUAGE="es"',
    ].join("\n");
    // Highest variant wins; subtitle language is not included as audio.
    expect(parseHlsMetadata(master)).toEqual({ quality: "1080p", audioLanguage: "Spanish / English" });
  });

  it("prefers measured HLS resolution over a conflicting provider QUALITY label", () => {
    const playlist = [
      "#EXTM3U",
      '#EXT-X-STREAM-INF:BANDWIDTH=6200000,RESOLUTION=1280x720,QUALITY="1080p"',
      "video_720.m3u8",
      '#EXT-X-STREAM-INF:BANDWIDTH=6200000,RESOLUTION=1920x1080,QUALITY="720p"',
      "video_1080.m3u8",
    ].join("\n");
    expect(parseHlsMetadata(playlist)).toEqual({ quality: "1080p", audioLanguage: "" });
  });

  it("findMediaUrl encuentra HLS y MP4 y salta señuelos", () => {
    expect(
      findMediaUrl('<html>file: "https://cdn.example/serie/master.m3u8" ok</html>')
    ).toMatchObject({ url: "https://cdn.example/serie/master.m3u8", isHls: true });

    // OK.ru's player config can arrive as HTML-escaped JSON. The media URL
    // must stop at &quot; rather than absorbing the following ondemandDash key.
    const okru = '<div>&quot;ondemand&quot;:[&quot;https://vd680.okcdn.ru/path/master.m3u8&quot;],&quot;ondemandDash&quot;:[&quot;https://vd680.okcdn.ru/path/master.mpd&quot;]</div>';
    expect(findMediaUrl(okru)).toMatchObject({
      url: "https://vd680.okcdn.ru/path/master.m3u8",
      isHls: true,
    });

    expect(findMediaUrl('sources: ["https://cdn.uqload.test/video.mp4"]')).toMatchObject({
      url: "https://cdn.uqload.test/video.mp4",
      isHls: false,
    });
    expect(findMediaUrl('sources: ["https://cdn.uqload.test/master.m3u8"]')).toMatchObject({
      url: "https://cdn.uqload.test/master.m3u8",
      isHls: true,
    });

    // Provider-specific source objects carry the actual resolution/audio fields.
    expect(findMediaUrl('player.setup({sources:[{file:"https://cdn.example/master.m3u8",type:"application/x-mpegURL",quality:"Full HD",audioLanguage:"es"}]})')).toMatchObject({
      url: "https://cdn.example/master.m3u8",
      quality: "1080p",
      audioLanguage: "Spanish",
    });

    // Uqload also uses object-based sources arrays and can offer multiple
    // formats/qualities. Prefer the actual HLS/MP4 media field, not a poster.
    expect(findMediaUrl('player.setup({sources:[{file:"https://cdn.uqload.test/video.mp4",type:"video/mp4"},{file:"https://cdn.uqload.test/master.m3u8",type:"application/x-mpegURL"}]})')).toMatchObject({
      url: "https://cdn.uqload.test/master.m3u8",
      isHls: true,
    });
    expect(findMediaUrl('player.setup({sources:[{file:"https://cdn.uqload.test/video.mp4",type:"video/mp4"}]})')).toMatchObject({
      url: "https://cdn.uqload.test/video.mp4",
      isHls: false,
    });

    // Some newer players serialize the same source array as JSON with quoted
    // property names; format can be signalled by MIME type without an extension.
    expect(findMediaUrl('{"sources":[{"file":"https://cdn.loklok.test/token/master","type":"application/vnd.apple.mpegurl"}]}')).toMatchObject({
      url: "https://cdn.loklok.test/token/master",
      isHls: true,
    });

    expect(findMediaUrl('player.setup({sources:[{file:"https://cdn.uqload.test/token/abc",type:"application/x-mpegURL"}]})')).toMatchObject({
      url: "https://cdn.uqload.test/token/abc",
      isHls: true,
    });

    const packed = `eval(function(p,a,c,k,e,d){return p}('file: "https://cdn.example/packed/master.m3u8"',36,0,''.split('|')))`;
    expect(findMediaUrl(packed)).toMatchObject({
      url: "https://cdn.example/packed/master.m3u8",
      isHls: true,
    });

    expect(
      findMediaUrl('<html>src="https://cdn.example/serie/video.mp4"</html>')
    ).toMatchObject({ url: "https://cdn.example/serie/video.mp4", isHls: false });

    const mixed = `<html>
      <script>var a = "https://test-videos.co.uk/decoy.mp4";</script>
      <video src="https://cdn.example/real.mp4"></video>
    </html>`;
    expect(findMediaUrl(mixed)).toMatchObject({
      url: "https://cdn.example/real.mp4",
      isHls: false,
    });

    expect(
      findMediaUrl('<script src="https://test-videos.co.uk/decoy.mp4"></script>')
    ).toBeNull();
    expect(findMediaUrl("<html>sin video</html>")).toBeNull();
  });
});

describe("DoramaExpress provider tabs", () => {
  it("extracts only OK.ru and Pixeldrain tabs", () => {
    const html = `
      <button class="ypp-card ypp-src" data-name="OK.ru" data-url="https://ok.ru/videoembed/123"></button>
      <button class="ypp-card ypp-src" data-name="Pixeldrain" data-url="https://pixeldrain.com/u/abc123"></button>
      <button class="ypp-card ypp-src" data-name="Byse" data-url="https://bysevepoin.com/e/abcdef123456"></button>
      <button class="ypp-card ypp-src" data-name="Abyss" data-url="https://abyss.to/e/xyz123"></button>
      <button class="ypp-card ypp-src" data-name="Doodstream" data-url="https://playmogo.com/e/dood123"></button>
    `;
    const embeds = extractDoramaExpressEmbeds(html);
    expect(embeds).toHaveLength(2);
    expect(embeds.some((url) => url.includes("ok.ru"))).toBe(true);
    expect(embeds.some((url) => url.includes("pixeldrain.com"))).toBe(true);
    expect(embeds.some((url) => /byse|abyss|playmogo/.test(url))).toBe(false);
  });

  it("ignores disabled lazy provider tabs without resolving their URLs", () => {
    const html = `
      <section class="server-tab" data-name="Doodstream" data-embed-url="https://doodstream.com/e/dood123"></section>
      <div class="server-option" data-name="Abyss" data-server-url="https://abyss.to/e/xyz123"></div>
      <section class="server-tab" data-name="Pixeldrain" data-embed-url="https://pixeldrain.com/u/abc123"></section>
    `;
    const embeds = extractDoramaExpressEmbeds(html);
    expect(embeds).toHaveLength(1);
    expect(embeds[0]).toContain("pixeldrain.com");
  });
});
