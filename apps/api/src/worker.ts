import { log } from "@openuptime/kit/logger";
import type { OpenDatabase } from "@openuptime/repo";
import { openDatabase } from "@openuptime/db-pg";
import { createApp } from "./app";
import { configureEmail } from "./email";
import { configureApns } from "./apns";
import { configureNetGuard } from "./netguard";
import { configureProbes } from "./probes";
import { community, runPeriodic, type Edition } from "./edition";
import { connectionString, databaseOptions, type Bindings } from "./env";
import { cloudflareEdgeCache, useEdgeCache } from "./sharedcache";
import { processCheckMessage, runDueChecks, type CheckMessage } from "./scheduler";

// the one place that picks the storage backend
const open: OpenDatabase = openDatabase;

/** A Worker for an edition. This file runs the open-source one; the hosted entry point calls this with its own. */
export function createWorker(edition: Edition = community) {
  // the data centre's cache is shared by every isolate in it; the Docker server never registers one and uses memory only
  useEdgeCache(cloudflareEdgeCache());
  const app = createApp(open, { edition });
  return {
    fetch: app.fetch,

    // Cron Trigger (`* * * * *`): lease due monitors and fan them out to CHECK_QUEUE.
    async scheduled(_event: ScheduledController, env: Bindings, ctx: ExecutionContext) {
      configureEmail(env);
      configureNetGuard(env);
      configureProbes(env);
      configureApns(env);
      const database = open(connectionString(env), databaseOptions(env, 2));
      ctx.waitUntil((async () => {
        try {
          await runDueChecks(database.repo, env.CHECK_QUEUE, edition.entitlements({ database, env }));
          await runPeriodic(edition, { database, env });
        } catch (e) {
          log.error("scheduler tick failed", { err: e });
        } finally {
          await database.close(5);
        }
      })());
    },

    // Queue consumer: each message is a pack of monitor ids, handled in its own invocation.
    async queue(batch: MessageBatch<CheckMessage>, env: Bindings) {
      configureEmail(env);
      configureNetGuard(env);
      configureProbes(env);
      configureApns(env);
      const database = open(connectionString(env), databaseOptions(env, 5));
      const entitlements = edition.entitlements({ database, env });
      try {
        for (const msg of batch.messages) {
          try {
            await processCheckMessage(database.repo, msg.body, entitlements);
            msg.ack();
          } catch (e) {
            log.error("check batch failed", { err: e });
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
