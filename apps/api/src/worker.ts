import { openDatabase } from "@openuptime/db-pg";
import { createApp } from "./app";
import { configureEmail } from "./email";
import { configureApns } from "./apns";
import { configureNetGuard } from "./netguard";
import { configureProbes } from "./probes";
import { community, type Edition } from "./edition";
import type { Bindings } from "./env";
import { cloudflareEdgeCache, useEdgeCache } from "./sharedcache";
import { processCheckMessage, runDueChecks, type CheckMessage } from "./scheduler";

import { openWorkerDatabase } from "./database";

/** A Worker for an edition. This file runs the open-source one; the hosted entry point calls this with its own. */
export function createWorker(edition: Edition = community) {
  // the data centre's cache is shared by every isolate in it; the Docker server never registers one and uses memory only
  useEdgeCache(cloudflareEdgeCache());
  const app = createApp(openDatabase, { edition, resolveDatabase: (env, opts) => openWorkerDatabase(env, opts, edition) });
  return {
    fetch: app.fetch,

    // Cron Trigger (`* * * * *`): lease due monitors and fan them out to CHECK_QUEUE.
    async scheduled(_event: ScheduledController, env: Bindings, ctx: ExecutionContext) {
      configureEmail(env);
      configureNetGuard(env);
      configureProbes(env);
      configureApns(env);
      const database = openWorkerDatabase(env, { max: 2 }, edition);
      ctx.waitUntil(runDueChecks(database.repo, env.CHECK_QUEUE, edition.entitlements({ database, env })).finally(() => database.close(5)));
    },

    // Queue consumer: each message is a pack of monitor ids, handled in its own invocation.
    async queue(batch: MessageBatch<CheckMessage>, env: Bindings) {
      configureEmail(env);
      configureNetGuard(env);
      configureProbes(env);
      configureApns(env);
      const database = openWorkerDatabase(env, { max: 5 }, edition);
      const entitlements = edition.entitlements({ database, env });
      try {
        for (const msg of batch.messages) {
          try {
            await processCheckMessage(database.repo, msg.body, entitlements);
            msg.ack();
          } catch (e) {
            console.error("check batch failed", e);
            msg.retry({ delaySeconds: 10 });
          }
        }
      } finally {
        await database.close(5);
      }
    },
  } satisfies ExportedHandler<Bindings, CheckMessage>;
}

export default createWorker();
