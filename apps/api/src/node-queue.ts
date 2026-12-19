import { log } from "@openuptime/kit/logger";
import type { CheckMessage, CheckQueue } from "./scheduler";

type Claim = { id: string; token: Date };

/** The leased runs a queue message carries; malformed or absent tokens cannot be handed back. */
export function claimsOf(msg: CheckMessage): Claim[] {
  if (!msg.at) return [];
  return msg.ids.flatMap((id, i) => {
    const token = new Date(msg.at![i]);
    return Number.isNaN(token.getTime()) ? [] : [{ id, token }];
  });
}

/**
 * In-process stand-in for the queue: the same delayed batches, executed in this process. Closing it hands every batch
 * that has not started back to the scheduler lease, so a shutdown does not strand those monitors until their next interval.
 */
export function createInProcessQueue(o: {
  concurrency: number;
  processMessage: (msg: CheckMessage) => Promise<void>;
  releaseClaims: (claims: Claim[]) => Promise<void>;
  onError?: (error: unknown) => void;
  /** Told the number of batches waiting or running whenever it changes. */
  onDepth?: (depth: number) => void;
}): CheckQueue & { close: (drainMs?: number) => Promise<void> } {
  let running = 0;
  let closing = false;
  let closePromise: Promise<void> | null = null;
  const waiting: CheckMessage[] = [];
  const timers = new Map<ReturnType<typeof setTimeout>, CheckMessage>();
  const idle: (() => void)[] = [];
  const error = (e: unknown) => (o.onError ?? ((err) => log.error("check batch failed", { err })))(e);

  const release = async (messages: CheckMessage[]) => {
    const claims = messages.flatMap(claimsOf);
    if (claims.length) await o.releaseClaims(claims);
  };
  const idleNow = () => {
    while (!running && idle.length) idle.shift()!();
  };
  const depth = () => o.onDepth?.(waiting.length + running);
  const pump = () => {
    while (!closing && running < o.concurrency && waiting.length) {
      const msg = waiting.shift()!;
      running++;
      o.processMessage(msg)
        .catch(error)
        .finally(() => {
          running--;
          pump();
          depth();
          idleNow();
        });
    }
  };

  const closeNow = async (drainMs: number) => {
    closing = true;
    const undelivered = [...timers.values(), ...waiting];
    for (const timer of timers.keys()) clearTimeout(timer);
    timers.clear();
    waiting.length = 0;
    const released = release(undelivered).catch((e) => {
      error(e);
    });
    const drained = !running || !drainMs
      ? Promise.resolve()
      : Promise.race([
          new Promise<void>((resolve) => idle.push(resolve)),
          new Promise<void>((resolve) => setTimeout(resolve, drainMs).unref()),
        ]);
    await Promise.all([released, drained]);
  };

  return {
    async sendBatch(messages) {
      if (closing) throw new Error("check queue is closing");
      for (const m of messages) {
        const timer = setTimeout(() => {
          // close() may already have accounted for an expired timer whose callback was still queued.
          if (!timers.delete(timer)) return;
          if (closing) return void release([m.body]).catch(error);
          waiting.push(m.body);
          pump();
          depth();
        }, (m.delaySeconds ?? 0) * 1000);
        timer.unref();
        timers.set(timer, m.body);
      }
    },
    close(drainMs = 0) {
      closePromise ??= closeNow(drainMs);
      return closePromise;
    },
  };
}
