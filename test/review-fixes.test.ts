import { describe, expect, test } from "bun:test";
import type {
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider";
import type { HarnessEvent } from "../src/contract/index.js";
import {
  HEADERS,
  LiveSession,
  MuseHarnessAdapter,
  MuseHarnessSession,
  MuseLanguageModel,
  MuseSessionRegistry,
  StreamConverter,
  toToolResult,
  type SessionHost,
} from "../src/index.js";

function fakeHost(): SessionHost {
  return {
    connection: {
      mintCommandId: () => "cmd-review",
      command: async () => ({}),
    },
    registerSink: () => {},
    unregisterSink: () => {},
  };
}

function fakeController(): {
  parts: LanguageModelV3StreamPart[];
  controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>;
  closed: () => boolean;
} {
  const parts: LanguageModelV3StreamPart[] = [];
  let closed = false;
  return {
    parts,
    controller: {
      enqueue: (part: LanguageModelV3StreamPart) => {
        parts.push(part);
      },
      close: () => {
        closed = true;
      },
    } as unknown as ReadableStreamDefaultController<LanguageModelV3StreamPart>,
    closed: () => closed,
  };
}

describe("review fixes: toToolResult fallback", () => {
  test("unknown shapes stay readable instead of [object Object]", () => {
    const result = toToolResult({
      toolCallId: "tc1",
      toolName: "weird",
      output: { type: "mystery", value: { a: 1 } },
    });
    expect(result.content).toEqual([
      { type: "text", text: JSON.stringify({ type: "mystery", value: { a: 1 } }) },
    ]);
  });

  test("undefined output becomes empty text, not the literal", () => {
    const result = toToolResult({
      toolCallId: "tc2",
      toolName: "void",
      output: undefined,
    });
    expect(result.content).toEqual([{ type: "text", text: "" }]);
  });
});

describe("review fixes: converter completed without delta", () => {
  test("assistant text survives a completed message with no preceding delta", () => {
    const converter = new StreamConverter();
    const parts = converter.convert({
      type: "message.completed",
      message: {
        id: "m1",
        role: "assistant",
        content: [{ type: "text", text: "cached answer" }],
      },
    } as unknown as HarnessEvent);
    expect(parts.map((part) => part.type)).toEqual(["text-start", "text-delta", "text-end"]);
  });

  test("the normal delta flow still emits one balanced block", () => {
    const converter = new StreamConverter();
    const first = converter.convert({
      type: "message.delta",
      messageId: "m1",
      text: "hi",
    } as unknown as HarnessEvent);
    const second = converter.convert({
      type: "message.completed",
      message: { id: "m1", role: "assistant", content: [{ type: "text", text: "hi" }] },
    } as unknown as HarnessEvent);
    expect([...first, ...second].map((part) => part.type)).toEqual([
      "text-start",
      "text-delta",
      "text-end",
    ]);
  });
});

describe("review fixes: session lifecycle", () => {
  test("subscribing after close ends instead of hanging", async () => {
    const session = MuseHarnessSession.fromNativeSession(
      fakeHost(),
      { sessionId: "oc", cwd: "/tmp" },
      "native",
    );
    await session.close();
    const iterator = session.subscribe()[Symbol.asyncIterator]();
    const next = await iterator.next();
    expect(next.done).toBe(true);
  });

  test("closing a session settles an attached stream", async () => {
    const session = MuseHarnessSession.fromNativeSession(
      fakeHost(),
      { sessionId: "oc", cwd: "/tmp" },
      "native",
    );
    const live = new LiveSession("oc", session);
    const step = fakeController();
    // A running turn keeps the step open, so the reader is still pending.
    live.setActiveTurn(true, "t1");
    live.attach(step.controller);
    expect(step.closed()).toBe(false);
    await live.close();
    expect(step.parts.some((part) => part.type === "error")).toBe(true);
    expect(step.parts.some((part) => part.type === "finish")).toBe(true);
    expect(step.closed()).toBe(true);
  });
});

describe("review fixes: registry ownership", () => {
  function delayAdapter(open: (input: Record<string, unknown>) => Promise<MuseHarnessSession>) {
    let calls = 0;
    const adapter = {
      listModels: async () => [],
      openSession: async (input: Record<string, unknown>) => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return open(input);
      },
    } as unknown as MuseHarnessAdapter;
    return { adapter, calls: () => calls };
  }

  test("concurrent opens for one id share a single native session", async () => {
    const { adapter, calls } = delayAdapter(async (input) =>
      MuseHarnessSession.fromNativeSession(
        fakeHost(),
        { sessionId: input.sessionId as string, cwd: input.cwd as string },
        "native-shared",
      ),
    );
    const registry = new MuseSessionRegistry(adapter);
    const [first, second] = await Promise.all([
      registry.get("oc-same", "/tmp"),
      registry.get("oc-same", "/tmp"),
    ]);
    try {
      expect(calls()).toBe(1);
      expect(second).toBe(first);
    } finally {
      await registry.close("oc-same");
    }
  });

  test("each session lists its own request tools", async () => {
    const bridges: Array<{ listTools: () => unknown }> = [];
    const adapter = {
      listModels: async () => [],
      openSession: async (input: Record<string, unknown>) => {
        bridges.push(
          (input.toolBridge ?? { listTools: () => [] }) as { listTools: () => unknown },
        );
        return MuseHarnessSession.fromNativeSession(
          fakeHost(),
          { sessionId: input.sessionId as string, cwd: input.cwd as string },
          `native-${input.sessionId}`,
        );
      },
    } as unknown as MuseHarnessAdapter;
    const registry = new MuseSessionRegistry(adapter);
    const defsA = [{ name: "aaa", inputSchema: { type: "object" } }];
    const defsB = [{ name: "bbb", inputSchema: { type: "object" } }];
    await registry.get("oc-a", "/tmp", undefined, undefined, defsA);
    await registry.get("oc-b", "/tmp", undefined, undefined, defsB);
    try {
      const namesA = (
        (await bridges[0]?.listTools()) as Array<{ name: string }>
      ).map((tool) => tool.name);
      const namesB = (
        (await bridges[1]?.listTools()) as Array<{ name: string }>
      ).map((tool) => tool.name);
      expect(namesA).toEqual(["aaa"]);
      expect(namesB).toEqual(["bbb"]);
    } finally {
      await registry.close("oc-a");
      await registry.close("oc-b");
    }
  });

  test("tool-call ids keep rising across reseeds", async () => {
    const bridges: Array<{
      callTool: (call: { id: string; name: string; input: Record<string, unknown> }) => Promise<unknown>;
    }> = [];
    const adapter = {
      listModels: async () => [],
      openSession: async (input: Record<string, unknown>) => {
        bridges.push(
          input.toolBridge as {
            callTool: (call: {
              id: string;
              name: string;
              input: Record<string, unknown>;
            }) => Promise<unknown>;
          },
        );
        return MuseHarnessSession.fromNativeSession(
          fakeHost(),
          { sessionId: input.sessionId as string, cwd: input.cwd as string },
          `native-${input.sessionId}-${bridges.length}`,
        );
      },
    } as unknown as MuseHarnessAdapter;
    const registry = new MuseSessionRegistry(adapter);
    const first = await registry.get("oc-seq", "/tmp");
    const parkedFirst = bridges[0]?.callTool({ id: "host-1", name: "lookup", input: {} });
    void parkedFirst?.catch(() => undefined);
    const idFirst = [...first.pending.keys()][0];
    await registry.close("oc-seq");
    const second = await registry.get("oc-seq", "/tmp");
    const parkedSecond = bridges[1]?.callTool({ id: "host-2", name: "lookup", input: {} });
    void parkedSecond?.catch(() => undefined);
    const idSecond = [...second.pending.keys()][0];
    await registry.close("oc-seq");
    expect(idFirst).toMatch(/^muse_tool_\d+$/);
    expect(idSecond).toMatch(/^muse_tool_\d+$/);
    expect(idSecond).not.toBe(idFirst);
  });
});

describe("review fixes: utility turns", () => {
  function compactionRequest(prompt: unknown[]) {
    return {
      prompt,
      tools: [],
      headers: {
        [HEADERS.kind]: "compaction",
        [HEADERS.directory]: "/tmp",
      },
    } as unknown as LanguageModelV3CallOptions;
  }

  async function drain(stream: ReadableStream<LanguageModelV3StreamPart>): Promise<void> {
    const reader = stream.getReader();
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) return;
      }
    } finally {
      reader.releaseLock();
    }
  }

  test("compaction content keeps assistant work, not just user text", async () => {
    let seen: Array<{ type: string; text: string }> | undefined;
    const registry = {
      setTools: () => {},
      runOnce: async (
        _directory: string,
        content: Array<{ type: "text"; text: string }>,
      ) => {
        seen = content;
        return { text: "summary", usage: {} };
      },
    };
    const model = new MuseLanguageModel(
      "muse-spark-1.3",
      {},
      registry as unknown as MuseSessionRegistry,
      "muse",
    );
    const result = await model.doStream(
      compactionRequest([
        { role: "system", content: "sys" },
        { role: "user", content: [{ type: "text", text: "do the thing" }] },
        { role: "assistant", content: [{ type: "text", text: "did the thing" }] },
      ]),
    );
    await drain(result.stream);
    const joined = (seen ?? []).map((part) => part.text).join("\n");
    expect(joined).toContain("do the thing");
    expect(joined).toContain("did the thing");
  });

  test("cancelling a utility stream aborts the one-off turn", async () => {
    let aborted = false;
    const registry = {
      setTools: () => {},
      runOnce: async (_directory: string, _content: unknown, signal?: AbortSignal) =>
        new Promise<{ text: string; usage: Record<string, never> }>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        }),
    };
    const model = new MuseLanguageModel(
      "muse-spark-1.3",
      {},
      registry as unknown as MuseSessionRegistry,
      "muse",
    );
    const result = await model.doStream(compactionRequest([]));
    const reader = result.stream.getReader();
    await reader.read();
    await reader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(aborted).toBe(true);
  });
});
