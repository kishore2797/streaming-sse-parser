import assert from "node:assert/strict";
import test from "node:test";

import { SseParser, assembleLlmStream, parseSseStream } from "../src/index.mjs";

test("SseParser handles 1-byte split multi-byte UTF-8, BOM, and all line endings including split CRLF", () => {
  const parser = new SseParser();
  const payload = "\ufeff: keepalive comment\r\nevent: update\r\nid: evt-1\rretry: 2500\r\ndata: line one 🚀\ndata: line two 中文\n\n";
  const bytes = new TextEncoder().encode(payload);

  // Feed 1 byte at a time so BOM, 4-byte emoji, 3-byte CJK, and \r\n are all split across chunk boundaries
  const all = [];
  for (let i = 0; i < bytes.length; i += 1) {
    all.push(...parser.feed(bytes.subarray(i, i + 1)));
  }
  all.push(...parser.end());

  assert.equal(all.length, 1);
  assert.deepEqual(all[0], {
    event: "update",
    data: "line one 🚀\nline two 中文",
    id: "evt-1",
    retry: 2500,
  });
  assert.equal(parser.getLastEventId(), "evt-1");
  assert.equal(parser.getRetryMs(), 2500);
  assert.deepEqual(parser.buildReconnectHeaders({ authorization: "Bearer tok" }), {
    authorization: "Bearer tok",
    "Last-Event-ID": "evt-1",
  });
});

test("SseParser enforces colon space stripping, NUL id ignore, comment-only frames, and incomplete event rules", () => {
  const parser = new SseParser();
  const raw = [
    ": just a comment",
    "",
    "data:  two leading spaces",
    "id: bad\u0000id",
    "retry: not-digits",
    "",
    "data:no space after colon",
    "",
    "data: unterminated without blank line",
  ].join("\n");

  const events = [...parser.feed(raw), ...parser.end()];
  assert.equal(events.length, 2);
  assert.equal(events[0].data, " two leading spaces");
  assert.equal(events[0].id, null);
  assert.equal(events[0].retry, null);
  assert.equal(events[1].data, "no space after colon");
});

test("assembleLlmStream aggregates OpenAI text, fragmented tool calls, usage, and [DONE]", () => {
  const sseChunks = [
    'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"world!"}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"search_","arguments":"{\\"q\\":"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"docs","arguments":"\\"sse\\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":12,"completion_tokens":8}}\n\n',
    "data: [DONE]\n\n",
  ];

  const assembled = assembleLlmStream(sseChunks);
  assert.equal(assembled.provider, "openai");
  assert.equal(assembled.text, "Hello world!");
  assert.equal(assembled.finishReason, "tool_calls");
  assert.equal(assembled.done, true);
  assert.deepEqual(assembled.usage, { prompt_tokens: 12, completion_tokens: 8 });
  assert.equal(assembled.toolCalls.length, 1);
  assert.equal(assembled.toolCalls[0].name, "search_docs");
  assert.deepEqual(assembled.toolCalls[0].arguments, { q: "sse" });
  assert.deepEqual(assembled.malformedChunks, []);
});

test("assembleLlmStream aggregates Anthropic thinking, text, tool_use input_json_delta, and parseSseStream async iterable", async () => {
  const enc = new TextEncoder();
  async function* byteStream() {
    const frames = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":20}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"step 1"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Answer: "}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"tu_1","name":"get_weather","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\":\\"BLR\\"}"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":15}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join("");
    // Slice into arbitrary 17-byte chunks
    const buf = enc.encode(frames);
    for (let i = 0; i < buf.length; i += 17) {
      yield buf.subarray(i, i + 17);
    }
  }

  const events = [];
  for await (const evt of parseSseStream(byteStream())) {
    events.push(evt);
  }
  assert.equal(events.length, 7);

  const assembled = assembleLlmStream(events);
  assert.equal(assembled.provider, "anthropic");
  assert.equal(assembled.thinking, "step 1");
  assert.equal(assembled.text, "Answer: ");
  assert.equal(assembled.finishReason, "tool_use");
  assert.equal(assembled.done, true);
  assert.deepEqual(assembled.usage, { input_tokens: 20, output_tokens: 15 });
  assert.equal(assembled.toolCalls[0].name, "get_weather");
  assert.deepEqual(assembled.toolCalls[0].arguments, { city: "BLR" });
});
