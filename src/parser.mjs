/**
 * Spec-compliant incremental Server-Sent Events (SSE) parser.
 *
 * Handles:
 * - Multi-byte UTF-8 sequences split across arbitrary byte chunks
 * - CRLF (\r\n), LF (\n), and CR (\r) line endings, including \r|\n split across chunk boundaries
 * - Optional leading UTF-8 BOM
 * - Comments (: ...), multi-line data:, event:, id: (ignoring NUL), retry: (digits only)
 * - Last-Event-ID reconnection header generation
 */

export class SseParser {
  constructor({ onEvent = null } = {}) {
    this.onEvent = onEvent;
    this.decoder = new TextDecoder("utf-8");
    this.started = false;
    this.lineBuffer = "";
    this.pendingCR = false;

    this.eventType = "";
    this.dataLines = [];
    this.hasData = false;
    this.lastEventId = "";
    this.pendingId = null;
    this.retryMs = null;
    this.events = [];
  }

  feed(chunk) {
    if (chunk === null || chunk === undefined) return [];
    const text =
      typeof chunk === "string"
        ? chunk
        : this.decoder.decode(chunk, { stream: true });

    const emitted = [];
    let s = text;
    if (!this.started && s.length > 0) {
      this.started = true;
      if (s.startsWith("\ufeff")) {
        s = s.slice(1);
      }
    }

    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i];
      if (this.pendingCR) {
        this.pendingCR = false;
        if (ch === "\n") {
          continue;
        }
      }
      if (ch === "\r") {
        this.pendingCR = true;
        this.#processLine(this.lineBuffer, emitted);
        this.lineBuffer = "";
      } else if (ch === "\n") {
        this.#processLine(this.lineBuffer, emitted);
        this.lineBuffer = "";
      } else {
        this.lineBuffer += ch;
      }
    }

    return emitted;
  }

  end({ flushIncomplete = false } = {}) {
    const emitted = [];
    const tail = this.decoder.decode();
    if (tail) {
      emitted.push(...this.feed(tail));
    }
    if (flushIncomplete) {
      if (this.lineBuffer.length > 0) {
        this.#processLine(this.lineBuffer, emitted);
        this.lineBuffer = "";
      }
      this.#dispatch(emitted);
    }
    this.pendingCR = false;
    return emitted;
  }

  #processLine(line, emitted) {
    if (line === "") {
      this.#dispatch(emitted);
      return;
    }
    if (line.startsWith(":")) {
      // SSE comment line; ignored
      return;
    }

    const colonIdx = line.indexOf(":");
    let field;
    let value;
    if (colonIdx === -1) {
      field = line;
      value = "";
    } else {
      field = line.slice(0, colonIdx);
      value = line.slice(colonIdx + 1);
      if (value.startsWith(" ")) {
        value = value.slice(1);
      }
    }

    if (field === "event") {
      this.eventType = value;
    } else if (field === "data") {
      this.dataLines.push(value);
      this.hasData = true;
    } else if (field === "id") {
      if (!value.includes("\u0000")) {
        this.pendingId = value;
      }
    } else if (field === "retry") {
      if (/^[0-9]+$/.test(value)) {
        this.retryMs = Number(value);
      }
    }
  }

  #dispatch(emitted) {
    if (this.pendingId !== null) {
      this.lastEventId = this.pendingId;
      this.pendingId = null;
    }

    if (!this.hasData) {
      this.eventType = "";
      return;
    }

    const evt = {
      event: this.eventType || "message",
      data: this.dataLines.join("\n"),
      id: this.lastEventId || null,
      retry: this.retryMs,
    };

    this.eventType = "";
    this.dataLines = [];
    this.hasData = false;

    this.events.push(evt);
    emitted.push(evt);
    if (typeof this.onEvent === "function") {
      this.onEvent(evt);
    }
  }

  getLastEventId() {
    return this.lastEventId;
  }

  getRetryMs() {
    return this.retryMs;
  }

  buildReconnectHeaders(extraHeaders = {}) {
    return {
      ...extraHeaders,
      ...(this.lastEventId ? { "Last-Event-ID": this.lastEventId } : {}),
    };
  }
}

export async function* parseSseStream(iterable) {
  const parser = new SseParser();
  for await (const chunk of iterable) {
    for (const evt of parser.feed(chunk)) {
      yield evt;
    }
  }
  for (const evt of parser.end()) {
    yield evt;
  }
}
