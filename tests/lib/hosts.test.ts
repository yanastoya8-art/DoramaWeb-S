import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BYSE_SHAPE_RE,
  DOOD_HOSTS_RE,
  STREAMWISH_HOSTS_RE,
  denoBaseFromEnv,
  hostFromEmbed,
  normalizeLuluEmbedUrl,
} from "../../src/lib/hosts";
import type { Env } from "../../src/lib/types";

describe("hosts", () => {
  it("STREAMWISH_HOSTS_RE acepta mirrors de StreamWish y rechaza Dood", () => {
    for (const host of [
      "streamwish.to",
      "embedwish.com",
      "wishfast.net",
      "sfastwish.com",
      "swishsrv.com",
      "streamaly.com",
      "streamis.com",
      "flaswish.com",
      "lulustream.com",
      "luluvdo.com",
      "luluvido.com",
      "luluvid.com",
      "lulu.st",
      "luplaylu.com",
    ])
      expect(STREAMWISH_HOSTS_RE.test(host)).toBe(true);
    expect(STREAMWISH_HOSTS_RE.test("do7go.com")).toBe(false);
    expect(STREAMWISH_HOSTS_RE.test("playmogo.com")).toBe(false);
    expect(STREAMWISH_HOSTS_RE.test("example.com")).toBe(false);
  });

  it("preserva el hostname original de cada alias Lulu para respetar su DNS/edge", () => {
    for (const host of ["luluvdo.com", "luluvido.com", "luluvid.com", "lulustream.com", "lulu.st"]) {
      expect(normalizeLuluEmbedUrl("https://www." + host + "/e/abc123"))
        .toBe("https://www." + host + "/e/abc123");
    }
    expect(normalizeLuluEmbedUrl("https://luplaylu.com/e/abc123"))
      .toBe("https://luplaylu.com/e/abc123");
    expect(normalizeLuluEmbedUrl("not-a-url")).toBe("not-a-url");
  });

  it("DOOD_HOSTS_RE acepta la familia Dood", () => {
    for (const host of [
      "do7go.com",
      "playmogo.com",
      "dood.la",
      "ds2play.com",
      "dsvplay.com",
    ])
      expect(DOOD_HOSTS_RE.test(host)).toBe(true);
    expect(DOOD_HOSTS_RE.test("streamwish.to")).toBe(false);
  });

  it("BYSE_SHAPE_RE solo acepta el host Byse confirmado", () => {
    expect(BYSE_SHAPE_RE.test("https://bysevepoin.com/e/abc123")).toBe(true);
    expect(BYSE_SHAPE_RE.test("https://www.bysevepoin.com/e/abc-123-456")).toBe(true);
    expect(BYSE_SHAPE_RE.test("https://bysefujedu.com/e/qlmtwy4z1c7u")).toBe(true);
    expect(BYSE_SHAPE_RE.test("https://player.example/e/abc123")).toBe(false);
    expect(BYSE_SHAPE_RE.test("https://uqload.is/e/abc123")).toBe(false);
    expect(BYSE_SHAPE_RE.test("https://x.com/e/abc12")).toBe(false);
    expect(BYSE_SHAPE_RE.test("https://x.com/e/abcdefghij12345678901")).toBe(
      false
    );
    expect(BYSE_SHAPE_RE.test("https://x.com/watch/abc123")).toBe(false);
  });

  it("hostFromEmbed extrae el host plano con fallback", () => {
    expect(hostFromEmbed("https://www.streamwish.to/e/abc")).toBe("streamwish");
    expect(hostFromEmbed("https://player.example/e/x")).toBe("player");
    expect(hostFromEmbed("no-es-url")).toBe("host");
    expect(hostFromEmbed("no-es-url", "desconocido")).toBe("desconocido");
  });

  it("denoBaseFromEnv quita /fetch y slash final", () => {
    const env = (url: string) =>
      ({ FETCH_PROXY_URL: url } as unknown as Env);
    expect(denoBaseFromEnv(env("https://foo.deno.dev/fetch"))).toBe(
      "https://foo.deno.dev"
    );
    expect(denoBaseFromEnv(env("https://foo.deno.dev/fetch/"))).toBe(
      "https://foo.deno.dev"
    );
    expect(denoBaseFromEnv({} as Env)).toBe("");
    expect(denoBaseFromEnv(undefined)).toBe("");
  });

  it("la allowlist de /streamwish en deno/fetch.ts está sincronizada", () => {
    const deno = readFileSync(
      new URL("../../deno/fetch.ts", import.meta.url),
      "utf8"
    );
    const m = deno.match(/ok = \/(streamwish[^/]+)\/i/);
    expect(m).not.toBeNull();
    expect(m!.length).toBeGreaterThan(1);
    expect(m![1]).toBe(STREAMWISH_HOSTS_RE.source);
  });
});