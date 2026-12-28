import { Miniflare } from "miniflare";
import { createDb, createRepo, migrate } from "./index";

export async function testDatabase(seed?: (binding: D1Database) => Promise<void>) {
  const mf = new Miniflare({ workers: [{ config: { name: "d1-test", compatibilityDate: "2026-09-01",
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: "export default { fetch() { return new Response('ok'); } }" } } },
    env: { DB: { type: "d1", id: "test" } },
  } }] });
  const binding = await mf.getD1Database("DB") as unknown as D1Database;
  try {
    await seed?.(binding);
    await migrate(binding);
  } catch (error) {
    await mf.dispose();
    throw error;
  }
  return { binding, db: createDb(binding), repo: createRepo(createDb(binding)), close: () => mf.dispose() };
}
