import { describe, expect, it } from "vitest";
import {
  DIRECTORY_SOURCES,
  SOURCES,
  sourceByPrefix,
} from "../src/registry";
import { MANIFEST } from "../src/manifest";

describe("registry y manifest", () => {
  it("prefijos y catalogId únicos y contrato completo en cada fuente", () => {
    expect(SOURCES.map((s) => s.prefix).sort()).toEqual(["dexpress", "kisskh"]);
    const prefixes = SOURCES.map((s) => s.prefix);
    expect(new Set(prefixes).size).toBe(prefixes.length);
    const catalogIds = SOURCES.map((s) => s.catalogId);
    expect(new Set(catalogIds).size).toBe(catalogIds.length);

    for (const s of SOURCES) {
      expect(s.prefix).toMatch(/^[a-z0-9]+$/);
      expect(s.label.length).toBeGreaterThan(0);
      expect(s.siteUrl).toMatch(/^https?:\/\//);
      expect(s.catalogId.length).toBeGreaterThan(0);
      for (const fn of [
        "getCatalog",
        "getMeta",
        "getStreams",
        "toEpSlug",
        "buildId",
        "isEpisodeId",
      ] as const)
        expect(typeof s[fn]).toBe("function");
      expect(sourceByPrefix(s.prefix)).toBe(s);
    }
    expect(sourceByPrefix("noexiste")).toBeUndefined();
    // Only KissKH and DoramaExpress remain active; every other source is excluded from discovery.
    expect(sourceByPrefix("kisskh")?.label).toBe("KissKH");
    expect(sourceByPrefix("dexpress")?.label).toBe("DoramaExpress");
    for (const disabled of ["dlat", "dplay", "kplay", "dflix", "tudorama", "dyt", "dsub", "yandi", "onetouch", "kissasia", "korg", "kclub", "gplay"]) expect(sourceByPrefix(disabled)).toBeUndefined();
    expect(DIRECTORY_SOURCES.some((source) => source.name === "dexpress")).toBe(true);
  });

  it("DIRECTORY_SOURCES contiene las fuentes activas con página válida", () => {
    expect(DIRECTORY_SOURCES.length).toBe(SOURCES.length);
    expect(new Set(DIRECTORY_SOURCES.map((s) => s.name)).size).toBe(
      DIRECTORY_SOURCES.length
    );
    for (const ds of DIRECTORY_SOURCES) {
      expect(ds.page).toBeGreaterThan(0);
      expect(SOURCES).toContain(ds.source);
    }
  });

  it("MANIFEST declara los catálogos y prefijos esperados", () => {
    const ids = MANIFEST.catalogs.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("alldoramas-directory");
    expect(ids).toContain("tmdb-doramas");
    expect(MANIFEST.idPrefixes).toContain("tt");
    expect(MANIFEST.idPrefixes).toContain("tmdb:");
    for (const s of SOURCES)
      expect(MANIFEST.idPrefixes).toContain(`${s.prefix}:`);
  });
});