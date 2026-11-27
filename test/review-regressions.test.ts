import { describe, expect, test } from "bun:test";
import { HEADERS, MuseHarnessAdapter, MuseHarnessSession, MuseLanguageModel, MuseSessionRegistry, fullConversationText, type SessionHost } from "../src/index.js";
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";

function host(command: SessionHost["connection"]["command"]): SessionHost {
  return { connection: { mintCommandId: () => "cmd", command }, registerSink() {}, unregisterSink() {} };
}

describe("review regressions", () => {
  test("equal-length rewritten prompt opens fresh session and seeds full text", async () => {
    const sessions: MuseHarnessSession[] = [];
    const starts: Record<string, unknown>[] = [];
    const adapter = { openSession: async (input: Record<string, unknown>) => {
      const session = MuseHarnessSession.fromNativeSession(host(async (method, params) => {
        if (method === "turn/start") { starts.push(params); return { turnId: `native-turn-${starts.length}` }; }
        return {};
      }), { sessionId: String(input.sessionId), cwd: "/tmp" }, `native-${sessions.length}`);
      sessions.push(session);
      return session;
    } } as unknown as MuseHarnessAdapter;
    const registry = new MuseSessionRegistry(adapter);
    const model = new MuseLanguageModel("model", {}, registry);
    const request = (text: string) => ({ prompt: [{ role: "user", content: [{ type: "text", text }] }], headers: { [HEADERS.session]: "s" }, tools: [] }) as unknown as LanguageModelV3CallOptions;
    const first = await model.doStream(request("old text"));
    sessions[0]!.handleNotification({ method: "turn/started", params: { turnId: "native-turn-1" } });
    sessions[0]!.handleNotification({ method: "turn/completed", params: { turnId: "native-turn-1", terminal: "completed" } });
    await new Response(first.stream as unknown as ReadableStream<Uint8Array>).body?.cancel();
    await Promise.resolve();
    await model.doStream(request("new text"));
    expect(sessions.length).toBe(2);
    expect(JSON.stringify(starts[1])).toContain("new text");
    expect(JSON.stringify(starts[1])).not.toContain("old text");
    await registry.closeAll();
  });

  test("failed first seeded start preserves full history on retry", async () => {
    const starts: Record<string, unknown>[] = [];
    let calls = 0;
    const adapter = { openSession: async (input: Record<string, unknown>) => MuseHarnessSession.fromNativeSession(host(async (method, params) => {
      if (method === "turn/start") {
        starts.push(params);
        if (++calls === 1) throw new Error("start failed");
        return { turnId: "native-turn" };
      }
      return {};
    }), { sessionId: String(input.sessionId), cwd: "/tmp" }, "native") } as unknown as MuseHarnessAdapter;
    const registry = new MuseSessionRegistry(adapter, { get: async () => "missing", set: async () => {} });
    const model = new MuseLanguageModel("model", {}, registry);
    const request = { prompt: [{ role: "user", content: [{ type: "text", text: "prior question" }] }, { role: "tool", content: [{ type: "tool-result", toolCallId: "c", toolName: "lookup", output: { type: "text", value: "found" } }] }], headers: { [HEADERS.session]: "s" }, tools: [] } as unknown as LanguageModelV3CallOptions;
    await expect(model.doStream(request)).rejects.toThrow("start failed");
    await model.doStream(request);
    expect(JSON.stringify(starts[1])).toContain("prior question");
    expect(JSON.stringify(starts[1])).toContain("found");
    await registry.closeAll();
  });
  test("force fresh ignores stored native session and persists its replacement", async () => {
    const opened: Record<string, unknown>[] = [];
    const saved: string[] = [];
    const adapter = { openSession: async (input: Record<string, unknown>) => {
      opened.push(input);
      return MuseHarnessSession.fromNativeSession(host(async () => ({})), { sessionId: String(input.sessionId), cwd: "/tmp" }, "replacement");
    } } as unknown as MuseHarnessAdapter;
    const registry = new MuseSessionRegistry(adapter, { get: async () => "old", set: async (_key, value) => { saved.push(value); } });
    const live = await registry.get("s", "/tmp", undefined, undefined, [], true);
    expect(opened[0]).not.toHaveProperty("resumeSessionId");
    expect(live.takeFullSeed()).toBe(true);
    expect(saved).toEqual(["replacement"]);
    await registry.closeAll();
  });

  test("abort during one-off session creation closes without starting", async () => {
    let finish!: (value: unknown) => void;
    let started = false;
    let closed = false;
    const adapter = { openSession: () => new Promise((resolve) => { finish = resolve; }) } as unknown as MuseHarnessAdapter;
    const registry = new MuseSessionRegistry(adapter);
    const abort = new AbortController();
    const run = registry.runOnce("/tmp", [], abort.signal);
    abort.abort();
    finish({ startTurn: async () => { started = true; }, close: async () => { closed = true; } });
    await expect(run).rejects.toThrow();
    expect(started).toBe(false);
    expect(closed).toBe(true);
  });

  test("early turn notifications are mapped after start response", async () => {
    let release!: (value: Record<string, unknown>) => void;
    const session = MuseHarnessSession.fromNativeSession(host(async (method) => method === "turn/start" ? new Promise((resolve) => { release = resolve; }) : {}), { sessionId: "s", cwd: "/tmp" }, "native");
    const iterator = session.subscribe()[Symbol.asyncIterator]();
    const start = session.startTurn({ turnId: "host-turn", message: { content: [{ type: "text", text: "hello" }] } });
    session.handleNotification({ method: "turn/started", params: { turnId: "native-turn" } });
    release({ turnId: "native-turn" });
    await start;
    const event = await iterator.next();
    expect(event.value?.type).toBe("turn.started");
    if (event.value?.type === "turn.started") expect(event.value.turn.id).toBe("host-turn");
    await session.close();
  });

  test("full conversation reconstruction retains tool results", () => {
    const text = fullConversationText([{ role: "tool", content: [{ type: "tool-result", toolCallId: "c", toolName: "lookup", output: { type: "text", value: "found" } }] }]);
    expect(text).toContain("found");
  });

  test("host exit fails a running turn and marks the session stopped", async () => {
    const session = MuseHarnessSession.fromNativeSession(host(async (method) => method === "turn/start" ? { turnId: "native-turn" } : {}), { sessionId: "s", cwd: "/tmp" }, "native");
    const iterator = session.subscribe()[Symbol.asyncIterator]();
    await session.startTurn({ turnId: "host-turn", message: { content: [{ type: "text", text: "hello" }] } });
    session.handleNotification({ method: "host/exited", params: {} });
    const event = await iterator.next();
    expect(event.value?.type).toBe("turn.terminal");
    if (event.value?.type === "turn.terminal") expect(event.value.turn.status).toBe("failed");
    expect(session.info.status).toBe("stopped");
    await session.close();
  });

  test("native close fails a running turn", async () => {
    const session = MuseHarnessSession.fromNativeSession(host(async (method) => method === "turn/start" ? { turnId: "native-turn" } : {}), { sessionId: "s", cwd: "/tmp" }, "native");
    const iterator = session.subscribe()[Symbol.asyncIterator]();
    await session.startTurn({ turnId: "turn", message: { content: [{ type: "text", text: "hi" }] } });
    session.handleNotification({ method: "session/closed", params: {} });
    const event = await iterator.next();
    expect(event.value?.type).toBe("turn.terminal");
    if (event.value?.type === "turn.terminal") expect(event.value.turn.status).toBe("failed");
    await session.close();
  });

  test("concurrent forced opens share a replacement", async () => {
    let finish!: (value: MuseHarnessSession) => void;
    let count = 0;
    const adapter = { openSession: () => { count++; return new Promise<MuseHarnessSession>((resolve) => { finish = resolve; }); } } as unknown as MuseHarnessAdapter;
    const registry = new MuseSessionRegistry(adapter);
    const first = registry.get("s", "/tmp", undefined, undefined, [], true);
    const second = registry.get("s", "/tmp", undefined, undefined, [], true);
    await Promise.resolve();
    finish(MuseHarnessSession.fromNativeSession(host(async () => ({})), { sessionId: "s", cwd: "/tmp" }, "native"));
    expect(await first).toBe(await second);
    expect(count).toBe(1);
    await registry.closeAll();
  });
});
