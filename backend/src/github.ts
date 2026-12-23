import { z } from "zod";
import { sha } from "./policy";
const numeric = z.int().positive();
const event = z.object({
  installation: z.object({ id: numeric }),
  repository: z.object({ id: numeric }),
  number: numeric,
  pull_request: z.object({
    updated_at: z.iso.datetime(),
    state: z.enum(["open", "closed"]),
    head: z.object({ sha }),
    base: z.object({ sha }),
  }),
});
export async function validSignature(
  body: ArrayBuffer,
  signature: string,
  secret: string,
) {
  if (!/^sha256=[a-f0-9]{64}$/.test(signature) || !secret) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const bytes = Uint8Array.from(signature.slice(7).match(/../g)!, (pair) =>
    parseInt(pair, 16),
  );
  return crypto.subtle.verify("HMAC", key, bytes, body);
}
export async function receive(db: D1Database, id: string, raw: ArrayBuffer) {
  const e = event.parse(JSON.parse(new TextDecoder().decode(raw)));
  const repo = await db
    .prepare(
      "SELECT id FROM repos WHERE github=? AND installation=? AND active=1",
    )
    .bind(e.repository.id, e.installation.id)
    .first<string>("id");
  if (!repo) return null;
  const p = e.pull_request,
    now = Date.now(),
    revision = Date.parse(p.updated_at);
  const digest = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", raw)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  const run = crypto.randomUUID();
  // A single D1 batch commits the receipt, pointer and verification together.
  const [delivery, , created] = await db.batch([
    db
      .prepare("INSERT OR IGNORE INTO deliveries VALUES(?,?,?,?)")
      .bind(id, repo, digest, now),
    db
      .prepare(
        `INSERT INTO pulls(repo,number,head,base,updated,closed)
 SELECT ?,?,?,?,?,? WHERE changes()=1
 ON CONFLICT(repo,number) DO UPDATE SET
 ambiguous=CASE WHEN excluded.updated=pulls.updated AND (excluded.head!=pulls.head OR excluded.base!=pulls.base OR excluded.closed!=pulls.closed OR pulls.ambiguous) THEN 1 ELSE 0 END,
 head=excluded.head,base=excluded.base,updated=excluded.updated,closed=excluded.closed WHERE excluded.updated>=pulls.updated`,
      )
      .bind(
        repo,
        e.number,
        p.head.sha,
        p.base.sha,
        revision,
        Number(p.state === "closed"),
      ),
    db
      .prepare(
        `INSERT INTO runs(id,repo,number,head,base,revision,policyId,plan,created,requestKey)
 SELECT ?,r.id,p.number,p.head,p.base,p.updated,r.policyId,r.plan,?,?
 FROM repos r JOIN pulls p ON p.repo=r.id WHERE r.id=? AND p.number=? AND p.updated=? AND p.closed=0 AND p.ambiguous=0 AND r.active=1 AND changes()=1
 AND NOT EXISTS(SELECT 1 FROM runs WHERE repo=r.id AND number=p.number AND revision=p.updated AND policyId=r.policyId)`,
      )
      .bind(run, now, "github:" + digest, repo, e.number, revision),
  ]);
  return {
    duplicate: !delivery.meta.changes,
    runId: created.meta.changes ? run : null,
  };
}
