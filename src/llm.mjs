import { SseParser } from "./parser.mjs";

export function createLlmStreamAssembler({ provider = "auto" } = {}) {
  let detectedProvider = provider === "auto" ? null : provider;
  let text = "";
  let thinking = "";
  let finishReason = null;
  let usage = null;
  let done = false;
  const toolCallsByIndex = new Map();
  const malformedChunks = [];

  function ensureToolCall(index) {
    let entry = toolCallsByIndex.get(index);
    if (!entry) {
      entry = { index, id: null, type: "function", name: "", argumentsText: "" };
      toolCallsByIndex.set(index, entry);
    }
    return entry;
  }

  function handleOpenAi(payload) {
    detectedProvider = detectedProvider || "openai";
    if (payload.usage) {
      usage = payload.usage;
    }
    const choice = payload.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) {
      finishReason = choice.finish_reason;
    }
    const delta = choice.delta || {};
    if (typeof delta.content === "string") {
      text += delta.content;
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const entry = ensureToolCall(tc.index ?? 0);
        if (tc.id) entry.id = tc.id;
        if (tc.type) entry.type = tc.type;
        if (tc.function?.name) entry.name += tc.function.name;
        if (typeof tc.function?.arguments === "string") {
          entry.argumentsText += tc.function.arguments;
        }
      }
    }
  }

  function handleAnthropic(evtName, payload) {
    detectedProvider = detectedProvider || "anthropic";
    const type = payload.type || evtName;
    if (type === "message_start" && payload.message?.usage) {
      usage = { ...(usage || {}), ...payload.message.usage };
    } else if (type === "content_block_start") {
      const block = payload.content_block;
      if (block?.type === "tool_use") {
        const entry = ensureToolCall(payload.index ?? 0);
        if (block.id) entry.id = block.id;
        if (block.name) entry.name = block.name;
        if (block.input && Object.keys(block.input).length > 0) {
          entry.argumentsText = JSON.stringify(block.input);
        }
      }
    } else if (type === "content_block_delta") {
      const delta = payload.delta || {};
      if (delta.type === "text_delta" && typeof delta.text === "string") {
        text += delta.text;
      } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
        thinking += delta.thinking;
      } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
        const entry = ensureToolCall(payload.index ?? 0);
        entry.argumentsText += delta.partial_json;
      }
    } else if (type === "message_delta") {
      if (payload.delta?.stop_reason) {
        finishReason = payload.delta.stop_reason;
      }
      if (payload.usage) {
        usage = { ...(usage || {}), ...payload.usage };
      }
    } else if (type === "message_stop") {
      done = true;
    }
  }

  function push(sseEvent) {
    if (!sseEvent || typeof sseEvent.data !== "string") return;
    const raw = sseEvent.data.trim();
    if (raw === "[DONE]") {
      done = true;
      return;
    }
    if (!raw) return;

    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      malformedChunks.push(raw);
      return;
    }

    if (detectedProvider === "openai" || (detectedProvider === null && Array.isArray(payload.choices))) {
      handleOpenAi(payload);
    } else if (
      detectedProvider === "anthropic" ||
      (detectedProvider === null && (payload.type || sseEvent.event !== "message"))
    ) {
      handleAnthropic(sseEvent.event, payload);
    }
  }

  function finalize() {
    const toolCalls = [...toolCallsByIndex.values()]
      .sort((a, b) => a.index - b.index)
      .map((entry) => {
        let parsedArgs = null;
        if (entry.argumentsText) {
          try {
            parsedArgs = JSON.parse(entry.argumentsText);
          } catch {
            parsedArgs = null;
          }
        }
        return {
          index: entry.index,
          id: entry.id,
          type: entry.type,
          name: entry.name,
          argumentsText: entry.argumentsText,
          arguments: parsedArgs,
        };
      });

    return {
      provider: detectedProvider || "unknown",
      text,
      thinking,
      toolCalls,
      finishReason,
      usage,
      done,
      malformedChunks,
    };
  }

  return { push, finalize };
}

export function assembleLlmStream(chunksOrEvents, { provider = "auto" } = {}) {
  const assembler = createLlmStreamAssembler({ provider });
  const parser = new SseParser();

  for (const item of chunksOrEvents) {
    if (typeof item === "string" || item instanceof Uint8Array) {
      for (const evt of parser.feed(item)) {
        assembler.push(evt);
      }
    } else if (item && typeof item === "object" && "data" in item) {
      assembler.push(item);
    }
  }

  for (const evt of parser.end()) {
    assembler.push(evt);
  }

  return assembler.finalize();
}
