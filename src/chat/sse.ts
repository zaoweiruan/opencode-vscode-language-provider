import { ChatRequestError } from "./types";

export type ChatStreamEvent =
  | { kind: "text"; value: string }
  | { kind: "toolCall"; callId: string; name: string; input: object };

interface PendingToolCall {
  id?: string;
  name?: string;
  arguments: string;
}

interface ParserState {
  finished: boolean;
  done: boolean;
  readonly calls: Map<number, PendingToolCall>;
  readonly order: number[];
}

function malformed(message: string): never {
  throw new ChatRequestError("malformedResponse", message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function consumeDataEvent(data: string, state: ParserState): ChatStreamEvent[] {
  if (state.done) {
    return malformed("Stream sent data after [DONE]");
  }
  if (data.trim() === "[DONE]") {
    if (!state.finished) {
      return malformed("Stream sent [DONE] before a completion finish reason");
    }
    state.done = true;
    return [];
  }

  let payload: unknown;
  try {
    payload = JSON.parse(data);
  } catch {
    return malformed("Stream event data is not valid JSON");
  }
  if (!isRecord(payload)) {
    return malformed("Stream event payload is not an object");
  }

  const choices = payload.choices;
  if (!Array.isArray(choices)) {
    return malformed("Stream event is missing choices");
  }
  if (choices.length === 0) {
    // Usage-only and keepalive chunks legitimately carry an empty choices array.
    return [];
  }

  const events: ChatStreamEvent[] = [];
  for (const rawChoice of choices) {
    if (!isRecord(rawChoice)) {
      return malformed("Stream choice is not an object");
    }

    const rawDelta = rawChoice.delta;
    if (rawDelta !== undefined && rawDelta !== null && !isRecord(rawDelta)) {
      return malformed("Stream choice delta is not an object");
    }
    const deltaValue: Record<string, unknown> = isRecord(rawDelta) ? rawDelta : {};

    const content = deltaValue.content;
    if (content !== undefined && content !== null) {
      if (typeof content !== "string") {
        return malformed("Stream text content must be a string");
      }
      if (state.finished) {
        return malformed("Stream sent content after completion");
      }
      if (content.length > 0) {
        events.push({ kind: "text", value: content });
      }
    }

    const toolCalls = deltaValue.tool_calls;
    if (toolCalls !== undefined && toolCalls !== null) {
      if (state.finished) {
        return malformed("Stream sent tool-call deltas after completion");
      }
      if (!Array.isArray(toolCalls)) {
        return malformed("Stream tool-call deltas must be an array");
      }
      for (const rawCall of toolCalls) {
        if (!isRecord(rawCall)) {
          return malformed("Stream tool-call delta is not an object");
        }
        const index = rawCall.index;
        if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
          return malformed("Stream tool-call delta is missing a valid index");
        }
        let entry = state.calls.get(index);
        if (entry === undefined) {
          entry = { arguments: "" };
          state.calls.set(index, entry);
          state.order.push(index);
        }
        if (typeof rawCall.id === "string" && rawCall.id !== "" && entry.id === undefined) {
          entry.id = rawCall.id;
        }
        const rawFunction = rawCall.function;
        if (rawFunction !== undefined && rawFunction !== null) {
          if (!isRecord(rawFunction)) {
            return malformed("Stream tool-call function delta is not an object");
          }
          if (
            typeof rawFunction.name === "string" &&
            rawFunction.name !== "" &&
            entry.name === undefined
          ) {
            entry.name = rawFunction.name;
          }
          const fragment = rawFunction.arguments;
          if (fragment !== undefined && fragment !== null) {
            if (typeof fragment !== "string") {
              return malformed("Stream tool-call argument fragments must be strings");
            }
            entry.arguments += fragment;
          }
        }
      }
    }

    const finishReason = rawChoice.finish_reason;
    if (finishReason !== undefined && finishReason !== null) {
      if (typeof finishReason !== "string" || finishReason.trim() === "") {
        return malformed("Stream finish reason must be a non-empty string");
      }
      if (state.finished) {
        return malformed("Stream sent more than one finish reason");
      }
      state.finished = true;
    }
  }

  return events;
}

function finalizeToolCalls(state: ParserState): ChatStreamEvent[] {
  const events: ChatStreamEvent[] = [];
  for (const index of state.order) {
    const call = state.calls.get(index);
    if (call === undefined || call.id === undefined || call.name === undefined) {
      return malformed("Stream tool call is missing an ID or function name");
    }
    let input: unknown;
    try {
      input = JSON.parse(call.arguments);
    } catch {
      return malformed("Stream tool-call arguments are not valid JSON");
    }
    if (!isRecord(input)) {
      return malformed("Stream tool-call arguments must be a JSON object");
    }
    events.push({ kind: "toolCall", callId: call.id, name: call.name, input });
  }
  return events;
}

function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) {
    return Promise.reject(new ChatRequestError("cancelled", "The request was cancelled"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      reject(new ChatRequestError("cancelled", "The request was cancelled"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    reader.read().then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        resolve(result);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          reject(new ChatRequestError("cancelled", "The request was cancelled"));
        } else if (error instanceof ChatRequestError) {
          reject(error);
        } else {
          reject(new ChatRequestError("malformedResponse", "Failed to read the response stream"));
        }
      },
    );
  });
}

export async function* parseChatCompletionSse(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<ChatStreamEvent> {
  if (signal.aborted) {
    throw new ChatRequestError("cancelled", "The request was cancelled");
  }

  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  const state: ParserState = { finished: false, done: false, calls: new Map(), order: [] };
  let lineBuffer = "";
  let dataLines: string[] = [];
  let completed = false;

  const processLine = (line: string): ChatStreamEvent[] => {
    if (line === "") {
      if (dataLines.length === 0) {
        return [];
      }
      const data = dataLines.join("\n");
      dataLines = [];
      return consumeDataEvent(data, state);
    }
    if (line.startsWith(":")) {
      return [];
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "data") {
      dataLines.push(value);
    }
    return [];
  };

  const drainLines = (final: boolean): ChatStreamEvent[] => {
    const events: ChatStreamEvent[] = [];
    for (;;) {
      const match = /\r\n|\n|\r/.exec(lineBuffer);
      if (match === null) {
        break;
      }
      if (match[0] === "\r" && match.index === lineBuffer.length - 1 && !final) {
        break;
      }
      const line = lineBuffer.slice(0, match.index);
      lineBuffer = lineBuffer.slice(match.index + match[0].length);
      events.push(...processLine(line));
      if (state.done) {
        return events;
      }
    }
    if (final) {
      if (lineBuffer.length > 0) {
        const line = lineBuffer;
        lineBuffer = "";
        events.push(...processLine(line));
      }
      if (!state.done) {
        events.push(...processLine(""));
      }
    }
    return events;
  };

  try {
    while (!state.done) {
      const result = await readChunk(reader, signal);
      if (result.done) {
        const tail = decoder.decode();
        if (tail.length > 0) {
          lineBuffer += tail;
        }
        for (const event of drainLines(true)) {
          if (event.kind === "text") {
            yield event;
          }
        }
        break;
      }
      if (result.value.byteLength === 0) {
        continue;
      }
      lineBuffer += decoder.decode(result.value, { stream: true });
      for (const event of drainLines(false)) {
        if (event.kind === "text") {
          yield event;
        }
      }
      if (signal.aborted) {
        throw new ChatRequestError("cancelled", "The request was cancelled");
      }
    }

    if (!state.finished) {
      return malformed("Stream ended before a completion finish reason");
    }

    if (state.done) {
      try {
        await reader.cancel();
      } catch {
        // The stream may already be closed.
      }
    }

    for (const event of finalizeToolCalls(state)) {
      yield event;
    }
    completed = true;
  } catch (error) {
    if (error instanceof ChatRequestError) {
      throw error;
    }
    if (signal.aborted) {
      throw new ChatRequestError("cancelled", "The request was cancelled");
    }
    throw new ChatRequestError("malformedResponse", "Failed to read the response stream");
  } finally {
    if (!completed) {
      try {
        await reader.cancel();
      } catch {
        // The stream may already be errored or closed.
      }
    }
    try {
      reader.releaseLock();
    } catch {
      // A pending read can keep the lock; the reader is discarded with the request.
    }
  }
}
