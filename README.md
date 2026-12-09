# streaming-sse-parser

[![CI](https://github.com/kishore2797/streaming-sse-parser/actions/workflows/ci.yml/badge.svg)](https://github.com/kishore2797/streaming-sse-parser/actions/workflows/ci.yml)

Zero-dependency **Node.js 24+** spec-compliant incremental **Server-Sent Events (SSE)** parser and **OpenAI / Anthropic LLM stream delta assembler**.

---

### Architecture

```mermaid
flowchart LR
    Bytes["Arbitrary Byte / String Chunks\n(split UTF-8 · CRLF / LF / CR · BOM)"] --> Dec["Streaming TextDecoder\n(UTF-8 safe across boundaries)"]
    Dec --> FSM["SseParser Line & Field FSM\n(:comment · event · data · id · retry)"]
    FSM -->|"Blank line"| Evt["SSE Event\n{ event, data, id, retry }"]
    FSM --> Reconn["buildReconnectHeaders()\n(Last-Event-ID)"]
    Evt --> LLM["assembleLlmStream()\n(OpenAI choices + tool_calls / Anthropic deltas)"]
```

---

### Quick Start

```js
import { SseParser, assembleLlmStream, parseSseStream } from "./src/index.mjs";

const parser = new SseParser();
for (const chunk of byteChunks) {
  for (const event of parser.feed(chunk)) {
    console.log(event.event, event.data);
  }
}
parser.end();

// Reconnect with Last-Event-ID
const headers = parser.buildReconnectHeaders({ authorization: "Bearer ..." });

// Or assemble OpenAI / Anthropic SSE chunks directly:
const result = assembleLlmStream(byteChunks);
// -> { provider, text, thinking, toolCalls, finishReason, usage, done }
```

### Run Tests (offline, zero dependencies)

```bash
npm test
```

---

*Built by [Kishore K](https://kishore2797.github.io) · [GitHub](https://github.com/kishore2797) · `kishorek1127@gmail.com`*
