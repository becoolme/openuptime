import { log } from "@openuptime/kit/logger";
import { expectSchedulerTicks } from "./metrics";
import { serve } from "@hono/node-server";
import { openDatabase } from "@openuptime/db-pg";
import { createApp } from "./app";
import type { Bindings } from "./env";
import { configureEmail } from "./email";
import { configureApns } from "./apns";
import { configureNetGuard } from "./netguard";
import { configureProbes } from "./probes";
import { runDueChecks } from "./scheduler";

const env = process.env as unknown as Bindings;
configureEmail(env);
configureNetGuard(env);
configureProbes(env);
configureApns(env);
const app = createApp(openDatabase);
const port = Number(process.env.PORT ?? 8787);

serve({ fetch: (req) => app.fetch(req, env), port }, () => log.info("api listening", { port }));

// local stand-in for the Workers cron trigger; this process runs the loop, so readiness watches its ticks
expectSchedulerTicks();
const { repo } = openDatabase(env.DATABASE_URL!, { max: 5 });
setInterval(() => runDueChecks(repo).catch((e) => log.error("scheduler tick failed", { err: e })), 15_000);
