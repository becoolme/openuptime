import { Miniflare } from "miniflare";
import { createDb, createRepo, migrate } from "./index";

export async function testDatabase() {
  const mf = new Miniflare({ workers: [{ config: { name: "d1-test", compatibilityDate: "2026-09-01",
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: "export default { fetch() { return new Response('ok'); } }" } } },
    env: { DB: { type: "d1", id: "test" } },
  } }] });
  const binding = await mf.getD1Database("DB") as unknown as D1Database;
  await migrate(binding);
  return { binding, db: createDb(binding), repo: createRepo(createDb(binding)), close: () => mf.dispose() };
}
