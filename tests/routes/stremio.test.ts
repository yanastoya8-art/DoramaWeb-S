import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  catalogRoute,
  metaRoute,
  streamRoute,
} from "../../src/routes/stremio";
import { getCatalog } from "../../src/services/catalog";
import { getMeta } from "../../src/services/meta";
import { getStreams } from "../../src/services/streams";
import { indexMetaSeries } from "../../src/lib/identity/seriesIdentity";
import { createFakeKV, makeEnv } from "../helpers/fakeEnv";

vi.mock("../../src/services/catalog", () => ({ getCatalog: vi.fn() }));
vi.mock("../../src/services/meta", () => ({ getMeta: vi.fn() }));
vi.mock("../../src/services/streams", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/services/streams")>();
  return { ...actual, getStreams: vi.fn() };
});
vi.mock("../../src/lib/identity/seriesIdentity", () => ({
  indexMetaSeries: vi.fn(async () => {}),
}));

const mockedGetCatalog = vi.mocked(getCatalog);
const mockedGetMeta = vi.mocked(getMeta);
const mockedGetStreams = vi.mocked(getStreams);
const mockedIndexMeta = vi.mocked(indexMetaSeries);

function envWithKv() {
  const kv = createFakeKV();
  const env = makeEnv({ STREAM_CACHE: kv as unknown as KVNamespace });
  return { kv, env };
}

function url(pathAndQuery: string): URL {
  return new URL(`https://addon.example${pathAndQuery}`);
}

describe("catalogRoute", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("devuelve null si el path no es /catalog", async () => {
    const { env } = envWithKv();
    expect(await catalogRoute(url("/meta/series/x.json"), env)).toBeNull();
  });

  it("parsea extra del path y query, llama a getCatalog y cachea con TTL", async () => {
    const { env } = envWithKv();
    mockedGetCatalog.mockResolvedValueOnce({
      metas: [
        { id: "dlat:x", type: "series", name: "X", poster: "", posterShape: "poster" },
      ],
    });
    const res = await catalogRoute(
      url(
        "/catalog/series/dlat-directory/skip=20&genre=Drama%20Coreano.json?search=foo"
      ),
      env
    );
    expect(res).not.toBeNull();
    expect(res!.status).toBe(200);
    expect(await res!.json()).toEqual({
      metas: [
        { id: "dlat:x", type: "series", name: "X", poster: "", posterShape: "poster" },
      ],
    });
    expect(mockedGetCatalog).toHaveBeenCalledWith(
      "dlat-directory",
      { skip: "20", genre: "Drama Coreano", search: "foo" },
      env
    );
    const kv = env.STREAM_CACHE as unknown as ReturnType<typeof createFakeKV>;
    const key = "catalog:dlat-directory:foo:Drama Coreano:20";
    expect(kv.store.has(key)).toBe(true);
    expect(kv.ttls.get(key)).toBe(10 * 60);

    mockedGetCatalog.mockReset();
    const cached = await catalogRoute(
      url(
        "/catalog/series/dlat-directory/skip=20&genre=Drama%20Coreano.json?search=foo"
      ),
      env
    );
    expect(await cached!.json()).toMatchObject({ metas: [{ id: "dlat:x" }] });
    expect(mockedGetCatalog).not.toHaveBeenCalled();
  });

  it("no cachea resultados vacíos y usa 1 h para el consolidado", async () => {
    const { env } = envWithKv();
    mockedGetCatalog.mockResolvedValueOnce({ metas: [] });
    await catalogRoute(url("/catalog/series/dlat-directory.json"), env);
    const kv = env.STREAM_CACHE as unknown as ReturnType<typeof createFakeKV>;
    expect(kv.store.size).toBe(0);

    mockedGetCatalog.mockResolvedValueOnce({
      metas: [
        { id: "dlat:y", type: "series", name: "Y", poster: "", posterShape: "poster" },
      ],
    });
    await catalogRoute(url("/catalog/series/alldoramas-directory.json"), env);
    expect(kv.ttls.get("catalog:alldoramas-directory:::")).toBe(60 * 60);
  });

  it("fail-soft si getCatalog lanza", async () => {
    const { env } = envWithKv();
    mockedGetCatalog.mockRejectedValueOnce(new Error("boom"));
    const res = await catalogRoute(url("/catalog/series/x.json"), env);
    expect(res!.status).toBe(200);
    expect(await res!.json()).toEqual({ metas: [], error: "Error: boom" });
  });
});

describe("metaRoute", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("devuelve null si el path no es /meta", async () => {
    const { env } = envWithKv();
    expect(await metaRoute(url("/stream/series/x.json"), "key", env)).toBeNull();
  });

  it("decodifica el id, cachea la meta e indexa la serie", async () => {
    const { env } = envWithKv();
    const meta = { id: "dlat:foo-1x1", type: "series", name: "Foo" };
    mockedGetMeta.mockResolvedValueOnce({ meta });
    const res = await metaRoute(
      url("/meta/series/dlat%3Afoo-1x1.json"),
      "key",
      env
    );
    expect(await res!.json()).toEqual({ meta });
    expect(mockedGetMeta).toHaveBeenCalledWith("dlat:foo-1x1", "key", env);
    expect(mockedIndexMeta).toHaveBeenCalledWith(meta, env);
    const kv = env.STREAM_CACHE as unknown as ReturnType<typeof createFakeKV>;
    expect(kv.store.has("meta:v3:dlat:foo-1x1")).toBe(true);
    expect(kv.ttls.get("meta:v3:dlat:foo-1x1")).toBe(2 * 60 * 60);
  });

  it("meta vacía se castiga con TTL corto y no indexa", async () => {
    const { env } = envWithKv();
    mockedGetMeta.mockResolvedValueOnce({ meta: null });
    const res = await metaRoute(url("/meta/series/x.json"), "key", env);
    expect(await res!.json()).toEqual({ meta: null });
    expect(mockedIndexMeta).not.toHaveBeenCalled();
    const kv = env.STREAM_CACHE as unknown as ReturnType<typeof createFakeKV>;
    expect(kv.ttls.get("meta:v3:x")).toBe(10 * 60);
  });

  it("sirve de caché sin llamar a getMeta", async () => {
    const { env } = envWithKv();
    const kv = env.STREAM_CACHE as unknown as ReturnType<typeof createFakeKV>;
    kv.store.set("meta:v3:x", JSON.stringify({ meta: { id: "x" } }));
    const res = await metaRoute(url("/meta/series/x.json"), "key", env);
    expect(await res!.json()).toEqual({ meta: { id: "x" } });
    expect(mockedGetMeta).not.toHaveBeenCalled();
  });

  it("fail-soft si getMeta lanza", async () => {
    const { env } = envWithKv();
    mockedGetMeta.mockRejectedValueOnce(new Error("boom"));
    const res = await metaRoute(url("/meta/series/x.json"), "key", env);
    expect(await res!.json()).toEqual({ meta: null, error: "Error: boom" });
  });
});

describe("streamRoute", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("devuelve null si el path no es /stream", async () => {
    const { env } = envWithKv();
    expect(await streamRoute(url("/catalog/series/x.json"), env)).toBeNull();
  });

  it("filtra decoys, omite proveedores vacíos y cachea si hay streams reales", async () => {
    const { env } = envWithKv();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input).includes("segment.ts") ? new Response("segment", { status: 206, headers: { "Content-Type": "video/mp2t" } }) : new Response("#EXTM3U\n#EXTINF:4,\nsegment.ts", { status: 200, headers: { "Content-Type": "application/vnd.apple.mpegurl" } })));
    mockedGetStreams.mockResolvedValueOnce({
      streams: [
        { url: "https://cdn.example/real.m3u8", name: "Real", title: "▶ Provider [1080p · Audio: Spanish]" },
        { externalUrl: "https://test-videos.co.uk/decoy.mp4", name: "Decoy" },
      ],
      sources: [
        { prefix: "a", label: "A", siteUrl: "https://a", count: 1, ok: true },
        { prefix: "b", label: "B", siteUrl: "https://b", count: 0, ok: true },
      ],
    });
    const res = await streamRoute(
      url("/stream/series/dlat%3Afoo-1x1.json"),
      env
    );
    const payload = (await res!.json()) as any;
    expect(mockedGetStreams).toHaveBeenCalledWith("dlat:foo-1x1", env);
    expect(payload.streams).toEqual([
      { url: "https://cdn.example/real.m3u8", name: "Real", title: "▶ Provider" },
    ]);
    const kv = env.STREAM_CACHE as unknown as ReturnType<typeof createFakeKV>;
    expect(kv.store.has("stream:v57:dlat:foo-1x1")).toBe(true);
    expect(kv.ttls.get("stream:v57:dlat:foo-1x1")).toBe(120);
    vi.unstubAllGlobals();
  });

  it("does not add quality or language labels to stream names", async () => {
    const { env } = envWithKv();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("ftyp", { status: 206, headers: { "Content-Type": "video/mp4", "Content-Range": "bytes 0-3/100" } })));
    mockedGetStreams.mockResolvedValueOnce({
      streams: [{ url: "https://cdn.example/video.mp4", name: "OneTouch", title: "▶ OneTouch [720p] [Audio: Spanish]" }],
      sources: [],
    });
    const res = await streamRoute(url("/stream/series/onetouch%3Afoo.json"), env);
    const payload = (await res!.json()) as any;
    expect(payload.streams[0].name).toBe("OneTouch");
    expect(payload.streams[0].title).toBe("▶ OneTouch");
    vi.unstubAllGlobals();
  });

  it("omits HLS relays that return an error or an HTML player page", async () => {
    const { env } = envWithKv();
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes("good.m3u8")) return new Response("#EXTM3U\n#EXTINF:4,\nsegment.ts", { status: 200, headers: { "Content-Type": "application/vnd.apple.mpegurl" } });
      if (String(input).includes("segment.ts")) return new Response("segment", { status: 206, headers: { "Content-Type": "video/mp2t" } });
      return new Response("<html>player shell</html>", { status: 200, headers: { "Content-Type": "text/html" } });
    }));
    mockedGetStreams.mockResolvedValueOnce({ streams: [{ url: "https://cdn.example/good.m3u8", name: "Good" }, { url: "https://cdn.example/bad.m3u8", name: "Bad" }], sources: [] });
    try {
      const res = await streamRoute(url("/stream/series/dlat%3Aprobe.json"), env);
      const payload: any = await res!.json();
      expect(payload.streams.map((stream: any) => stream.name)).toEqual(["Good"]);
    } finally { vi.unstubAllGlobals(); }
  });
  it("sin streams reales devuelve una lista vacía y no cachea", async () => {
    const { env } = envWithKv();
    mockedGetStreams.mockResolvedValueOnce({
      streams: [],
      sources: [
        { prefix: "b", label: "B", siteUrl: "https://b", count: 0, ok: false },
      ],
    });
    const res = await streamRoute(url("/stream/series/x.json"), env);
    const payload = (await res!.json()) as any;
    expect(payload.streams).toEqual([]);
    expect(payload.error).toBeUndefined();
    const kv = env.STREAM_CACHE as unknown as ReturnType<typeof createFakeKV>;
    expect(kv.store.size).toBe(0);
  });

  it("sirve de caché sin llamar a getStreams", async () => {
    const { env } = envWithKv();
    const kv = env.STREAM_CACHE as unknown as ReturnType<typeof createFakeKV>;
    kv.store.set("stream:v57:x", JSON.stringify({ streams: [{ url: "u" }] }));
    const res = await streamRoute(url("/stream/series/x.json"), env);
    expect(await res!.json()).toEqual({ streams: [{ url: "u" }] });
    expect(mockedGetStreams).not.toHaveBeenCalled();
  });

  it("fail-soft si getStreams lanza", async () => {
    const { env } = envWithKv();
    mockedGetStreams.mockRejectedValueOnce(new Error("boom"));
    const res = await streamRoute(url("/stream/series/x.json"), env);
    expect(await res!.json()).toEqual({ streams: [] });
  });
});