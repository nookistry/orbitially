import { Miniflare } from "miniflare";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
const secret = () => randomBytes(32).toString("hex");
export async function start(persist = false) {
  const owner = secret(),
    runner = secret(),
    other = secret(),
    webhook = secret();
  const mf = new Miniflare({
    modules: true,
    scriptPath: "dist/worker.js",
    compatibilityDate: "2025-09-01",
    host: "127.0.0.1",
    port: persist ? 8787 : 0,
    d1Databases: ["DB"],
    d1Persist: persist ? ".local" : false,
    bindings: {
      WEBHOOK_SECRET: webhook,
      KEYS: JSON.stringify({
        [owner]: { workspace: "demo", role: "owner" },
        [runner]: { workspace: "demo", role: "runner" },
        [other]: { workspace: "other", role: "owner" },
      }),
    },
  });
  try {
    const db = await mf.getD1Database("DB");
    const sql = fs
      .readFileSync("schema.sql", "utf8")
      .split(/;\s*(?=CREATE|$)/)
      .filter((s) => s.trim());
    await db.batch(sql.map((x) => db.prepare(x)));
    return { mf, url: await mf.ready, owner, runner, other, webhook };
  } catch (e) {
    await mf.dispose();
    throw e;
  }
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { mf, ...local } = await start(true);
  console.log("Local only. Session credentials rotate on restart.", local);
  process.on("SIGINT", () => mf.dispose());
}
