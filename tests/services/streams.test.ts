import { describe, expect, it } from "vitest";
import { makeStreamDeduper } from "../../src/lib/streams";

describe("makeStreamDeduper", () => {
  it("deduplicates equivalent stream URLs", () => {
    const { add, streams } = makeStreamDeduper();
    add({ url: "https://cdn.example/episode.m3u8", name: "Provider A" });
    add({ url: "https://cdn.example/episode.m3u8", name: "Provider B" });
    expect(streams).toHaveLength(1);
  });
});
