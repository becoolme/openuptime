import { describe, expect, it, vi } from "vitest";
import { claimsOf, createInProcessQueue } from "./node-queue";
import type { CheckMessage } from "./scheduler";

const eventually = async (check: () => boolean) => {
  for (let i = 0; i < 50 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 2));
  expect(check()).toBe(true);
};

describe("in-process check queue shutdown", () => {
  it("releases delayed checks that never started, exactly once", async () => {
    const processMessage = vi.fn(async () => {});
    const released: { id: string; token: Date }[] = [];
    const queue = createInProcessQueue({ concurrency: 1, processMessage, releaseClaims: async (claims) => void released.push(...claims) });
    const token = new Date("2026-12-15T12:00:00.000Z");
    await queue.sendBatch([{ body: { ids: ["m1", "bad"], at: [token.toISOString(), "not a date"] }, delaySeconds: 60 }]);
    await queue.close();
    await queue.close();
    expect(processMessage).not.toHaveBeenCalled();
    expect(released).toEqual([{ id: "m1", token }]);
  });

  it("releases a batch waiting behind running work instead of dropping it", async () => {
    let finishFirst!: () => void;
    const firstDone = new Promise<void>((resolve) => { finishFirst = resolve; });
    const processMessage = vi.fn((msg: CheckMessage) => (msg.ids[0] === "running" ? firstDone : Promise.resolve()));
    const released: { id: string; token: Date }[] = [];
    const queue = createInProcessQueue({ concurrency: 1, processMessage, releaseClaims: async (claims) => void released.push(...claims) });
    const token = new Date("2026-12-15T12:00:00.000Z");
    await queue.sendBatch([
      { body: { ids: ["running"], at: [new Date().toISOString()] }, delaySeconds: 0 },
      { body: { ids: ["waiting"], at: [token.toISOString()] }, delaySeconds: 0 },
    ]);
    await eventually(() => processMessage.mock.calls.length === 1);
    const closing = queue.close(100);
    finishFirst();
    await closing;
    expect(processMessage).toHaveBeenCalledTimes(1);
    expect(released).toEqual([{ id: "waiting", token }]);
  });

  it("extracts only the well-formed leased tokens of a message", () => {
    const at = new Date("2026-12-15T12:00:00.000Z");
    expect(claimsOf({ ids: ["a", "b", "c"], at: [at.toISOString(), "", "bad"] })).toEqual([{ id: "a", token: at }]);
    expect(claimsOf({ ids: ["a"] })).toEqual([]);
  });
});
