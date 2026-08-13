import { describe, it, expect } from "vitest";
import { normalizeContent, partsToText } from "./vision.js";

describe("normalizeContent", () => {
  it("parses a plain string into a single text part", () => {
    expect(normalizeContent("hello")).toEqual([{ type: "text", text: "hello" }]);
  });

  it("returns [] for an empty string", () => {
    expect(normalizeContent("")).toEqual([]);
  });

  it("returns [] for undefined / non-array / non-string", () => {
    expect(normalizeContent(undefined)).toEqual([]);
    expect(normalizeContent(null as unknown as undefined)).toEqual([]);
    expect(normalizeContent(42 as unknown as undefined)).toEqual([]);
  });

  it("parses text parts from an array", () => {
    const parts = normalizeContent([
      { type: "text", text: "what is this?" },
      { type: "text", text: "more" },
    ]);
    expect(parts).toEqual([
      { type: "text", text: "what is this?" },
      { type: "text", text: "more" },
    ]);
  });

  it("parses image_url with object form { url, detail }", () => {
    const parts = normalizeContent([
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA", detail: "high" } },
    ]);
    expect(parts).toEqual([{ type: "image", url: "data:image/png;base64,AAAA", detail: "high" }]);
  });

  it("parses image_url with object form without detail", () => {
    const parts = normalizeContent([
      { type: "image_url", image_url: { url: "https://example.com/x.png" } },
    ]);
    expect(parts).toEqual([{ type: "image", url: "https://example.com/x.png" }]);
  });

  it("parses image_url with bare-string form", () => {
    const parts = normalizeContent([
      { type: "image_url", image_url: "https://example.com/x.png" },
    ]);
    expect(parts).toEqual([{ type: "image", url: "https://example.com/x.png" }]);
  });

  it("drops image_url parts that have no usable url", () => {
    expect(normalizeContent([{ type: "image_url", image_url: {} }])).toEqual([]);
    expect(normalizeContent([{ type: "image_url", image_url: { url: 123 } }])).toEqual([]);
  });

  it("preserves order of mixed text + image parts", () => {
    const parts = normalizeContent([
      { type: "text", text: "look:" },
      { type: "image_url", image_url: { url: "data:image/png;base64,B" } },
      { type: "text", text: "describe it" },
    ]);
    expect(parts).toEqual([
      { type: "text", text: "look:" },
      { type: "image", url: "data:image/png;base64,B" },
      { type: "text", text: "describe it" },
    ]);
  });

  it("silently drops unsupported part types (audio, file, unknown)", () => {
    expect(
      normalizeContent([
        { type: "input_audio", input_audio: { data: "x", format: "wav" } },
        { type: "file", file: { file_id: "f1" } },
        { type: "mystery" },
        { type: "text", text: "kept" },
      ]),
    ).toEqual([{ type: "text", text: "kept" }]);
  });

  it("skips non-object array entries", () => {
    expect(normalizeContent([null, "stray" as unknown, { type: "text", text: "ok" }])).toEqual([
      { type: "text", text: "ok" },
    ]);
  });
});

describe("partsToText", () => {
  it("concatenates only text parts, dropping images", () => {
    const parts = normalizeContent([
      { type: "text", text: "a" },
      { type: "image_url", image_url: { url: "u" } },
      { type: "text", text: "b" },
    ]);
    expect(partsToText(parts)).toBe("ab");
  });

  it("returns '' for image-only content", () => {
    const parts = normalizeContent([{ type: "image_url", image_url: { url: "u" } }]);
    expect(partsToText(parts)).toBe("");
  });
});
