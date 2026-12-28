import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger, currentRequestId, log, newRequestId, setLogSink, validRequestId, withRequestId } from "./logger";

const lines: { level: string; line: string }[] = [];

afterEach(() => {
  setLogSink(undefined);
  lines.length = 0;
  vi.restoreAllMocks();
});

function capture() {
  setLogSink((level, line) => lines.push({ level, line }));
}

const parse = (i = 0) => JSON.parse(lines[i].line) as Record<string, unknown>;

describe("structured logger", () => {
  it("writes one JSON line with ts, level, msg and fields", () => {
    capture();
    log.warn("credits exhausted", { skipped: 3, total: 10 });
    expect(lines).toHaveLength(1);
    expect(lines[0].level).toBe("warn");
    expect(parse()).toMatchObject({ level: "warn", msg: "credits exhausted", skipped: 3, total: 10 });
    expect(typeof parse().ts).toBe("string");
  });

  it("serialises a bare error and an {err} field to name, message and stack", () => {
    capture();
    const err = new Error("boom");
    log.error("check failed", err);
    expect(parse()).toMatchObject({ msg: "check failed", err: { name: "Error", message: "boom" } });
    expect(String(parse().err && (parse().err as { stack?: string }).stack)).toContain("boom");
    log.error("check failed again", { err, monitorId: "m1" });
    expect(parse(1)).toMatchObject({ err: { name: "Error", message: "boom" }, monitorId: "m1" });
  });

  it("propagates the request id across awaits and into child loggers", async () => {
    capture();
    await withRequestId("req-123", async () => {
      expect(currentRequestId()).toBe("req-123");
      await Promise.resolve();
      log.child({ component: "scheduler" }).info("tick done");
    });
    expect(parse()).toMatchObject({ requestId: "req-123", component: "scheduler", msg: "tick done" });
    log.info("outside");
    expect(parse(1)).not.toHaveProperty("requestId");
  });

  it("never throws on circular or non-serialisable fields", () => {
    capture();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => createLogger().info("odd", { circular, fn: () => 1, big: 10n })).not.toThrow();
    expect(() => parse()).not.toThrow();
    expect(parse().msg).toBe("odd");
  });

  it("routes levels to the matching console method by default", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    log.info("a");
    log.warn("b");
    log.error("c");
    expect(info).toHaveBeenCalledWith(expect.stringContaining('"msg":"a"'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"msg":"b"'));
    expect(err).toHaveBeenCalledWith(expect.stringContaining('"msg":"c"'));
  });

  it("accepts only token-shaped request ids", () => {
    expect(validRequestId("abc-123_X")).toBe("abc-123_X");
    expect(validRequestId("has space")).toBeUndefined();
    expect(validRequestId("a/b")).toBeUndefined();
    expect(validRequestId("")).toBeUndefined();
    expect(validRequestId(undefined)).toBeUndefined();
    expect(validRequestId("x".repeat(65))).toBeUndefined();
    expect(newRequestId()).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("leaves query values out of a failed query's message and stack, and keeps the driver's cause", () => {
    const lines: string[] = [];
    setLogSink((_level, line) => lines.push(line));
    const cause = Object.assign(new Error("write CONNECTION_CLOSED"), { code: "CONNECTION_CLOSED" });
    const failed = new Error('Failed query: select * from "t" where "key" = $1\nparams: secret-value,second\nline', { cause });
    createLogger().error("request failed", { err: failed });
    createLogger().error("wrapped", { err: new Error("outer", { cause: failed }) });
    createLogger().error("quoted", { err: new Error(`check: ${failed.message}`, { cause }) });
    setLogSink(undefined);
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line).not.toContain("secret-value");
      expect(line).not.toContain("second");
      expect(line).toContain("params: [redacted]");
      expect(line).toContain('"code":"CONNECTION_CLOSED"');
    }
    expect(JSON.parse(lines[0]!).err.message).toContain('where "key" = $1');
  });
});
