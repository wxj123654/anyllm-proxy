/**
 * SSE parsing and transformation utilities.
 *
 * Phase 3: enables the Forwarder to run each upstream SSE event through
 * a ProtocolAdapter's transformSseChunk() before emitting it downstream,
 * without buffering the whole stream.
 *
 * The pipeline: upstream bytes → SSE line buffer → parsed events →
 * adapter transform → re-serialised SSE → downstream response.
 */

import type { SseEvent, SseTransformResult } from "../core/protocol/types.js";

/**
 * Incremental SSE parser. Feed it chunks of text; it emits complete
 * SseEvent objects (terminated by a blank line). Handles multi-line
 * data fields and preserves event names.
 */
export class SseParser {
  private buffer = "";
  private currentEvent: string | undefined;
  private currentData: string[] = [];

  /**
   * Feed a text chunk. Returns zero or more complete events.
   */
  feed(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const events: SseEvent[] = [];

    while (true) {
      const lineEnd = this.buffer.indexOf("\n");
      if (lineEnd === -1) break;

      const line = this.buffer.slice(0, lineEnd).replace(/\r$/, "");
      this.buffer = this.buffer.slice(lineEnd + 1);

      if (line === "") {
        // Blank line = event delimiter.
        if (this.currentData.length > 0 || this.currentEvent !== undefined) {
          events.push({
            event: this.currentEvent,
            data: this.currentData.join("\n"),
          });
        }
        this.currentEvent = undefined;
        this.currentData = [];
        continue;
      }

      if (line.startsWith(":")) continue; // comment

      const colonIdx = line.indexOf(":");
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
      // Per spec: skip one space after colon if present.
      let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
      if (value.startsWith(" ")) value = value.slice(1);

      if (field === "event") {
        this.currentEvent = value;
      } else if (field === "data") {
        this.currentData.push(value);
      }
      // id / retry fields are ignored — not needed for proxy forwarding.
    }

    return events;
  }

  /** Flush any remaining buffered data as a final event. */
  flush(): SseEvent[] {
    if (this.currentData.length > 0 || this.currentEvent !== undefined) {
      const event = {
        event: this.currentEvent,
        data: this.currentData.join("\n"),
      };
      this.currentEvent = undefined;
      this.currentData = [];
      return [event];
    }
    return [];
  }
}

/**
 * Serialise an SSE event back to wire format.
 */
export function formatSseEvent(event: SseEvent): string {
  let out = "";
  if (event.event) {
    out += `event: ${event.event}\n`;
  }
  // Data may contain newlines — each line gets its own "data:" prefix.
  for (const line of event.data.split("\n")) {
    out += `data: ${line}\n`;
  }
  out += "\n";
  return out;
}

/**
 * Transform a SseTransformResult into wire-format SSE string.
 */
export function formatTransformResult(result: SseTransformResult): string {
  return result.events.map(formatSseEvent).join("");
}
