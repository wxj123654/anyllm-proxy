/**
 * Vision / multimodal content normalization — a provider-agnostic intermediate
 * representation shared across protocol adapters.
 *
 * Clients (ZCode etc.) speak the OpenAI chat-completions content shape:
 *   content: string | Array<{ type: "text" | "image_url" | ... }>
 * where an image part is `{ type:"image_url", image_url: { url, detail? } }`
 * (or, less commonly, `image_url` as a bare string).
 *
 * Each adapter converts these NormalizedParts into its own wire format, e.g.
 * Responses API `input_image` or Anthropic `image` blocks. Centralising the
 * messy OpenAI-shape parsing here keeps adapters thin and the edge cases
 * (image_url as string vs object, unsupported audio/file parts) covered once.
 */

/** Text or image, in a provider-neutral shape. */
export type NormalizedPart =
  | { type: "text"; text: string }
  | { type: "image"; url: string; detail?: string };

/**
 * Parse OpenAI chat-completions `content` into normalized parts.
 *
 * - string content            → single text part
 * - array of content parts    → text + image parts; unsupported parts
 *   (audio, file, unknown) are silently dropped (matches upstream behavior)
 * - empty / unparseable       → `[]`
 */
export function normalizeContent(content: string | unknown[] | undefined): NormalizedPart[] {
  if (typeof content === "string") {
    return content ? [{ type: "text", text: content }] : [];
  }
  if (!Array.isArray(content)) return [];

  const parts: NormalizedPart[] = [];
  for (const raw of content) {
    if (typeof raw !== "object" || raw === null) continue;
    const part = raw as Record<string, unknown>;

    if (part.type === "text" && typeof part.text === "string") {
      parts.push({ type: "text", text: part.text });
      continue;
    }

    if (part.type === "image_url") {
      const iu = part.image_url;
      // image_url may be a bare string or { url, detail? }.
      const url =
        typeof iu === "string"
          ? iu
          : isRecord(iu) && typeof iu.url === "string"
            ? iu.url
            : undefined;
      if (!url) continue;
      const detail = isRecord(iu) && typeof iu.detail === "string" ? iu.detail : undefined;
      parts.push({ type: "image", url, ...(detail ? { detail } : {}) });
      continue;
    }

    // Unsupported part types (input_audio, file, …) are ignored.
  }
  return parts;
}

/** Flatten normalized parts to plain text (text parts concatenated, images dropped). */
export function partsToText(parts: NormalizedPart[]): string {
  return parts.filter((p) => p.type === "text").map((p) => (p.type === "text" ? p.text : "")).join("");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}
